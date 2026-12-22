/**
 * Test environment for the booking HTTP handlers.
 *
 * The handlers run against a REAL SQLite database built from `migrations/`
 * (node:sqlite behind the small part of the D1 API that `db.js` uses), so SQL,
 * constraints and seed data are exercised, not mocked. Only the network is
 * simulated: SumUp, the OTA calendars, Resend. Any other URL fails the test.
 */
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const EMPTY_CALENDAR = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR";

export const ADMIN_TOKEN = "test-admin-token";

function toSqliteValue(value) {
  // Same behaviour as D1: booleans are stored as 0/1, `undefined` is refused.
  if (value === undefined) {
    throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
  }
  return typeof value === "boolean" ? Number(value) : value;
}

function createD1(sqlite) {
  const prepare = (sql, values = []) => ({
    bind: (...args) => prepare(sql, args.map(toSqliteValue)),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }),
  });

  return {
    prepare: (sql) => prepare(sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          results.push(await statement.run());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

// 0001 was later completed with columns that 0002 and 0003 also add, so the
// files cannot be replayed as is on an empty database: an ADD COLUMN for a
// column that already exists is skipped, any other error is a real one.
function applyMigration(sqlite, sql) {
  const statements = sql.replace(/^\s*--.*$/gm, "").split(/;\s*(?:\n|$)/);
  for (const statement of statements) {
    if (!statement.trim()) continue;
    try {
      sqlite.exec(statement);
    } catch (error) {
      if (!/^duplicate column name/.test(error.message)) throw error;
    }
  }
}

function createDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
  for (const file of files) {
    applyMigration(sqlite, readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
  }
  return sqlite;
}

/**
 * Simulated SumUp account: checkouts stay PENDING until `pay()` is called.
 * `failCheckouts` simulates an outage; refunds beyond `maxRefunds` are refused.
 */
function createSumup() {
  const checkouts = new Map();
  const refunds = [];
  const sumup = {
    checkouts,
    refunds,
    failCheckouts: false,
    maxRefunds: Infinity,
    lastCheckout: () => [...checkouts.values()].at(-1),
    pay(checkoutId) {
      const checkout = checkouts.get(checkoutId);
      checkout.status = "PAID";
      checkout.transaction_id = `txn-${checkoutId}`;
      return checkout;
    },
    async handle(url, init) {
      const refund = url.match(/\/payments\/([^/]+)\/refunds$/);
      if (refund) {
        if (refunds.length >= sumup.maxRefunds) return Response.json({ message: "refused" }, { status: 409 });
        refunds.push({ transactionId: refund[1], amount: JSON.parse(init.body).amount });
        return Response.json({});
      }
      if (init?.method === "POST") {
        if (sumup.failCheckouts) return Response.json({ message: "down" }, { status: 503 });
        const id = `co-${checkouts.size + 1}`;
        const checkout = {
          ...JSON.parse(init.body),
          id,
          status: "PENDING",
          hosted_checkout_url: `https://checkout.example.test/${id}`,
        };
        checkouts.set(id, checkout);
        return Response.json(checkout);
      }
      return Response.json(checkouts.get(url.split("/").at(-1)));
    },
  };
  return sumup;
}

/**
 * Runs `test` with a fresh database and a simulated network, then restores
 * `fetch`. `options.env` overrides environment variables.
 */
export async function withBookingEnv(test, options = {}) {
  const sqlite = createDatabase();
  const sumup = createSumup();
  const emails = [];
  const calendars = { ics: EMPTY_CALENDAR };
  const calendarUrls = new Set(
    sqlite
      .prepare("SELECT import_url FROM external_calendar_sources WHERE import_url IS NOT NULL")
      .all()
      .map((row) => row.import_url),
  );
  const env = {
    DB: createD1(sqlite),
    PUBLIC_BASE_URL: "https://candc.test",
    TIMEZONE: "Europe/Zurich",
    PAYMENT_FEE_RATE: "0.025",
    SUMUP_API_KEY: "test-key",
    SUMUP_MERCHANT_CODE: "TESTMERCHANT",
    ADMIN_ACCESS_TOKEN: ADMIN_TOKEN,
    RESEND_API_KEY: "test-resend",
    EMAIL_FROM: "C&C <reservations@candc.test>",
    ADMIN_NOTIFICATION_EMAIL: "admin@candc.test",
    ...options.env,
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://api.sumup.com/")) return sumup.handle(url, init);
    if (url.startsWith("https://api.resend.com/emails")) {
      emails.push(JSON.parse(init.body));
      return Response.json({ id: `email-${emails.length}` });
    }
    if (calendarUrls.has(url)) return new Response(calendars.ics);
    throw new Error(`Unexpected network call in a test: ${url}`);
  };

  try {
    return await test({ env, sqlite, sumup, emails, calendars });
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
}

/** Calls a Pages Function handler and returns `{ status, headers, body }`. */
export async function call(handler, { env, body, token, headers = {}, url = "https://candc.test/api", method = "POST" }) {
  const request = new Request(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await handler({ env, request, params: { token } });
  const text = await response.text();
  const isJson = (response.headers.get("content-type") || "").includes("application/json");
  return { status: response.status, headers: response.headers, body: isJson ? JSON.parse(text) : text };
}
