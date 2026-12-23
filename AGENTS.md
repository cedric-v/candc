# AGENTS.md

## Purpose

This repository contains:

- a multilingual Eleventy marketing site
- an in-progress direct booking platform for C & C

Use this file as a quick operational guide before editing code.

## Current architecture

- `src/` public site content, templates, assets, translations
- `functions/` Cloudflare Pages Functions and booking logic
- `migrations/` D1 schema
- `scripts/` smoke tests
- `src/llms.txt` and `src/.well-known/site-context.json` agent discovery/context files

Core booking docs:

- `BOOKING_SYSTEM_SPEC.md`
- `BOOKING_TECH_SETUP.md`
- `PROJECT_SUMMARY.md`

## Product model

The booking engine is multi-unit.

Current seeded units:

- `parking-space`
- `eco-studio`

Important:

- parking is exposed through a public booking funnel
- studio is also exposed through a public booking funnel

## Editing guidance

- preserve existing multilingual structure
- do not assume booking logic is parking-only unless the file is explicitly parking UI
- prefer extending unit-level settings instead of hardcoding business rules
- keep public site content static-friendly unless a dynamic flow is clearly required
- GA4 is loaded via a single consent-gated gtag snippet in
  `src/_includes/base.njk` (loaded only after the visitor accepts cookies in
  the banner); the measurement ID is injected at build time from the
  `GA_MEASUREMENT_ID` env var (Cloudflare Pages dashboard / local `.env`,
  see `.env.example`) — never hardcode it; do not add other GA/GTM snippets
  elsewhere, and do not load GA before consent
- booking funnel steps are sent with `window.candcTrack` (`base.njk`), a no-op
  without consent: `booking_dates_available` / `booking_dates_unavailable`,
  `booking_quote_shown`, `booking_details_started`, `booking_submitted`,
  `begin_checkout`; never pass guest details in the parameters
- the prices at the top of the studio and parking pages are static text
  (`priceFrom`, `priceDetail`, `longStayPrice`, `priceTotalNote` in
  `translations.json`, 7 languages). They include the 2.5 % payment fee (SECO
  price indication rules). `scripts/booking-rules-tests.mjs` recomputes them
  from `catalog.js`: update the texts whenever a rate, tier or fee changes
- preserve existing agent-ready surfaces unless you are intentionally changing discovery or WebMCP behavior

## Booking-specific guidance

Pending-payment behavior (important):

- a direct booking holds its dates for `PENDING_PAYMENT_HOLD_MINUTES` (default 30) via a `pending_payment` calendar block; after expiry the reservation becomes `payment_expired` and the dates are released
- the ICS export feed contains confirmed stays (`confirmed`, `modified`, `refund_due`, `pending_refund`, plus `pending_adjustment_payment`, over both the old and new dates) plus active admin manual blocks — initial `pending_payment` holds never block Booking.com/other OTAs
- a change with a supplement is only final once paid (CGV §5): meanwhile `guest_details_json.previousStay` keeps the original stay and the calendar block covers both periods; `dropUnpaidChange` (`booking-ops.js`) restores it on expiry, conflict or checkout failure, logs `unpaid_change_dropped` and e-mails the guest (`change_not_applied`)
- availability is re-checked before confirming any payment (SumUp webhook) and before resuming payment (`resume_payment`); a conflict leads to a refund and `conflict_refund_due` (initial) or a return to the original stay (adjustment)

Anti-surbooking (important):

