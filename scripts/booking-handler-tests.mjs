/**
 * End-to-end tests of the booking API: quote, reservation, payment webhook,
 * customer management page and admin actions, on a real SQLite database (see
 * test-support/booking-env.mjs). What is checked is what matters to the guest
 * and the host: amounts charged and refunded, stored status, dates held.
 */
import assert from "node:assert/strict";
import { onRequestGet as adminGet, onRequestPost as adminPost } from "../functions/api/admin/booking.js";
import { onRequestGet as manageGet, onRequestPost as managePost } from "../functions/api/booking/manage/%5Btoken%5D.js";
import { onRequestGet as availabilityGet } from "../functions/api/booking/availability.js";
import { onRequestPost as quotePost } from "../functions/api/booking/quote.js";
import { onRequestPost as reservePost } from "../functions/api/booking/reservations.js";
import { onRequestPost as webhookPost } from "../functions/api/booking/sumup/webhook.js";
import { addDays, getCurrentIsoDateInZone } from "../functions/_lib/date.js";
import { runPendingPaymentHoldMaintenance } from "../functions/_lib/booking-ops.js";
import { getReservationsForIcsFeed } from "../functions/_lib/db.js";
import { buildReservationTimeline } from "../functions/_lib/reservation-history.js";
import { ADMIN_TOKEN, call, withBookingEnv } from "./test-support/booking-env.mjs";

const today = getCurrentIsoDateInZone("Europe/Zurich");
const day = (offset) => addDays(today, offset);

// 3 nights × 22 = 66 ; tax 2 × 3 × 3 = 18 ; fee 2.5 % of 84 = 2.10 → 86.10.
const STAY = {
  unitCode: "parking-space",
  locale: "en",
  checkInDate: day(40),
  checkOutDate: day(43),
  vehicleType: "van",
  adults: 2,
  guestFirstName: "Ada",
  guestLastName: "Test",
  guestEmail: "ada@example.test",
  guestMobilePhone: "+41791234567",
  guestAddressStreet: "Rue du Test 1",
  guestAddressZip: "1700",
  guestAddressCity: "Fribourg",
  guestAddressCountry: "CH",
  guestDateOfBirth: "1990-01-01",
  guestNationality: "CH",
  acceptedTerms: true,
};
const STAY_TOTAL = 86.1;

const tests = [];
const test = (name, run, options) => tests.push({ name, run, options });

const reserve = (context, patch = {}) => call(reservePost, { env: context.env, body: { ...STAY, ...patch } });
const manage = (context, token, body) => call(managePost, { env: context.env, token, body });
const admin = (context, body, headers = { "x-admin-token": ADMIN_TOKEN }) =>
  call(adminPost, { env: context.env, body, headers });
const notifyPayment = (context, checkoutId) =>
  call(webhookPost, { env: context.env, body: { event_type: "CHECKOUT_STATUS_CHANGED", id: checkoutId } });

function stored(context, id) {
  return context.sqlite
    .prepare(
      `SELECT r.*, b.status AS block_status, b.start_date AS block_start, b.end_date AS block_end
       FROM reservations r JOIN calendar_blocks b ON b.reservation_id = r.id WHERE r.id = ?`,
    )
    .get(id);
}

const count = (context, table) => context.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const paymentsOf = (context, id) =>
  context.sqlite.prepare("SELECT * FROM payments WHERE reservation_id = ? ORDER BY rowid").all(id);
const logsOf = (context, type) => context.sqlite.prepare("SELECT * FROM sync_logs WHERE sync_type = ?").all(type);

async function book(context, patch) {
  const { status, body } = await reserve(context, patch);
  assert.equal(status, 201, JSON.stringify(body));
  return { id: body.reservation.id, token: body.reservation.manageUrl.split("/").at(-1), body };
}

async function bookAndPay(context, patch) {
  const booking = await book(context, patch);
  const checkout = context.sumup.pay(context.sumup.lastCheckout().id);
  await notifyPayment(context, checkout.id);
  assert.equal(stored(context, booking.id).status, "confirmed", "The paid stay must be confirmed");
  return { ...booking, transactionId: checkout.transaction_id };
}

const setStatus = (context, id, status, blockStatus) => {
  context.sqlite.prepare("UPDATE reservations SET status = ? WHERE id = ?").run(status, id);
  context.sqlite.prepare("UPDATE calendar_blocks SET status = ? WHERE reservation_id = ?").run(blockStatus, id);
};

// --- Quote -----------------------------------------------------------------

test("quote: returns the price without booking anything", async (context) => {
  const { status, body } = await call(quotePost, { env: context.env, body: { ...STAY, totalAmount: 1 } });
  assert.equal(status, 200);
  assert.equal(body.quote.totalAmount, STAY_TOTAL);
  assert.equal(body.bookingInput.checkInDate, STAY.checkInDate);
  assert.equal(count(context, "reservations"), 0);
});

