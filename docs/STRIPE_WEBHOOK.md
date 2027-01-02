# Stripe webhook credit granting

Paid Stripe checkouts grant credits **only** through the server webhook
(`POST /api/stripe/webhook`, implemented in
`services/billing/stripeWebhook.ts`). The browser success redirect grants
nothing, and Firestore rules forbid client-side credit increases.

## How it works

1. `POST /api/create-checkout-session` requires a signed-in Firebase user
   (guest workspaces have no credit balance) and stamps the session
   metadata with `tenantId`/`userId` (the Firebase uid) and `priceKey`,
   sets `client_reference_id` to the same uid, and stamps the same
   owner/`priceKey` onto the PaymentIntent via
   `payment_intent_data.metadata` (session metadata does not propagate
   to the PaymentIntent/charge, so refund and charge events would
   otherwise carry nothing identifying whose credits they bought).
2. Stripe delivers `checkout.session.completed` (and, for delayed payment
   methods, `checkout.session.async_payment_succeeded`) to the webhook.
   Only those string event types fulfill: a non-string `type` (e.g. an
   array that would coerce to `checkout.session.completed`) reads as
   missing and is ignored, never granting.
3. The handler verifies the `stripe-signature` header against the raw
   request bytes with `STRIPE_WEBHOOK_SECRET`, then grants only when
   `payment_status` is the string `paid` (or `no_payment_required`);
   a non-string `payment_status` (e.g. an array that would coerce to
   `paid`) reads as not-paid and never grants, and the checkout-status
   view likewise never displays it as paid.
4. Credits come from the server-side `PRICE_CATALOG`, never from metadata
   amounts. The balance increment (`users/{uid}.credits`) and a
   `stripe_credit_grants/{sessionId}` record are written in one atomic
   Firestore commit; the grant record's `exists: false` precondition makes
   duplicate deliveries and Stripe retries exactly-once.
5. Responses: `200` granted/duplicate/ignored, `400` bad signature,
   `500` transient failure (Stripe retries), `503` webhook not configured
   (Stripe retries and the problem is visible in the dashboard).

Before granting, the session must also be internally consistent: a
top-level event `object` discriminator of `event` when present
(absent/null is tolerated, but a present value naming another kind —
including `v2.core.event`, a thin event carrying no session snapshot —
or a non-string such as `["event"]` means the delivery is not a v1
snapshot event and never grants), a boolean event `livemode` when
present (absent/null is tolerated, but a present `"true"`, `1` or
`["true"]` names no mode — granting would record `livemode: false` for
a possibly-live payment and skip the session/event mode check — so it
never grants), a well-formed `evt_…` event `id` when present
(absent/null is tolerated, but a present non-string such as
`["evt_…"]` or `{}` would otherwise be coerced into a fabricated event
id in the grant record, so it never grants), a session
`object` discriminator of `checkout.session` when present (absent/null
is tolerated, but a present value naming another Stripe object kind —
or a non-string such as `["checkout.session"]` — means the payload does
not describe a Checkout Session and never grants; the checkout-status
view likewise promises no credits for it), a non-empty string `mode`
when present (absent/null is tolerated, but `mode` is a non-nullable
enum — `payment`/`setup`/`subscription` — so a present `""`, `0` or
`false` is malformed, not absent, and never grants; the checkout-status
view likewise promises no credits for it), the
string status `complete` when present (absent/null is tolerated, but a
non-string/empty status such as `["open"]` is present, not absent, and
never grants; the checkout-status view likewise promises no credits for
it), a positive safe-integer `amount_total` when
`payment_status` is `paid` (past `MAX_SAFE_INTEGER` the exact minor
units cannot be recorded and Firestore would reject the grant record's
int64 `integerValue`, so it acks uncreditable instead of retrying; a
free session reports
`no_payment_required`), an `amount_total` of exactly 0 when present and
`payment_status` is `no_payment_required` (in payment mode that status
means a zero total, so a priced session reporting it was never paid
for; absent/null is tolerated), a three-letter ISO `currency` when present
(absent/null is tolerated, as the field is nullable; a malformed value
would otherwise be stored verbatim beside `amount_total` in the grant
record), a session `livemode` that is a boolean when present and agrees
with the event's `livemode` (the mode guard checks the event alone, so a
test-mode session inside a live event would otherwise grant real credits
for a simulated payment; absent/null is tolerated), string-valued
`tenantId`/`userId` metadata that agree on whose balance to credit
(Stripe metadata is a string-to-string map; a non-string stamp such as
an array that would coerce to a uid is refused, as is a non-string
`priceKey`), and a
`client_reference_id` (when present)
naming that same owner. A session contradicting itself is not granted.
An event carrying a top-level `account` id (a connected account's
session, paid to that account rather than this one) is likewise acked
uncreditable and never grants.
The checkout-status endpoints apply the same checks (plus
`mode: payment`) before reporting credits, so the return page never
promises credits the webhook would refuse; such a session reports paid
with 0 credits, like an unknown package. That includes the owner
binding: a paid session whose `tenantId`/`userId` stamps name no
signed-in user (guest workspace, absent or empty stamps, or only a
`client_reference_id` with no metadata owner) is uncreditable in the
webhook, so the status view likewise reports it paid with 0 credits
instead of promising a pack that will never be granted.