- `functions/_lib/ota-availability.js` (`findLiveExternalConflicts`) re-reads the **live** OTA ICS feeds on reservation creation, before payment confirmation (initial **and** adjustment) and before resuming payment, because `calendar_blocks` can be up to 20 min stale (cron interval). Total fail-open: network/parse/DB errors land in `errors` and never block a booking nor 500 the SumUp webhook (that would strand a paid, unconfirmed reservation)
- source-agnostic by design: every active `external_calendar_sources` row with `source_kind = 'ics'` is covered (booking, airbnb, nomady, vrbo, ...). `getImportCalendarSources(env, null, unitCode)` is the single list — never hardcode OTA names at call sites; a future non-ICS source (API) must provide its own conflict resolver
- the live check is skipped for stays that are (or were) already confirmed: they are in the export feed and may be mirrored back by the OTA, which would look like a self-conflict. Date changes therefore stay DB-only (the adjustment payment re-check uses the DB)
- ICS import validates the body with `isIcsCalendarDocument` (shared `fetchIcsText` in `ics-import.js`): no full `BEGIN:VCALENDAR`…`END:VCALENDAR` -> the sync fails WITHOUT deleting existing OTA blocks (an HTML/truncated response must never open dates)
- after each ICS import, `findExternalDirectOverlapsForUnit` (db.js) detects an OTA block overlapping a confirmed direct stay and `runBookingIcsSync` sends a deduped `overbooking_detected:<unit>` admin alert (this "us -> OTA" direction cannot be prevented by iCal alone, only surfaced)
- the SumUp webhook conflict path is idempotent (`refundAlreadyRecorded`): a redelivered webhook never refunds twice nor re-sends cancellation emails
- the outbound ICS feed now includes `pending_adjustment_payment` stays (old and new dates both held) so an unpaid date-change surcharge never reopens the dates on the OTAs; initial `pending_payment` holds stay excluded on purpose
- known residual case (inherent to iCal): cancel-then-rebook — the OTA may still mirror a released block until its next pull → temporary false unavailability (lost revenue, never overbooking)
- `parseIcsDate` resolves `DATE-TIME` values to the **property-local** date (`localIsoDateFromInstant`, `TIMEZONE`), so a closure at 22:30Z cannot shift a whole block one night; `VALUE=DATE` is untouched
- if an OTA feed returns 0 events while future blocks were stored, the dates are reopened **and** a `ota_feed_emptied` warning + admin alert is emitted (a truncated feed must not reopen the calendar silently)
- `reportLiveOtaCheck` (ota-availability.js) surfaces the near-misses: `ota_live_conflict` when the live check blocks what the DB still allowed (the exact incident class), `ota_live_check_degraded` when no source could be verified at all (booking was sold on DB-only data)
- `reservations.js` re-checks availability **after** inserting the pending hold (excluding its own block) and cancels the loser: closes the direct/direct TOCTOU race that no DB constraint prevents
- deliberately NOT auto-allowing a live conflict that matches a recently released direct block: guessing "stale mirror" would re-open the overbooking hole; the 409 + `ota_live_conflict` alert let the host reopen manually on the OTA instead

SumUp payments — `return_url` is the WEBHOOK, never the browser return:

- in the SumUp Checkouts API, `return_url` is the *backend callback URL*
  (SumUp POSTs `{"event_type":"CHECKOUT_STATUS_CHANGED","id":"<checkout id>"}`),
  and `redirect_url` is the page the customer's browser comes back to. Swapping
  them silently kills every payment confirmation (incident 26.10 → 24.11.2026:
  `return_url` was set to the confirmation page, so `PARK-20270127-19C5ABBA`
  was paid on SumUp and still expired 32 min later). `createHostedCheckout`
  now imposes `return_url = sumupWebhookUrl(config)`; never pass it from a
  caller, and keep the assertion in `scripts/booking-logic-tests.mjs`.
- the webhook is the nominal path but never the only one:
  `reconcileSumupPayments` (`functions/_lib/payment-reconciliation.js`) re-reads
  `GET /v0.1/checkouts/{id}` for SumUp payments still `pending`/`unknown`/`failed`
  in D1, whatever the reservation status (a stale checkout of a confirmed or
  cancelled stay can reveal a double payment). It runs before the hold release in
  `runPendingPaymentHoldMaintenance`, on the manage page, before
  `resume_payment` and from the admin/internal `reconcile_payments` action —
  so an unconfirmed payment can never be expired, and a customer who already
  paid is never offered a second checkout.