test("quote: uses the special period rate set by the host, night by night", async (context) => {
  const period = {
    action: "create_rate_period",
    unitId: "unit_parking_space",
    startDate: day(41),
    endDate: day(42),
    nightlyBaseRate: 40,
    label: " Event ",
  };
  assert.equal((await admin(context, period)).status, 200);
  await admin(context, { ...period, nightlyBaseRate: 50, priority: 200 });
  await admin(context, { ...period, nightlyBaseRate: 99, priority: 900, isActive: false });
  await admin(context, { ...period, unitId: "unit_eco_studio", nightlyBaseRate: 300, priority: 900 });
  const { body } = await call(quotePost, { env: context.env, body: STAY });
  assert.deepEqual(body.quote.nightlyRates.map((night) => night.rate), [22, 50, 22], "Highest active priority wins, end date excluded");
  assert.equal(body.quote.nightlyRates[1].label, "Event");
});

test("quote: refuses invalid input and taken dates", async (context) => {
  const invalid = await call(quotePost, { env: context.env, body: { ...STAY, adults: 0 } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.details[0].field, "adults");
  assert.equal((await call(quotePost, { env: context.env, body: "{" })).status, 400);
  await bookAndPay(context);
  assert.equal((await call(quotePost, { env: context.env, body: STAY })).status, 409);
});

// --- Reservation -----------------------------------------------------------

test("reservation: stores the price, holds the dates and asks SumUp for the exact total", async (context) => {
  const { status, headers, body } = await reserve(context, { totalAmount: 1 });
  assert.equal(status, 201);
  assert.equal(body.pricing.totalAmount, STAY_TOTAL);
  assert.equal(body.reservation.status, "pending_payment");
  assert.match(headers.get("set-cookie"), /HttpOnly/i);

  const row = stored(context, body.reservation.id);
  assert.equal(row.total_amount, STAY_TOTAL);
  assert.equal(row.base_amount, 66);
  assert.equal(row.tourist_tax_amount, 18);
  assert.equal(row.payment_fee_amount, 2.1);
  assert.equal(row.refundable_policy_type, "flexible_48h");
  assert.equal(row.guest_email, STAY.guestEmail);
  assert.equal(row.block_status, "pending_payment");
  assert.deepEqual([row.block_start, row.block_end], [STAY.checkInDate, STAY.checkOutDate]);

  const checkout = context.sumup.lastCheckout();
  assert.equal(checkout.amount, STAY_TOTAL, "The browser cannot choose the amount");
  assert.equal(checkout.currency, "CHF");
  assert.equal(checkout.checkout_reference, body.reservation.publicReference);
  assert.equal(body.payment.hostedCheckoutUrl, checkout.hosted_checkout_url);
  const [payment] = paymentsOf(context, row.id);
  assert.deepEqual([payment.type, payment.status, payment.amount], ["initial", "pending", STAY_TOTAL]);
  assert.deepEqual(context.emails.map((email) => [email.to].flat()[0]), [STAY.guestEmail, "admin@candc.test"]);
});

test("reservation: refuses incomplete requests without booking", async (context) => {
  for (const [patch, field] of [
    [{ acceptedTerms: false }, "acceptedTerms"],
    [{ guestEmail: "nope" }, "guestEmail"],
    [{ checkInDate: day(-2) }, "checkInDate"],
  ]) {
    const { status, body } = await reserve(context, patch);
    assert.equal(status, 400);
    assert.deepEqual(body.details.map((item) => item.field), [field]);
  }
  assert.equal((await call(reservePost, { env: context.env, body: "not json" })).status, 400);
  assert.equal(count(context, "reservations"), 0);
  assert.equal(context.sumup.checkouts.size, 0);
});

test("reservation: refuses taken dates, accepts back-to-back stays and the other unit", async (context) => {
  await book(context);
  assert.equal((await reserve(context, { checkInDate: day(42), checkOutDate: day(45) })).status, 409, "Overlap by one night");
  assert.equal(count(context, "reservations"), 1);
  await book(context, { checkInDate: day(43), checkOutDate: day(44) });
  await book(context, { checkInDate: day(39), checkOutDate: day(40) });
  await book(context, { unitCode: "eco-studio", checkOutDate: day(44) });
});

test("reservation: refuses dates just sold on another platform", async (context) => {
  const compact = (date) => date.replaceAll("-", "");
  context.calendars.ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:ota-1",
    `DTSTART;VALUE=DATE:${compact(day(41))}`,
    `DTEND;VALUE=DATE:${compact(day(42))}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  assert.equal((await reserve(context)).status, 409);
  assert.equal(count(context, "reservations"), 0);
});

test("reservation: two simultaneous requests never both get the dates", async (context) => {
  const results = await Promise.all([reserve(context), reserve(context, { guestEmail: "bob@example.test" })]);
  const created = results.filter((result) => result.status === 201);
  assert.ok(created.length <= 1, "At most one booking is accepted");
  const held = context.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_blocks WHERE status = 'pending_payment'").get().n;
  assert.equal(held, created.length, "The refused request releases its dates");
});

test("reservation: SumUp outage is reported and frees nothing silently", async (context) => {
  context.sumup.failCheckouts = true;
  const { status } = await reserve(context);
  assert.equal(status, 500);
  assert.equal(context.sqlite.prepare("SELECT status FROM reservations").get().status, "payment_setup_failed");
  assert.equal(paymentsOf(context, context.sqlite.prepare("SELECT id FROM reservations").get().id).length, 0);
  assert.ok(context.emails.some((email) => /SumUp/.test(email.subject)), "The host is alerted");
});

test(
  "reservation: without SumUp keys the booking is kept and flagged",
  async (context) => {
    const { body } = await book(context);
    assert.equal(body.payment.status, "configuration_required");
    assert.equal(stored(context, body.reservation.id).status, "pending_payment");
  },
  { env: { SUMUP_API_KEY: "" } },
);

test("payment: a paid checkout confirms the stay, an unpaid one does not", async (context) => {
  const booking = await book(context, { wcShowerRequested: true });
  const checkout = context.sumup.lastCheckout();
  await notifyPayment(context, checkout.id);
  assert.equal(stored(context, booking.id).status, "pending_payment");
  context.sumup.pay(checkout.id);
  await notifyPayment(context, checkout.id);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.block_status, row.wc_shower_confirmed], ["confirmed", "confirmed", 1]);
  assert.equal(paymentsOf(context, booking.id)[0].status, "paid");
});

// --- Customer management page ----------------------------------------------

test("manage: shows the stay, refuses an unknown link", async (context) => {
  const booking = await bookAndPay(context);
  const page = await call(manageGet, { env: context.env, token: booking.token, method: "GET" });
  assert.equal(page.status, 200);
  assert.equal(page.body.reservation.totalAmount, STAY_TOTAL);
  assert.deepEqual(page.body.permissions, { canUpdate: true, canCancel: true, paymentPending: false, canResumePayment: false });
  assert.equal((await call(manageGet, { env: context.env, token: "wrong", method: "GET" })).status, 404);
  assert.equal((await manage(context, "wrong", { action: "cancel" })).status, 404);
  assert.equal((await manage(context, booking.token, {})).status, 400);
  assert.equal((await manage(context, booking.token, "{")).status, 400);
  assert.equal((await manage(context, booking.token, { action: "delete" })).status, 400);
});

test("manage: opening the page picks up a payment whose webhook was lost", async (context) => {
  const booking = await book(context);
  context.sumup.pay(context.sumup.lastCheckout().id);
  const page = await call(manageGet, { env: context.env, token: booking.token, method: "GET" });
  assert.equal(page.body.reservation.status, "confirmed");
  assert.equal(page.body.permissions.canResumePayment, false);
});

test("manage: previewing a change gives the difference and changes nothing", async (context) => {
  const booking = await bookAndPay(context);
  // 2 nights : 44 + 12 = 56 ; fee 1.40 → 57.40.
  const { status, body } = await manage(context, booking.token, { action: "quote", checkOutDate: day(42) });
  assert.equal(status, 200);
  assert.deepEqual([body.currentTotal, body.nextTotal, body.deltaAmount], [STAY_TOTAL, 57.4, -28.7]);
  assert.equal(stored(context, booking.id).check_out_date, STAY.checkOutDate);

  const invalid = await manage(context, booking.token, { action: "quote", checkOutDate: day(40) });
  assert.equal(invalid.status, 400);
  await book(context, { checkInDate: day(43), checkOutDate: day(44) });
  assert.equal((await manage(context, booking.token, { action: "quote", checkOutDate: day(44) })).status, 409);
});

test("manage: an unpaid booking cannot be changed", async (context) => {
  const booking = await book(context);
  assert.equal((await manage(context, booking.token, { action: "update", checkOutDate: day(41) })).status, 400);
  assert.equal(stored(context, booking.id).status, "pending_payment");
});

test("manage: cancelling a flexible stay refunds everything and frees the dates", async (context) => {
  const booking = await bookAndPay(context);
  const { status, body } = await manage(context, booking.token, { action: "cancel" });
  assert.equal(status, 200);
  assert.equal(body.status, "cancelled");
  assert.deepEqual(context.sumup.refunds, [{ transactionId: booking.transactionId, amount: STAY_TOTAL }]);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.block_status], ["cancelled", "released"]);
  assert.equal(logsOf(context, "reservation_cancelled").length, 1);
  assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 404, "The link stops working: no second refund");
  assert.equal(context.sumup.refunds.length, 1);
  await book(context);
});

test("manage: cancelling before payment refunds nothing", async (context) => {
  const booking = await book(context);
  assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 200);
  assert.equal(context.sumup.refunds.length, 0);
  assert.equal(stored(context, booking.id).block_status, "released");
});

test("manage: non-refundable and late cancellations are refused", async (context) => {
  const nonRefundable = await bookAndPay(context, { nonRefundableSelected: true });
  // Arrival tomorrow at 15:00 is always between 24 h and 48 h away before 15:00,
  // and under 24 h after: refused in both cases.
  const late = await bookAndPay(context, { checkInDate: day(1), checkOutDate: day(2) });
  for (const booking of [nonRefundable, late]) {
    assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 400);
    assert.equal(stored(context, booking.id).status, "confirmed");
  }
  assert.equal(context.sumup.refunds.length, 0);
  const inThreeDays = await bookAndPay(context, { checkInDate: day(3), checkOutDate: day(4) });
  assert.equal((await manage(context, inThreeDays.token, { action: "cancel" })).status, 200);
});

test("manage: a refund refused by SumUp is recorded as due by hand", async (context) => {
  const booking = await bookAndPay(context);
  context.sumup.maxRefunds = 0;
  assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 200);
  const refund = paymentsOf(context, booking.id).at(-1);
  assert.deepEqual([refund.type, refund.status, refund.amount], ["refund", "manual_refund_due", STAY_TOTAL]);
  assert.equal(logsOf(context, "reservation_cancelled")[0].status, "warning");
});

test("manage: a stay paid in two parts is refunded on both payments, the refused part by hand", async (context) => {
  for (const [maxRefunds, manualAmount] of [[2, null], [1, STAY_TOTAL]]) {
    context.sumup.refunds.length = 0;
    context.sumup.maxRefunds = maxRefunds;
    const booking = await bookAndPay(context);
    context.sqlite.prepare("UPDATE reservations SET total_amount = 116.1 WHERE id = ?").run(booking.id);
    context.sqlite
      .prepare(
        `INSERT INTO payments (id, reservation_id, provider, provider_checkout_id, provider_payment_reference, type, status, amount, created_at, updated_at)
         VALUES (?, ?, 'sumup', ?, 'txn-supplement', 'adjustment', 'paid', 30, '2099-01-01', '2099-01-01')`,
      )
      .run(`supplement-${maxRefunds}`, booking.id, `co-supplement-${maxRefunds}`);
    assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 200);
    assert.deepEqual(context.sumup.refunds.map((refund) => refund.amount), [30, STAY_TOTAL].slice(0, maxRefunds), "Latest payment first");
    const manual = paymentsOf(context, booking.id).find((payment) => payment.status === "manual_refund_due");
    assert.equal(manual?.amount ?? null, manualAmount);
  }
});

test("manage: resuming a payment asks for the same total and holds the dates again", async (context) => {
  const booking = await book(context);
  setStatus(context, booking.id, "payment_expired", "released");
  const { status, body } = await manage(context, booking.token, { action: "resume_payment" });
  assert.equal(status, 200);
  assert.equal(context.sumup.lastCheckout().amount, STAY_TOTAL);
  assert.equal(body.payment.hostedCheckoutUrl, context.sumup.lastCheckout().hosted_checkout_url);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.block_status], ["pending_payment", "pending_payment"]);
});

test("manage: a guest who already paid is never asked to pay again", async (context) => {
  const booking = await book(context);
  context.sumup.pay(context.sumup.lastCheckout().id);
  const { body } = await manage(context, booking.token, { action: "resume_payment" });
  assert.deepEqual([body.settled, body.status], [true, "confirmed"]);
  assert.equal(context.sumup.checkouts.size, 1);
  assert.equal((await manage(context, booking.token, { action: "resume_payment" })).status, 400);
});

test("manage: payment cannot resume once the dates went to someone else", async (context) => {
  const booking = await book(context);
  setStatus(context, booking.id, "payment_expired", "released");
  await bookAndPay(context, { guestEmail: "bob@example.test" });
  assert.equal((await manage(context, booking.token, { action: "resume_payment" })).status, 409);
  assert.equal(context.sumup.checkouts.size, 2, "No new checkout");
});

test("manage: shortening a stay refunds the difference and keeps the guest details", async (context) => {
  const booking = await bookAndPay(context, { guestNationality: "FR", guestIdDocumentNumber: "ID-1" });
  const before = stored(context, booking.id);
  const { status, body } = await manage(context, booking.token, { action: "update", checkOutDate: day(42) });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([body.reservationStatus, body.nextTotal], ["modified", 57.4]);
  assert.deepEqual(context.sumup.refunds, [{ transactionId: booking.transactionId, amount: 28.7 }]);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.total_amount, row.block_status, row.block_end], ["modified", 57.4, "confirmed", day(42)]);
  for (const column of Object.keys(before).filter((name) => name.startsWith("guest_") && !["guest_details_json"].includes(name))) {
    assert.equal(row[column], before[column], `${column} must survive a change of dates`);
  }
  assert.equal(logsOf(context, "reservation_updated").length, 1);
  assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 200);
  assert.deepEqual(context.sumup.refunds.map((refund) => refund.amount), [28.7, 57.4], "Cancelling refunds only what is left");
});

test("manage: a longer stay is confirmed once the supplement is paid", async (context) => {
  const booking = await bookAndPay(context);
  // Paid long ago: the supplement must get its own hold.
  context.sqlite.prepare("UPDATE calendar_blocks SET created_at = '2026-01-01T00:00:00.000Z'").run();
  // 4 nights : 88 + 24 = 112 ; fee 2.80 → 114.80.
  const { body } = await manage(context, booking.token, { action: "update", checkOutDate: day(44) });
  assert.deepEqual([body.deltaAmount, body.reservationStatus], [28.7, "pending_adjustment_payment"]);
  const checkout = context.sumup.lastCheckout();
  assert.equal(checkout.amount, 28.7, "Only the supplement is charged");
  assert.equal((await reserve(context, { guestEmail: "bob@example.test" })).status, 409, "The dates stay closed meanwhile");
  assert.equal(
    (await manage(context, booking.token, { action: "update" })).status,
    400,
    "Repeating the request must not confirm the change without payment",
  );
  assert.equal(stored(context, booking.id).status, "pending_adjustment_payment");
  context.sumup.pay(checkout.id);
  await notifyPayment(context, checkout.id);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.block_status, row.total_amount, row.check_out_date], ["modified", "confirmed", 114.8, day(44)]);
});

// The hold is older than 30 minutes: the 20-minute maintenance acts on it.
async function expireHold(context) {
  context.sqlite.prepare("UPDATE calendar_blocks SET created_at = '2026-01-01T00:00:00.000Z' WHERE status = 'pending_payment'").run();
  return runPendingPaymentHoldMaintenance(context.env);
}

test("supplement not paid in time: the original stay comes back whole", async (context) => {
  const booking = await bookAndPay(context);
  const before = stored(context, booking.id);
  const change = { action: "update", checkInDate: day(42), checkOutDate: day(47), adults: 3, wcShowerRequested: true, remarks: "late" };
  await manage(context, booking.token, change);
  const pending = stored(context, booking.id);
  assert.deepEqual([pending.block_start, pending.block_end], [day(40), day(47)], "Old and new dates are both held");
  const [exported] = await getReservationsForIcsFeed(context.env, "unit_parking_space");
  assert.deepEqual([exported.check_in_date, exported.check_out_date], [day(40), day(47)], "Also on the other platforms");

  await expireHold(context);
  const after = stored(context, booking.id);
  for (const column of Object.keys(before).filter((name) => !["updated_at", "guest_details_json"].includes(name))) {
    assert.equal(after[column], before[column], column);
  }
  assert.equal(logsOf(context, "unpaid_change_dropped").length, 1);
  const email = context.emails.at(-1);
  assert.deepEqual([email.to, email.cc], [[STAY.guestEmail], ["admin@candc.test"]]);
  assert.match(email.text, /original reservation remains confirmed/);
  await book(context, { checkInDate: day(43), checkOutDate: day(44) });

  // The guest pays on the page left open: nothing changes, the host decides.
  const late = context.sumup.pay("co-2");
  await notifyPayment(context, late.id);
  assert.equal(stored(context, booking.id).check_out_date, STAY.checkOutDate);
  assert.equal(logsOf(context, "payment_unexpected").length, 1);
});

test("supplement paid just before the deadline, webhook lost: the change is kept", async (context) => {
  const booking = await bookAndPay(context);
  await manage(context, booking.token, { action: "update", checkInDate: day(41), checkOutDate: day(46) });
  context.sumup.pay(context.sumup.lastCheckout().id);
  await expireHold(context);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.check_out_date], ["modified", day(46)]);
  assert.deepEqual([row.block_status, row.block_start, row.block_end], ["confirmed", day(41), day(46)], "The old night is free again");
});

test("paying for an abandoned change does not validate the next one", async (context) => {
  const booking = await bookAndPay(context);
  await manage(context, booking.token, { action: "update", checkOutDate: day(44) });
  await expireHold(context);
  await manage(context, booking.token, { action: "update", checkOutDate: day(60) });
  context.sqlite.prepare("UPDATE payments SET created_at = '2026-01-01' WHERE provider_checkout_id = 'co-2'").run();
  context.sumup.pay("co-2");
  await notifyPayment(context, "co-2");
  assert.equal(stored(context, booking.id).status, "pending_adjustment_payment");
  assert.equal(logsOf(context, "payment_unexpected").length, 1);
});

test("supplement paid but new dates taken: refunded, original stay kept", async (context) => {
  const booking = await bookAndPay(context);
  await manage(context, booking.token, { action: "update", checkOutDate: day(44) });
  const checkout = context.sumup.pay(context.sumup.lastCheckout().id);
  await admin(context, { action: "create_calendar_block", unitId: "unit_parking_space", startDate: day(43), endDate: day(44) });
  await notifyPayment(context, checkout.id);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.check_out_date, row.block_end, row.total_amount], ["confirmed", day(43), day(43), STAY_TOTAL]);
  assert.deepEqual(context.sumup.refunds, [{ transactionId: checkout.transaction_id, amount: 28.7 }]);
});

test("supplement page unavailable: the original stay is kept at once", async (context) => {
  const booking = await bookAndPay(context);
  context.sumup.failCheckouts = true;
  assert.equal((await manage(context, booking.token, { action: "update", checkOutDate: day(44) })).status, 500);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.block_status, row.check_out_date], ["confirmed", "confirmed", STAY.checkOutDate]);
});

test("cancelling while a supplement is due refunds only what was paid", async (context) => {
  const booking = await bookAndPay(context);
  await manage(context, booking.token, { action: "update", checkOutDate: day(45) });
  assert.equal((await manage(context, booking.token, { action: "cancel" })).status, 200);
  assert.deepEqual(context.sumup.refunds.map((refund) => refund.amount), [STAY_TOTAL]);
  assert.equal(paymentsOf(context, booking.id).filter((payment) => payment.status === "manual_refund_due").length, 0);
});

test("manage: cancelling after a WC refund gives back the rest automatically", async (context) => {
  // 86.10 + WC 10 + fee 0.25 = 96.35.
  const booking = await bookAndPay(context, { wcShowerRequested: true });
  await admin(context, { action: "update_wc_confirmation", reservationId: booking.id, wcConfirmed: false });
  await manage(context, booking.token, { action: "cancel" });
  assert.deepEqual(context.sumup.refunds.map((refund) => refund.amount), [10, 86.35]);
});

test("manage: a non-refundable or imminent stay cannot be made cheaper online", async (context) => {
  const nonRefundable = await bookAndPay(context, { nonRefundableSelected: true });
  const imminent = await bookAndPay(context, { checkInDate: day(1), checkOutDate: day(4) });
  for (const [booking, checkOutDate] of [[nonRefundable, day(41)], [imminent, day(2)]]) {
    for (const action of ["quote", "update"]) {
      const { status, body } = await manage(context, booking.token, { action, checkOutDate });
      assert.equal(status, 400);
      assert.match(body.message, /not refundable/);
    }
    assert.equal(stored(context, booking.id).status, "confirmed");
  }
  assert.equal(context.sumup.refunds.length, 0);
  assert.equal((await manage(context, nonRefundable.token, { action: "update", checkOutDate: day(44) })).status, 200, "Extending stays possible");
});

test("manage: an expired or failed booking cannot be confirmed without paying", async (context) => {
  const booking = await book(context);
  for (const status of ["payment_expired", "payment_setup_failed", "conflict_refund_due"]) {
    setStatus(context, booking.id, status, "released");
    assert.equal((await manage(context, booking.token, { action: "update" })).status, 400);
    const row = stored(context, booking.id);
    assert.deepEqual([row.status, row.block_status], [status, "released"]);
  }
});

test("dates that do not exist are refused as invalid input", async (context) => {
  const nextYear = Number(today.slice(0, 4)) + 1;
  const dates = { checkInDate: `${nextYear}-02-27`, checkOutDate: `${nextYear}-02-30` };
  for (const handler of [quotePost, reservePost]) {
    const { status, body } = await call(handler, { env: context.env, body: { ...STAY, ...dates } });
    assert.equal(status, 400);
    assert.deepEqual(body.details.map((item) => item.field), ["checkOutDate"]);
  }
  assert.equal(context.emails.length, 0, "A typo must not alert the host");
});

test("an unknown or deactivated unit cannot be booked", async (context) => {
  context.sqlite.exec("UPDATE rentable_units SET is_active = 0 WHERE code = 'eco-studio'");
  for (const unitCode of ["villa", "eco-studio"]) {
    for (const handler of [quotePost, reservePost]) {
      const { status } = await call(handler, { env: context.env, body: { ...STAY, unitCode, checkOutDate: day(45) } });
      assert.equal(status, 400);
    }
  }
  assert.equal(count(context, "reservations"), 0);
});

test("the host is alerted when prices or availability fail", async (context) => {
  context.sqlite.exec("DROP TABLE rate_periods");
  assert.equal((await call(quotePost, { env: context.env, body: STAY })).status, 500);
  const url = `https://candc.test/api?from=${STAY.checkInDate}&to=${STAY.checkOutDate}`;
  assert.equal((await call(availabilityGet, { env: context.env, method: "GET", url })).status, 500);
  assert.equal(context.emails.length, 2);
});

// --- Admin -----------------------------------------------------------------

test("admin: every access requires the token", async (context) => {
  for (const headers of [{}, { "x-admin-token": "wrong" }, { authorization: "Bearer wrong" }]) {
    assert.equal((await admin(context, { action: "create_calendar_block" }, headers)).status, 401);
    assert.equal((await call(adminGet, { env: context.env, method: "GET", headers })).status, 401);
  }
  const bearer = await call(adminGet, { env: context.env, method: "GET", headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(bearer.status, 200);
  assert.equal(bearer.headers.get("cache-control"), "no-store");
  assert.equal(bearer.body.units.length, 2);
  assert.equal((await admin(context, { action: "unknown" })).status, 400);
  assert.equal((await admin(context, "{")).status, 400);
});

test("admin: lists bookings and the history of one of them", async (context) => {
  const booking = await bookAndPay(context);
  const headers = { "x-admin-token": ADMIN_TOKEN };
  const list = await call(adminGet, { env: context.env, method: "GET", headers });
  assert.equal(list.body.reservations.length, 1);
  const history = await call(adminGet, {
    env: context.env,
    method: "GET",
    headers,
    url: `https://candc.test/api?history=${booking.id}`,
  });
  assert.equal(history.body.reservationId, booking.id);
  assert.ok(history.body.timeline.length > 0);
});

test("admin: incomplete rows never break the history", async () => {
  const types = buildReservationTimeline({ history: [{}], emails: [{}], payments: [{}] }).map((event) => event.type);
  assert.deepEqual(types, ["payment: payment", "event", "email: email"]);
  assert.deepEqual(buildReservationTimeline(), []);
});

test("admin: special periods are validated, then deleted", async (context) => {
  const period = { action: "create_rate_period", unitId: "unit_parking_space", startDate: day(41), endDate: day(42), nightlyBaseRate: 40 };
  for (const patch of [{ unitId: "" }, { startDate: "x" }, { endDate: "x" }, { nightlyBaseRate: "free" }]) {
    assert.equal((await admin(context, { ...period, ...patch })).status, 400);
  }
  const { body } = await admin(context, period);
  assert.equal((await admin(context, { action: "delete_rate_period", ratePeriodId: body.ratePeriodId })).status, 200);
  assert.equal((await admin(context, { action: "delete_rate_period", ratePeriodId: body.ratePeriodId })).status, 400);
  assert.equal((await admin(context, { action: "delete_rate_period" })).status, 400);
  assert.equal((await call(quotePost, { env: context.env, body: STAY })).body.quote.totalAmount, STAY_TOTAL);
});

test("admin: new long-stay discounts apply to the next quote, other settings stay", async (context) => {
  const action = "update_long_stay_discounts";
  assert.equal((await admin(context, { action })).status, 400);
  assert.equal((await admin(context, { action, unitId: "nope" })).status, 400);
  const { body } = await admin(context, {
    action,
    unitId: "unit_parking_space",
    tiers: [{ minNights: 10, rate: 0.3 }, { minNights: "3", rate: "0.5" }, { minNights: 0, rate: 0.9 }],
  });
  assert.deepEqual(body.tiers, [{ minNights: 3, rate: 0.5 }, { minNights: 10, rate: 0.3 }]);
  // 66 − 33 + 18 = 51 ; fee 1.28 → 52.28.
  assert.equal((await call(quotePost, { env: context.env, body: STAY })).body.quote.totalAmount, 52.28);
});

test("admin: manual blocks close and reopen the dates", async (context) => {
  const block = { action: "create_calendar_block", unitId: "unit_parking_space", startDate: day(40), endDate: day(41) };
  for (const patch of [{ unitId: "" }, { unitId: "nope" }, { startDate: "x" }, { endDate: day(40) }]) {
    assert.equal((await admin(context, { ...block, ...patch })).status, 400);
  }
  const { body } = await admin(context, block);
  assert.equal((await reserve(context)).status, 409);
  assert.equal((await admin(context, { action: "delete_calendar_block", blockId: body.blockId })).status, 200);
  assert.equal((await admin(context, { action: "delete_calendar_block", blockId: body.blockId })).status, 400);
  assert.equal((await admin(context, { action: "delete_calendar_block" })).status, 400);
  await book(context);
});

test("admin: early departure with refund gives back the exact difference", async (context) => {
  const booking = await bookAndPay(context);
  const { status, body } = await admin(context, {
    action: "early_departure",
    reservationId: booking.id,
    newCheckOutDate: day(42),
    refundUnusedNights: true,
  });
  assert.equal(status, 200);
  assert.deepEqual([body.previousTotal, body.nextTotal, body.deltaAmount], [STAY_TOTAL, 57.4, -28.7]);
  assert.deepEqual(context.sumup.refunds, [{ transactionId: booking.transactionId, amount: 28.7 }]);
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.total_amount, row.check_out_date, row.block_end], ["modified", 57.4, day(42), day(42)]);
  assert.equal(row.guest_first_name, STAY.guestFirstName);
  assert.equal(row.guest_address_city, STAY.guestAddressCity);
  await book(context, { checkInDate: day(42), checkOutDate: day(43) });
});

test("admin: early departure without refund keeps the total and frees the nights", async (context) => {
  const booking = await bookAndPay(context, { nonRefundableSelected: true });
  const before = stored(context, booking.id);
  await admin(context, { action: "early_departure", reservationId: booking.id, newCheckOutDate: day(41) });
  const row = stored(context, booking.id);
  assert.deepEqual([row.status, row.total_amount, row.base_amount], ["confirmed", before.total_amount, before.base_amount]);
  assert.deepEqual([row.check_out_date, row.block_end], [day(41), day(41)]);
  assert.equal(row.refundable_policy_type, "non_refundable");
  assert.equal(context.sumup.refunds.length, 0);
  assert.equal(logsOf(context, "early_departure").length, 1);
});

test("admin: early departure is refused for wrong dates or statuses", async (context) => {
  const booking = await bookAndPay(context);
  const request = { action: "early_departure", reservationId: booking.id, newCheckOutDate: day(42), refundUnusedNights: true };
  for (const patch of [
    { reservationId: "" },
    { reservationId: "nope" },
    { newCheckOutDate: "x" },
    { newCheckOutDate: day(40) },
    { newCheckOutDate: day(43) },
  ]) {
    assert.equal((await admin(context, { ...request, ...patch })).status, 400);
  }
  for (const status of ["cancelled", "pending_payment"]) {
    setStatus(context, booking.id, status, "released");
    assert.equal((await admin(context, request)).status, 400);
  }
  assert.equal(context.sumup.refunds.length, 0);
});

test("admin: a refused refund on early departure is left to the host", async (context) => {
  const booking = await bookAndPay(context);
  context.sumup.maxRefunds = 0;
  const { body } = await admin(context, {
    action: "early_departure",
    reservationId: booking.id,
    newCheckOutDate: day(42),
    refundUnusedNights: true,
  });
  assert.equal(body.reservationStatus, "pending_refund");
  assert.equal(stored(context, booking.id).status, "pending_refund");
  assert.deepEqual([paymentsOf(context, booking.id).at(-1).status, paymentsOf(context, booking.id).at(-1).amount], ["manual_refund_due", 28.7]);
});

test("admin: revoking WC access refunds the option once", async (context) => {
  // 8 nights: two started weeks, CHF 20.
  const booking = await bookAndPay(context, { checkOutDate: day(48), wcShowerRequested: true });
  const revoke = { action: "update_wc_confirmation", reservationId: booking.id, wcConfirmed: false };
  assert.equal((await admin(context, revoke)).status, 200);
  assert.equal(context.sumup.refunds[0].amount, 20);
  assert.equal(stored(context, booking.id).wc_shower_confirmed, 0);
  assert.equal((await admin(context, revoke)).body.noop, true);
  assert.equal(context.sumup.refunds.length, 1);

  const without = await bookAndPay(context, { checkInDate: day(50), checkOutDate: day(51) });
  assert.equal((await admin(context, { ...revoke, reservationId: without.id })).status, 400);
  assert.equal((await admin(context, { ...revoke, reservationId: "nope" })).status, 400);
  assert.equal((await admin(context, { ...revoke, reservationId: "" })).status, 400);
});

test("admin: a new management link replaces the old one", async (context) => {
  const booking = await bookAndPay(context);
  const { body } = await admin(context, { action: "rotate_manage_token", reservationId: booking.id });
  const open = (token) => call(manageGet, { env: context.env, token, method: "GET" });
  assert.equal((await open(booking.token)).status, 404);
  assert.equal((await open(body.manageUrl.split("/").at(-1))).status, 200);
  assert.equal((await admin(context, { action: "rotate_manage_token" })).status, 400);
  assert.equal((await admin(context, { action: "rotate_manage_token", reservationId: "nope" })).status, 400);
  setStatus(context, booking.id, "cancelled", "released");
  assert.equal((await admin(context, { action: "rotate_manage_token", reservationId: booking.id })).status, 400);
});

test("admin: resending an e-mail reaches the guest and keeps their link", async (context) => {
  const booking = await bookAndPay(context);
  const request = { action: "resend_email", reservationId: booking.id, emailType: "booking_confirmation" };
  const sentBefore = context.emails.length;
  const { status, body } = await admin(context, request);
  assert.deepEqual([status, body.recipient], [200, STAY.guestEmail]);
  assert.equal(context.emails.length, sentBefore + 1);
  assert.equal((await call(manageGet, { env: context.env, token: booking.token, method: "GET" })).status, 200);
  for (const patch of [{ reservationId: "" }, { reservationId: "nope" }, { emailType: "admin_new_booking" }]) {
    assert.equal((await admin(context, { ...request, ...patch })).status, 400);
  }
});

test("admin: reconciliation confirms a payment whose webhook was lost", async (context) => {
  const booking = await book(context);
  setStatus(context, booking.id, "payment_expired", "released");
  context.sumup.pay(context.sumup.lastCheckout().id);
  const { body } = await admin(context, { action: "reconcile_payments", reservationId: booking.id });
  assert.equal(body.confirmed, 1);
  assert.deepEqual([stored(context, booking.id).status, stored(context, booking.id).block_status], ["confirmed", "confirmed"]);
});

// Handlers log expected failures (SumUp outage…): keep the output readable,
// but show those logs if a test fails.
const originalError = console.error;
for (const { name, run, options } of tests) {
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    await withBookingEnv(run, options);
  } catch (error) {
    console.error = originalError;
    for (const args of logged) console.error(...args);
    console.error(`✗ ${name}`);
    throw error;
  } finally {
    console.error = originalError;
  }
}
console.log(`Booking handler tests passed (${tests.length}).`);