A paid session that cannot be credited (e.g. created by a guest workspace
before this change, or an unknown package) is acked with `200` and logged
as `stripe_webhook_uncreditable` with the session id for manual
reconciliation (refund or manual grant). Refunds/chargebacks do **not**
currently claw credits back — that is an owner decision still to make.
To keep that decision implementable later, each grant record also stores
the session's `paymentIntentId` and `customerId` when present: refund
events identify a charge by payment intent, not by checkout session, so
these are the keys a future clawback would look the grant up by.

## Owner setup (required before payments grant credits)

1. **Stripe dashboard** → Developers → Webhooks → Add endpoint:
   - URL: `https://smartscout.online/api/stripe/webhook`
   - Events from: **Your account** (not Connected accounts — sessions are
     created on this account only, and the handler refuses to grant on a
     connected-account event, which carries a top-level `account` id)
   - Events: `checkout.session.completed`,
     `checkout.session.async_payment_succeeded`
   - Copy the endpoint's signing secret (`whsec_...`).
2. **Firebase console** → Project settings → Service accounts → Generate
   new private key. This JSON is a server secret.
3. **Hostinger environment variables**:
   - `STRIPE_WEBHOOK_SECRET` = the `whsec_...` from step 1
   - `FIREBASE_SERVICE_ACCOUNT_JSON` = the service-account JSON from
     step 2, as a single line
   - (already needed for checkout) `STRIPE_SECRET_KEY`,
     `STRIPE_PRICE_*`, `PUBLIC_BASE_URL=https://smartscout.online`
   - Optional overrides: `FIREBASE_PROJECT_ID`,
     `FIREBASE_FIRESTORE_DATABASE_ID` (defaults match
     `firebase-applet-config.json`), or `FIREBASE_CLIENT_EMAIL` +
     `FIREBASE_PRIVATE_KEY` instead of the JSON.
4. Deploy, then in the Stripe dashboard send a test event / complete a
   test-mode checkout and confirm: webhook delivery `200`, a
   `stripe_credit_grants/{sessionId}` document exists, and the buyer's
   credit balance increased. Resending the same event must return
   `outcome: "duplicate"` and not change the balance.

Granting is deadline-bounded: the OAuth token exchange, starter-balance
create and atomic commit share one 20-second budget, so a hung Google call
fails the delivery with `500` (Stripe retries) instead of hanging the
webhook past Stripe's delivery timeout. If a commit landed before its
response was lost, the retry returns `outcome: "duplicate"` and does not
grant twice.

Mode guard: the server derives the expected event mode from the
`STRIPE_SECRET_KEY` prefix (`sk_live_`/`rk_live_` vs `sk_test_`/`rk_test_`).
A test-mode event reaching a live server is acked and ignored, so a test
webhook secret pasted into production can never grant real credits; a live
event reaching a test-keyed server returns `503` so Stripe keeps retrying
until the live keys/secret are in place. A present non-boolean event
`livemode` is not a mode mismatch: it names no mode and retrying cannot
fix it, so it acks `uncreditable` on either server instead of `503`/ignore;
an absent/null `livemode` still counts as a mismatch (fail-closed). Keep
test and live keys, prices
and webhook secrets in their own environments.

Until steps 1–3 are done the endpoint returns `503` and Stripe keeps
retrying deliveries for up to 3 days, so completing setup shortly after a
payment still results in the grant.