- the confirmation logic itself lives in one place only:
  `applySumupCheckoutStatus` (`functions/_lib/payment-confirmation.js`). The
  webhook and the reconciliation must never diverge (availability re-check,
  refund on conflict, e-mails, ntfy, Google Calendar).
- a payment recovered after the hold was released (`payment_expired` →
  `confirmed`) sends the `payment_received` e-mail (7 languages), which tells
  the guest to ignore the expiry e-mail; without it they pay twice via their
  manage link. It also sends the deduped `sumup_payment_reconciled` admin alert
  (a lost webhook means the SumUp dashboard subscription must be checked).
- when SumUp cannot be reached during the hold maintenance, the release of that
  specific hold is deferred one cycle (`skipReservationIds`) instead of being
  done blind.
- state guards in `applySumupCheckoutStatus` (never remove them): a non-`PAID`
  checkout status (PENDING/FAILED/EXPIRED/CANCELLED) only updates its own
  `payments` row and **never** touches the reservation or its calendar blocks
  (a late FAILED webhook on a stale checkout used to downgrade a paid stay to
  `pending_payment`, which the hold maintenance then expired); a `paid` row is
  never downgraded; `PAID` is applied only while the reservation awaits it
  (initial: `pending_payment` / `payment_expired` / `payment_setup_failed`;
  adjustment: `pending_adjustment_payment`, latest supplement only). A redelivery of an
  already-paid checkout is a no-op; any other `PAID` (double payment, payment
  after cancellation) is recorded as paid, logged `payment_unexpected` and
  raises the `sumup_unexpected_payment:<checkout>` admin alert — the
  reservation is never resurrected, the host decides on the refund.
- silent-webhook detection: the webhook logs every reception
  (`sumup_webhook_received`, with `reservationId`); `checkSumupWebhookDelivery`
  (run by the hold maintenance) alerts `sumup_webhook_missing` once per payment
  that turned `paid` more than 15 min ago with no webhook received since its
  checkout was created. The reconciliation hides a broken webhook from guests,
  this check makes sure the host still learns about it.
- `createHostedCheckout` compares the `return_url` SumUp actually stored with
  `sumupWebhookUrl` and raises `sumup_return_url_mismatch` on any difference
  (runtime guard; `npm run check:payment` exercises it after each deploy). A
  webhook rejected by `SUMUP_WEBHOOK_SECRET` raises `sumup_webhook_rejected`
  (the secret is not set in production; the signature header is unverified).

Reservation history (admin):

- `reservations` ne conserve que l'état courant : tout changement de dates laisse
  une trace dans `sync_logs` (`reservation_id`, migration `0019`). Le panneau
  « History » des détails de réservation (`/admin/booking`, chargé via
  `GET /api/admin/booking?history=<id>`) affiche la timeline : modification
  client (`reservation_updated`), départ anticipé (`early_departure`),
  annulation client (`reservation_cancelled`), relance de paiement
  (`payment_resumed`), rotation de lien, renvois d'e-mail, plus les e-mails et
  leur état de remise et les **paiements SumUp** (initial / ajustement /
  remboursement : montant, statut, référence de transaction). Les payloads
  portent l'avant/après (`previousCheckOutDate` / `newCheckOutDate`,
  `previousTotal` / `nextTotal`). Le tri et les libellés sont dans
  `functions/_lib/reservation-history.js` (`buildReservationTimeline`), testés
  par `scripts/booking-logic-tests.mjs` — ne pas les dupliquer dans le script
  inline du dashboard.
- `insertSyncLog` / `listRecentSyncLogs` / `listRecentEmailLogs` dégradent
  proprement si la migration `0019` n'est pas appliquée (repli sans la colonne) :
  déployer le code avant la migration ne casse jamais le journal.
- toute nouvelle action qui touche `check_in_date` / `check_out_date` ou les
  montants doit écrire un `sync_logs` avec `reservationId` et l'avant/après —
  sinon l'information est perdue à jamais.

Manual calendar blocks (admin):

- the admin dashboard (`/admin/booking`) can block specific dates per unit (`source = 'manual'`, `status = 'active'`, `reservation_id IS NULL`) with an optional note; see `createManualCalendarBlock` / `deleteManualCalendarBlock` / `listManualCalendarBlocks` in `db.js` and the `create_calendar_block` / `delete_calendar_block` actions in `functions/api/admin/booking.js`
- manual blocks block direct availability via `getAvailabilityConflicts` and are included in the ICS export feed (`functions/_lib/ics.js`, `functions/_lib/ics-feed.js`) so they also close the dates on Booking.com/Airbnb
- `migrations/0015_add_manual_calendar_block_note.sql` adds the `note` column; the `db.js` helpers degrade gracefully (empty note) if it has not been applied yet

OTA booking source links (admin):

- the admin dashboard (`/admin/booking`) lists upcoming stays imported from external calendars in an "Upcoming OTA bookings" table, each with a link to the matching OTA extranet for the guest details; see `listUpcomingExternalCalendarBlocks` in `db.js`, the `externalBlocks` field in `functions/api/admin/booking.js`, and the `OTA_SOURCES` map in `functions/admin/booking.js`
- the table has Unit / Stay / Source filters (Stay defaults to "Next 30 days") and paginates beyond 10 rows; it reuses the `admin-res-table` mobile stacking to avoid horizontal overflow
- add the OTA login URL to `OTA_SOURCES` when connecting a new OTA; do not hardcode it elsewhere
- `migrations/0016_add_parking_nomady_calendar.sql` adds the import-only Nomady iCal source for the parking space (`calendar_parking_nomady`, `source_code = 'nomady'`, `is_reference = 0`)

Management links (manage token) — policy:

- `booking_tokens` stores only `sha256(token)`, so a link can never be re-sent:
  an e-mail either mints an **additional** valid token or **rotates** (revokes
  the existing ones).
- **automatic flows never rotate**: `createManageToken(env, id)` without
  `{ rotate: true }` for `payment_expired`, `payment_reminder` and
  `arrival_instructions`. Rotating there silently killed the link from the
  confirmation e-mail the customer still had (incident 26.10.2026: a client
  facing a declined card could no longer reach the "pay now" page at all).
  This is safe: `resume_payment` / `update` re-check availability, pricing and
  permissions, so an older still-valid link cannot commit anything wrong.
- **rotation is explicit only**: admin action `rotate_manage_token`
  (`functions/api/admin/booking.js`, "New link" button in the reservation
  details of `/admin/booking`) when the customer lost the link or it leaked —
  it returns the fresh `manageUrl` and logs `manage_token_rotation` without ever
  logging the token; and `cancelReservation` (`db.js`), which revokes on
  cancellation.
- **use cases of the "New link" button** (permanent feature, not a migration
  aid): customer lost the e-mail / cannot find the link; link leaked (wrong
  recipient, shared in a chat channel, screenshot); customer paid cash and the
  host wants to cut online access. It revokes the previous links, so it is the
  wrong tool to merely "re-send" a link — several valid links coexist per
  reservation, so reuse the link already known instead.
- full reference (emission table, implementation, guard rail):
  `BOOKING_TECH_SETUP.md` → « Lien de gestion (manage token) — regles d'usage » ;
  business rules: `BOOKING_SYSTEM_SPEC.md` → « Cycle de vie du lien de gestion ».
- never put the token in a URL that a third party logs (SumUp `redirect_url`,
  Referer, access logs): prefer the `candc_manage_token` HttpOnly cookie
  (`functions/_lib/cookies.js`) with a tokenless page.
- `scripts/booking-logic-tests.mjs` enforces this: `{ rotate: true }` anywhere
  in `functions/` outside the admin allowlist fails `npm test`, and
  `createManageToken` without `rotate` must not emit the revoke `UPDATE`.

WC/shower access confirmation (important):

- a paid reservation with `wc_shower_requested = 1` is auto-confirmed (`wc_shower_confirmed = 1`) by the SumUp webhook on payment (including paid adjustment payments); see `functions/api/booking/sumup/webhook.js` and `setReservationWcConfirmation` in `db.js`
- the admin panel can manually confirm or revoke WC access (admin action `update_wc_confirmation` in `functions/api/admin/booking.js`); revoking refunds the WC fee portion (unit-level `wcShowerCleaningFeeChf` or env default) via the existing refund machinery and logs a `wc_confirmation` sync log
- the flag is only ever set for reservations with `wc_shower_requested = 1` (unit-level `allowsWcShowerOption` gates the option itself); the Google Calendar export reflects the confirmed state

Early departure (admin):

- admin action `early_departure` (`functions/api/admin/booking.js`, "Early departure" row in the reservation details of `/admin/booking`) shortens a confirmed/modified stay (guests leaving earlier than planned, Booking.com/Airbnb "Modify booking" standard): the remaining nights are freed immediately on the calendar (direct + ICS export feed) without cancelling; see `BOOKING_TECH_SETUP.md` → « Départ anticipé (early departure) »
- refunding the unused nights is the host's choice (default checked only for flexible rate plans; non-refundable rates are not refunded — Booking.com standard); without refund the amounts stay untouched (paid = reservation total); the `booking_modification` guest email is optional (`sendEmail`)
- deliberate deviations from the customer manage flow: check-in in the past allowed, no minimum-stay check, no live OTA re-check (already-confirmed stay is DB-only per spec), original `refundable_policy_type` preserved
- implementation gotcha: in the admin dashboard, `renderReservations` receives a composed display `status` ("confirmed / paid") — eligibility checks must use `rawStatus`

When changing booking behavior, check all of:

- `functions/_lib/validation.js`
- `functions/_lib/pricing.js`
- `functions/_lib/db.js`
- `functions/_lib/catalog.js`
- `migrations/0001_booking_schema.sql`
- any follow-up migration if pricing tiers changed, notably `migrations/0008_merge_weekly_discount_into_long_stay_tiers.sql`

When changing public booking UI, also check:

- `src/_includes/booking-page.njk`
- `src/assets/js/booking-flow.js`
- `src/llms.txt`
- `src/.well-known/site-context.json`

When changing the customer-facing management or payment-confirmation pages, also check:

- `functions/_lib/manage-i18n.js` — UI strings for the manage + confirmation pages in all 7 site languages (fr, en, de, es, pt, it, nl)
- `functions/booking/manage/[token].js` — renders in the reservation's stored `locale` (Accept-Language fallback)
- `functions/booking/confirmation.js` — same locale logic for the post-payment page
- `functions/api/booking/manage/[token].js` — status notices must stay in sync with `manage-i18n.js`

Current WebMCP exposure:

- public parking booking page exposes:
  - declarative checkout form metadata
  - imperative read-only availability and quote tools
- public studio booking page exposes:
  - declarative checkout form metadata
  - imperative read-only availability and quote tools
- booking management page exposes declarative update metadata
- admin pages are intentionally not documented as public WebMCP surfaces

When changing sync behavior, also check:

- `functions/api/internal/sync/booking-ics.js`
- `functions/api/internal/sync/google-calendar.js`
- `functions/api/booking/sumup/webhook.js`
- `functions/_lib/ntfy.js`
- `functions/_lib/jobs.js`
- `functions/_lib/ics-feed.js`
- `functions/_lib/ics.js`

## Admin alerts and monitoring

- `functions/_lib/alerts.js` — `sendAdminAlert()` warns the admin
  (`ADMIN_NOTIFICATION_EMAIL`, default bonjour@candc.ch) by email (Resend)
  and ntfy push on booking-critical server errors only: reservation
  creation 500, SumUp checkout/webhook failures, availability/quote 500s.
  Deduped to one alert per key per 30 min (via `email_logs`, reservation_id
  NULL). Never used for normal 400/409 responses. Check all error paths in:
  `functions/api/booking/reservations.js`, `availability.js`, `quote.js`,
  `functions/api/booking/sumup/webhook.js`.
- `runFunnelHealthCheck` (jobs.js, action `funnel_check`) — read-only
  periodic probe (availability + quote for future windows, no reservation
  created) triggered every 2 h by the sync worker; alerts the admin on
  failure. `functions/api/internal/jobs/run.js` exposes the action.
- `runSensitiveDataRetention` (jobs.js, action `retention`, daily 04:20 via
  sync worker, manual trigger in admin) — anonymizes the sensitive guest
  identity fields (`guest_id_document_number`, `guest_nationality`,
  `guest_date_of_birth`) once the stay ended more than
  `SENSITIVE_DATA_RETENTION_MONTHS` (default 12) ago; booking/billing data
  stays (10-year accounting records). See the privacy policy
  (`src/fr/legal.njk`, section "Durée de conservation des données").
- `runEmailDeliveryCheck` (jobs.js, action `email_delivery_check`, hourly
  at :20 via the sync worker) — fills the gap left by `email_logs.status =
  'sent'` (which only means Resend accepted the send): it queries the Resend
  API for recent sends, stores the real delivery event in
  `email_logs.delivery_status` (`migrations/0017_add_email_delivery_status.sql`)
  and sends a deduped `email_not_delivered:<reservation>:<type>` admin alert
  on `bounced` / `complained` / `failed`. Triggered by the 01.11.2026 incident:
  the `arrival_instructions` email of `PARK-20261101-B62F74EB` was logged
  `sent` while Resend reported `554 5.7.1 Command rejected` — the guest was
  never reached and the host never knew. Fail-open: a Resend or D1 error is
  counted (`errors`) and never breaks the cron.
- Admin action `resend_email` (`functions/api/admin/booking.js`, "Resend"
  select+button in the reservation details of `/admin/booking`) — explicit,
  human-triggered replay of `booking_confirmation`, `booking_modification`,
  `arrival_instructions`, `departure_instructions` or `review_request`
  (`RESENDABLE_EMAIL_TYPES`). Deliberately **not** deduped (a human asked),
  and it mints an **additional** manage token (never `{ rotate: true }`, see
  "Management links"). The reservation details panel shows the per-email
  delivery state from `email_logs.delivery_status`.
- Contact form: public `POST /api/contact/` (`functions/api/contact.js`) sends
  via Resend to `ADMIN_NOTIFICATION_EMAIL` (default bonjour@candc.ch); spam
  protection = honeypot + time-trap + Turnstile (active in production: site
  key injected at build time via `TURNSTILE_SITE_KEY`, secret
  `TURNSTILE_SECRET_KEY` bound; checked BEFORE the rate limit so bots never
  consume KV quota) + KV rate limit 1 msg/h per IP and per email (binding
  `CONTACT_KV` in `wrangler.toml`, fail-open if KV unavailable; rate-limit
  keys are prefixed `candc:contact:` because the KV namespace is shared with
  the cedric-v project (cedricv.com uses `cedricv:contact:` /
  `cedricv:newsletter:` keys — no collision, independent counters). UI strings
  live in `translations.json` under `contactForm.*`.
- Contact email obfuscation: `bonjour@candc.ch` must NEVER appear in clear
  text in HTML/JS — and never as a simple JS string concatenation either,
  because the build minifier (terser `minifyJS`) folds it back into a literal,
  making it harvestable in every page's HTML. Always use the base64
  `atob('Ym9uam91ckBjYW5kYy5jaA==')` pattern (footer.njk, contact/parking
  pages, `src/fr/legal.njk`).
- On direct-booking creation, in addition to the CC'd confirmation email, a
  dedicated `admin_new_booking` alert email (French, full guest contact
  details, ID document number masked for LPD/GDPR compliance) is sent to
  `ADMIN_NOTIFICATION_EMAIL` via `sendNewBookingAdminEmail` (booking-ops.js).
  The admin dashboard shows per-reservation expandable guest details with a
  masked-by-default ID document number (`functions/admin/booking.js`,
  `functions/api/admin/booking.js`, `listAdminReservations` in db.js).
- Post-deploy verification: `.github/workflows/deploy-check.yml` waits for
  the Cloudflare Pages deployment, builds, runs `npm test` and the live
  payment funnel check (`npm run check:payment`). Needs the optional
  `CF_API_TOKEN` repo secret (Pages read + account read) to wait for the
  exact deployment instead of a fixed delay.

## Migrations D1

- appliquer les migrations **uniquement** avec
  `wrangler d1 migrations apply candc-booking --remote`, jamais avec
  `wrangler d1 execute --file=./migrations/...` : le SQL s'exécute mais rien
  n'est enregistré dans `d1_migrations`, et le suivi diverge de la base (un
  `apply` ultérieur rejoue alors des `ALTER TABLE ADD COLUMN` déjà passés).
  Détail et historique du backfill : `DEPLOYMENT.md` → « Appliquer les
  migrations D1 ».
- deux fichiers portent le préfixe `0007` (`0007_add_parking_may_2026_rate.sql`,
  `0007_long_stay_discount_tiers.sql`) ; wrangler suit les migrations par nom
  de fichier, les deux sont enregistrées — prochaine migration libre : `0021`
  (`0018` = tarif de base du parking à 22 CHF, `0019` = `sync_logs.reservation_id`,
  `0020` = tarif de base du studio à 96.50 CHF).

## Verification

Run after meaningful changes:

```bash
npm run build
npm test
```

Any change to a booking handler (`functions/api/booking/`, `functions/api/admin/`)
needs a case in `scripts/booking-handler-tests.mjs`: it runs the real handlers on
a SQLite database built from `migrations/` (`scripts/test-support/booking-env.mjs`).

If editing functions-only logic, import checks via Node ESM are also useful.

After deploying to production (or after ANY Cloudflare env-var change), verify the live payment funnel:

```bash
npm run check:payment
```

(exit 0 = SumUp secrets bound and a hosted-checkout link is generated; exit 1 = secrets missing, restore with `npm run secrets:push` and redeploy — see DEPLOYMENT.md "Processus recommande").

The script books a real 2-night smoke stay (4 nights for the studio, its
minimum stay) and cancels it immediately. A booked calendar must never turn
this check red: when the API answers `409 conflict` (direct stay, OTA import or
admin manual block) it walks forward — `OFFSET_DAYS` 45 then steps of
`OFFSET_STEP_DAYS` 15, up to `MAX_DATE_ATTEMPTS` 8 windows — and only fails if
no window is free (explicitly reported as a booking conflict, not a payment
problem).

A GitHub Action (`.github/workflows/deploy-check.yml`) runs this check
automatically after every push to `main` once the Pages deployment is live.

CI / deployment pipeline (see DEPLOYMENT.md "CI avant deploiement"):

- `.github/workflows/ci.yml` — pre-merge gate on every PR and push to main:
  `npm audit --omit=dev`, build, full test suite. No secrets required.
- branch protection on `main`: changes only via pull request; required checks
  are `Build & test` (ci) and `scan` (gitleaks); force-push/deletion blocked,
  enforced for admins too.
- Renovate (`renovate.json`) keeps dependencies updated: devDependencies
  minor+patch auto-merge through the required CI; prod `dependencies` and all
  major updates always get human review. Repo setting *Allow auto-merge* must
  stay enabled.

## Known unfinished areas

- production credential wiring
- Google Calendar remains optional and disabled by default in production until credentials are finalized
- automatic refunds now exist, but fallback to manual follow-up if SumUp transaction coverage is incomplete or a refund API call fails
- **reservation audit trail (not planned yet)**: the per-reservation history lives
  in `sync_logs` (migration `0019`), which is an *operational* journal (ICS
  imports, jobs, alerts) — not an immutable record. If dispute-grade proof ever
  becomes necessary (customer claim, OTA audit, 10-year accounting), add an
  append-only `reservation_events` table (`reservation_id`, `event_type`,
  `actor`, `before_json`, `after_json`, `created_at`, no application `UPDATE` /
  `DELETE`) and have the "History" panel read both. See `PROJECT_SUMMARY.md` →
  « Ameliorations envisagees ».
- **no admin alert on `ntfy` quota**: a refused push (`429 limit reached: daily
  message quota reached`, ntfy.sh free plan) is only stored as a `failed`
  `sync_logs` row. On 26.10.2026 two booking notifications were silently lost.
  Planned improvement: `sendAdminAlert` with a deduplicated key on the first 429
  of the day (`functions/_lib/ntfy.js`).

## Current pricing note

- long-stay discounts are unit-specific tiers
- the quote UI now shows a single `Long-stay discount` line only
- the old separate `7+ nights` discount line has been merged into those tiers
- the admin UI supports up to `4` tiers per unit
- special pricing periods live in `rate_periods` (admin « Special pricing period »,
  priority + date range) and override `rentable_units.default_base_rate` per night
- winter electricity: the extra heating load is folded into a seasonal
  `rate_periods` rate. There is deliberately **no separate « electricity » option**
  in the booking funnel — electricity stays included in the base rate (type J / T11,
  10 A outlet), and the surcharge is carried by the period rate
- keep the public rate note (`translations.json` → `parking.ratesNote`, 7 languages)
  aligned with the CGV (`src/fr/legal.njk` §2): special periods apply to new bookings
  and the price shown in the pre-payment summary prevails

## Contributor note

If you add a new rentable unit, update:

- `rentable_units` seed data
- any relevant `external_calendar_sources`
- front funnel entrypoints if the unit should be customer-facing

## Git hygiene (parallel work)

Another agent/session is working in parallel on this repository (e.g. manage-token
lifecycle refactors). The working tree can therefore contain uncommitted changes
that are NOT yours at any moment.

- always check `git status --short` before committing and stage ONLY the files
  you touched (explicit `git add <file>...`), never `git add -A`
- never commit or revert files modified by the parallel session
- if you need a full snapshot, prefer `git stash -u` or commit your own files only

## Commit messages (Conventional Commits, always in English)

Every commit message in this repository follows
[Conventional Commits](https://www.conventionalcommits.org/) and is **always
written in English**:

```text
<type>(<scope>): <description>
```

- `type`: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`,
  `ci`, `chore`, `revert`
- `scope`: optional — the module or area concerned (`booking`, `admin`, `seo`,
  `ota`…)
- `description`: imperative mood, English, no trailing period, ≤ 72 characters

Examples:

```text
feat(booking): add manage link rotation action
fix(ota): keep the ICS export free of expired holds
docs: document the D1 migration procedure
chore(deps): update dependencies
```

A French commit message (`feat(booking): ajouter la rotation du lien`) is **not**
compliant — rewrite it in English. The `type` and `scope` keywords are technical
standards, so keeping them in English avoids any ambiguity.

Workflow: never push directly to `main` (branch + pull request), one commit =
one coherent change, and run `npm run build` + `npm test` before pushing.
