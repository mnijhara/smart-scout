// Regression: Stripe webhook credit granting.
//
// Paid checkouts must grant credits exactly once, only on a
// signature-verified paid event, sized from the server catalog — never
// from the success_url redirect (round 1), client input, or metadata
// amounts. Duplicate deliveries must not double-grant; transient
// failures must 500 so Stripe retries; unconfigured must 503, not ack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import Stripe from 'stripe';
import {
  PRICE_CATALOG,
  lookupPricePackage,
  STARTER_CREDITS,
  planCreditGrant,
  checkoutSessionStatusView,
  resolveFirestoreGrantConfig,
  createFirestoreCreditGranter,
  createStripeWebhookHandler,
  expectedLivemodeFromStripeKey,
} from '../services/billing/stripeWebhook';

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// --- planCreditGrant decision matrix ---------------------------------------
function sessionEvent(overrides: any = {}, eventOverrides: any = {}) {
  return {
    id: 'evt_test_1',
    type: 'checkout.session.completed',
    livemode: false,
    data: {
      object: {
        id: 'cs_test_abc123',
        mode: 'payment',
        status: 'complete',
        payment_status: 'paid',
        amount_total: 49900,
        currency: 'inr',
        payment_intent: 'pi_test_123',
        customer: 'cus_test_123',
        metadata: { tenantId: 'uidABC123', userId: 'uidABC123', credits: '100', packageName: 'Audio Interview Pack', priceKey: 'price_pack_10' },
        ...overrides,
      },
    },
    ...eventOverrides,
  };
}

const grantPlan = planCreditGrant(sessionEvent());
assert.equal(grantPlan.action, 'grant');
if (grantPlan.action === 'grant') {
  assert.equal(grantPlan.grant.uid, 'uidABC123');
  assert.equal(grantPlan.grant.credits, 100);
  assert.equal(grantPlan.grant.sessionId, 'cs_test_abc123');
  // Reconciliation keys for a future refund clawback (refund events carry
  // payment_intent, not the checkout session id).
  assert.equal(grantPlan.grant.paymentIntentId, 'pi_test_123');
  assert.equal(grantPlan.grant.customerId, 'cus_test_123');
}
// Expanded objects yield their id; malformed/absent ids record null and
// never block or alter the grant.
const expanded = planCreditGrant(sessionEvent({ payment_intent: { id: 'pi_expanded_9' }, customer: { id: 'cus_expanded_9' } }));
assert.equal(expanded.action === 'grant' && expanded.grant.paymentIntentId, 'pi_expanded_9');
assert.equal(expanded.action === 'grant' && expanded.grant.customerId, 'cus_expanded_9');
for (const bad of ['pi_../../etc', 'ch_wrong_kind', '', 42, null, { id: 'ch_wrong_kind' }, {}]) {
  const p = planCreditGrant(sessionEvent({ payment_intent: bad, customer: bad }));
  assert.equal(p.action, 'grant', 'bad reconciliation ids must not block granting');
  if (p.action === 'grant') {
    assert.equal(p.grant.paymentIntentId, null);
    assert.equal(p.grant.customerId, null);
    assert.equal(p.grant.credits, 100);
  }
}
// Tampered/stale metadata credits never change the grant size.
const tampered = planCreditGrant(sessionEvent({ metadata: { tenantId: 'uidABC123', credits: '100000', priceKey: 'price_solo_1' } }));
assert.equal(tampered.action === 'grant' && tampered.grant.credits, PRICE_CATALOG.price_solo_1.credits);
// Async payment success grants; completed-but-unpaid does not.
assert.equal(planCreditGrant(sessionEvent({}, { type: 'checkout.session.async_payment_succeeded' })).action, 'grant');
assert.equal(planCreditGrant(sessionEvent({ payment_status: 'unpaid' })).action, 'ignore');
assert.equal(planCreditGrant(sessionEvent({ payment_status: 'no_payment_required', amount_total: 0 })).action, 'grant');
// payment_status is a string enum (paid/unpaid/no_payment_required), the
// fulfillment signal itself. A non-string must not be String()-coerced
// into it: ['paid'] coerces to 'paid' and would mint credits on a
// session that never reported payment as a string.
for (const [payment_status, amount_total] of [[['paid'], 49900], [['no_payment_required'], 0], [true, 49900], [1, 49900], [{ toString: () => 'paid' }, 49900]] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({ payment_status, amount_total })).action,
    'ignore',
    `non-string payment_status ${JSON.stringify(payment_status)} must not grant`,
  );
}
// Other events and subscription mode are ignored, not granted.
assert.equal(planCreditGrant(sessionEvent({}, { type: 'payment_intent.succeeded' })).action, 'ignore');
// Event type is a string enum and the fulfillment signal itself: a
// non-string must not be String()-coerced into it —
// ['checkout.session.completed'] coerces to that type and would mint
// credits on an event that never reported its type as a string.
for (const type of [['checkout.session.completed'], ['checkout.session.async_payment_succeeded'], true, 1, { toString: () => 'checkout.session.completed' }] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({}, { type })).action,
    'ignore',
    `non-string event type ${JSON.stringify(type)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({ mode: 'subscription' })).action, 'ignore');
// Session `mode` is a non-nullable string enum (payment/setup/
// subscription). A present-but-falsy value ('', 0, false) is malformed,
// not absent: reading it as absent would grant on a session that never
// reported payment mode. Absent/null stays tolerated (older
// fixtures/API shapes), as with status/object. (A whitespace string is
// truthy and already ignored as a non-'payment' mode above.)
for (const mode of ['', 0, false] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({ mode })).action,
    'uncreditable',
    `paid with session mode=${JSON.stringify(mode)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({ mode: 'payment' })).action, 'grant', 'payment mode still grants');
assert.equal(planCreditGrant(sessionEvent({ mode: null })).action, 'grant', 'null mode still grants');
assert.equal(planCreditGrant(sessionEvent({ mode: undefined })).action, 'grant', 'absent mode still grants');
// The Checkout Session's `object` discriminator is the string
// 'checkout.session'. A present value naming another Stripe object kind
// (or a non-string that would coerce to it) means data.object does not
// describe a Checkout Session at all, however paid-looking its other
// fields are. Absent/null stays tolerated (older fixtures/API shapes).
for (const object of ['payment_intent', 'charge', ['checkout.session'], true, 1, '', { toString: () => 'checkout.session' }] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({ object })).action,
    'uncreditable',
    `paid with session object=${JSON.stringify(object)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({ object: 'checkout.session' })).action, 'grant', 'correct object discriminator still grants');
assert.equal(planCreditGrant(sessionEvent({ object: null })).action, 'grant', 'null object discriminator still grants');
assert.equal(planCreditGrant(sessionEvent({ object: undefined })).action, 'grant', 'absent object discriminator still grants');
// The top-level Event's `object` discriminator is the string 'event' on a
// v1 snapshot delivery. A present value naming another kind (including a
// v2 thin event, whose payload carries no session snapshot to grant on)
// or a non-string that would coerce to 'event' means the delivery does
// not describe a v1 Event at all. Absent/null stays tolerated.
for (const object of ['checkout.session', 'charge', 'v2.core.event', ['event'], true, 1, '', { toString: () => 'event' }] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({}, { object })).action,
    'uncreditable',
    `paid with event object=${JSON.stringify(object)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({}, { object: 'event' })).action, 'grant', 'correct event discriminator still grants');
assert.equal(planCreditGrant(sessionEvent({}, { object: null })).action, 'grant', 'null event discriminator still grants');
assert.equal(planCreditGrant(sessionEvent({}, { object: undefined })).action, 'grant', 'absent event discriminator still grants');
// Guest workspace / unknown package / bad session id are uncreditable.
assert.equal(planCreditGrant(sessionEvent({ metadata: { tenantId: 'guest:abc123', priceKey: 'price_pack_10' } })).action, 'uncreditable');
assert.equal(planCreditGrant(sessionEvent({ metadata: { tenantId: 'uidABC123', priceKey: 'price_nope' } })).action, 'uncreditable');
assert.equal(planCreditGrant(sessionEvent({ id: '../../etc' })).action, 'uncreditable');
assert.equal(planCreditGrant(sessionEvent({ metadata: {} })).action, 'uncreditable');
// Session consistency: a fulfillment event whose session contradicts itself
// must not grant. Retrying cannot fix these, so they take the ack +
// error-log reconciliation path (uncreditable), never a silent grant.
// - status present but not 'complete' (open/expired) on a paid session
// - payment_status 'paid' with a non-positive / non-integer / missing
//   amount_total (a truly free session is 'no_payment_required', not 'paid')
// - tenantId and userId metadata disagreeing about whose balance to credit
for (const status of ['open', 'expired']) {
  assert.equal(planCreditGrant(sessionEvent({ status })).action, 'uncreditable', `paid but status=${status} must not grant`);
}
// status is a nullable string enum (open/complete/expired): absent/null is
// tolerated above, but a present non-string/empty value is not 'complete'
// and must not be read as absent — ['open'] would otherwise grant on a
// session that never reported completion, and ['complete'] likewise.
for (const status of [['open'], ['expired'], ['complete'], true, 1, '', { toString: () => 'complete' }] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({ status })).action,
    'uncreditable',
    `paid with non-string/empty status ${JSON.stringify(status)} must not grant`,
  );
}
// Beyond Number.MAX_SAFE_INTEGER a JS number cannot name the exact minor
// units Stripe charged, and String(1e21) is '1e+21' — not a valid Firestore
// int64 integerValue — so granting would fail the commit permanently and
// 500-retry for days instead of acking uncreditable for reconciliation.
for (const amount_total of [0, -100, 499.5, null, '49900', Number.MAX_SAFE_INTEGER + 1, 1e21]) {
  assert.equal(
    planCreditGrant(sessionEvent({ amount_total })).action,
    'uncreditable',
    `paid with amount_total=${JSON.stringify(amount_total)} must not grant`,
  );
}
assert.equal(
  planCreditGrant(sessionEvent({ metadata: { tenantId: 'uidABC123', userId: 'uidOTHER999', priceKey: 'price_pack_10' } })).action,
  'uncreditable',
  'tenantId/userId disagreement must not grant to either',
);
// client_reference_id is stamped with the same uid at checkout creation;
// a session whose client_reference_id names a different owner than the
// metadata contradicts itself about whose balance to credit.
assert.equal(
  planCreditGrant(sessionEvent({ client_reference_id: 'uidOTHER999' })).action,
  'uncreditable',
  'client_reference_id disagreeing with metadata owner must not grant',
);
assert.equal(
  planCreditGrant(sessionEvent({ client_reference_id: 42 })).action,
  'uncreditable',
  'non-string client_reference_id must not grant',
);
assert.equal(planCreditGrant(sessionEvent({ client_reference_id: 'uidABC123' })).action, 'grant', 'matching client_reference_id grants');
assert.equal(planCreditGrant(sessionEvent({ client_reference_id: null })).action, 'grant', 'absent client_reference_id (pre-stamp sessions) still grants');
// Stripe metadata is a string-to-string map, so a non-string tenantId /
// userId / priceKey contradicts the session. It must not be String()-
// coerced into a grant: ['uidABC123'] coerces to that uid, a numeric
// tenantId coerces to a uid-shaped string (losing precision past 2^53),
// and ['price_pack_10'] coerces to a real catalog key — each would
// otherwise mint credits to an owner/package the session never named
// as a string. Absent/null owner stamps stay tolerated.
for (const metadata of [
  { tenantId: ['uidABC123'], userId: ['uidABC123'], priceKey: 'price_pack_10' },
  { tenantId: 12345678, priceKey: 'price_pack_10' },
  { userId: true, priceKey: 'price_pack_10' },
  { tenantId: 'uidABC123', userId: 'uidABC123', priceKey: ['price_pack_10'] },
]) {
  assert.equal(
    planCreditGrant(sessionEvent({ metadata })).action,
    'uncreditable',
    `non-string metadata ${JSON.stringify(metadata)} must not grant`,
  );
}
assert.equal(
  planCreditGrant(sessionEvent({ metadata: { tenantId: null, userId: 'uidABC123', priceKey: 'price_pack_10' } })).action,
  'grant',
  'null tenantId with a string userId still grants',
);
// Connected-account events carry a top-level `account` id; this server
// creates sessions on its own account only (no Connect), so such an event
// describes a payment to some other Stripe account. Its metadata could
// name any uid/priceKey, so granting on it would mint credits for money
// this platform never received (e.g. if the endpoint were created with
// "Events from: Connected accounts" instead of "Your account").
assert.equal(
  planCreditGrant(sessionEvent({}, { account: 'acct_connected123' })).action,
  'uncreditable',
  'connected-account event must not grant',
);
assert.equal(
  planCreditGrant(sessionEvent({}, { account: 42 })).action,
  'uncreditable',
  'malformed event account must not grant',
);
assert.equal(planCreditGrant(sessionEvent({}, { account: null })).action, 'grant', 'own-account event (no account field) still grants');
// Currency is a three-letter ISO code in lowercase (nullable in Stripe's
// types). A present-but-malformed value contradicts the amount_total it
// denominates: granting would store that garbage verbatim in the grant
// record, corrupting the amount+currency pair refund reconciliation keys
// off. Absent/null stays tolerated, and a well-formed code is recorded
// normalized to lowercase.
for (const currency of ['', 'in', 'rupees', 'in1', 42, {}]) {
  assert.equal(
    planCreditGrant(sessionEvent({ currency })).action,
    'uncreditable',
    `paid with currency=${JSON.stringify(currency)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({ currency: null })).action, 'grant', 'null currency (nullable in Stripe types) still grants');
assert.equal(planCreditGrant(sessionEvent({ currency: undefined })).action, 'grant', 'absent currency still grants');
const upperCurrency = planCreditGrant(sessionEvent({ currency: ' INR ' }));
assert.equal(upperCurrency.action, 'grant', 'well-formed currency with case/space noise still grants');
if (upperCurrency.action === 'grant') {
  assert.equal(upperCurrency.grant.currency, 'inr', 'grant record currency is normalized to lowercase ISO');
}
// Session livemode is a boolean on the Checkout Session itself (true =
// live, false = test). The handler's mode guard checks only the event's
// livemode, so a test-mode session inside a live event would grant real
// credits for a simulated payment, and the grant record would store the
// event's mode. A present-but-non-boolean session livemode, or one
// disagreeing with the event's, contradicts the session about whether
// real money moved. Absent/null stays tolerated (older API versions);
// matching modes grant.
for (const livemode of ['true', 'false', 1, 0, {}]) {
  assert.equal(
    planCreditGrant(sessionEvent({ livemode })).action,
    'uncreditable',
    `paid with session livemode=${JSON.stringify(livemode)} must not grant`,
  );
}
assert.equal(
  planCreditGrant(sessionEvent({ livemode: false }, { livemode: true })).action,
  'uncreditable',
  'test-mode session inside a live event must not grant real credits',
);
assert.equal(
  planCreditGrant(sessionEvent({ livemode: true }, { livemode: false })).action,
  'uncreditable',
  'live session inside a test event must not grant',
);
assert.equal(planCreditGrant(sessionEvent({ livemode: false })).action, 'grant', 'matching test modes still grant');
assert.equal(planCreditGrant(sessionEvent({ livemode: true }, { livemode: true })).action, 'grant', 'matching live modes still grant');
assert.equal(planCreditGrant(sessionEvent({ livemode: null })).action, 'grant', 'null session livemode still grants');
assert.equal(planCreditGrant(sessionEvent({ livemode: undefined })).action, 'grant', 'absent session livemode still grants');
// The top-level Event livemode is likewise a boolean, and it is what the
// grant record stores and what the session livemode is checked against.
// A present-but-non-boolean event livemode ('true', 1, ['true']) is
// malformed, not a mode: with an unrecognized key prefix the handler's
// mode guard is off, so it would otherwise grant while recording
// livemode:false and skipping the session/event disagreement check.
// Absent/null stays tolerated, like the other discriminators.
for (const livemode of ['true', 'false', 1, 0, ['true'], {}]) {
  assert.equal(
    planCreditGrant(sessionEvent({ livemode: true }, { livemode })).action,
    'uncreditable',
    `paid with event livemode=${JSON.stringify(livemode)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({}, { livemode: null })).action, 'grant', 'null event livemode still grants');
assert.equal(planCreditGrant(sessionEvent({}, { livemode: undefined })).action, 'grant', 'absent event livemode still grants');
// The Event `id` is a string unique identifier (evt_...) and is stored
// verbatim in the grant record as the delivery's reconciliation key. A
// present value that is not a well-formed evt_ string must not be
// String()-coerced into one: ['evt_test_1'] coerces to that id and {}
// to '[object Object]', so granting would record a fabricated event id
// no Stripe delivery ever carried. Absent/null stays tolerated (older
// fixtures), recording an empty eventId as before.
for (const id of [['evt_test_1'], 42, true, '', 'cs_test_abc123', 'evt_../../etc', {}, { toString: () => 'evt_test_1' }] as any[]) {
  assert.equal(
    planCreditGrant(sessionEvent({}, { id })).action,
    'uncreditable',
    `paid with event id=${JSON.stringify(id)} must not grant`,
  );
}
const eventIdGrant = planCreditGrant(sessionEvent({}, { id: 'evt_1NG8Du2eZvKYlo2CUI79vXWy' }));
assert.equal(eventIdGrant.action, 'grant', 'well-formed event id still grants');
if (eventIdGrant.action === 'grant') {
  assert.equal(eventIdGrant.grant.eventId, 'evt_1NG8Du2eZvKYlo2CUI79vXWy', 'grant record stores the event id verbatim');
}
assert.equal(planCreditGrant(sessionEvent({}, { id: null })).action, 'grant', 'null event id still grants');
assert.equal(planCreditGrant(sessionEvent({}, { id: undefined })).action, 'grant', 'absent event id still grants');
// 'no_payment_required' in payment mode means nothing was to collect —
// a fully discounted / zero-total session (setup and subscription modes,
// the other explanations for the status, are ignored above). A present
// amount_total that is not exactly 0 contradicts that: granting would
// mint credits for a priced session no payment was required for.
// Absent/null amount_total (nullable in Stripe's types) stays tolerated.
for (const amount_total of [49900, 1, -100, 499.5, '0']) {
  assert.equal(
    planCreditGrant(sessionEvent({ payment_status: 'no_payment_required', amount_total })).action,
    'uncreditable',
    `no_payment_required with amount_total=${JSON.stringify(amount_total)} must not grant`,
  );
}
assert.equal(planCreditGrant(sessionEvent({ payment_status: 'no_payment_required', amount_total: null })).action, 'grant', 'null amount_total still grants');
assert.equal(planCreditGrant(sessionEvent({ payment_status: 'no_payment_required', amount_total: undefined })).action, 'grant', 'absent amount_total still grants');
// Back-compatible shapes still grant: status absent/null (older API
// versions), fully discounted session, and only one of tenantId/userId set.
assert.equal(planCreditGrant(sessionEvent({ status: undefined })).action, 'grant');
assert.equal(planCreditGrant(sessionEvent({ status: null })).action, 'grant');
assert.equal(planCreditGrant(sessionEvent({ payment_status: 'no_payment_required', amount_total: 0 })).action, 'grant');
const userOnly = planCreditGrant(sessionEvent({ metadata: { userId: 'uidABC123', priceKey: 'price_pack_10' } }));
assert.equal(userOnly.action === 'grant' && userOnly.grant.uid, 'uidABC123');
// Inherited Object.prototype keys are not packages: a bare catalog[key]
// would resolve them truthy with undefined credits/env/packageName.
for (const inheritedKey of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
  assert.equal(lookupPricePackage(PRICE_CATALOG, inheritedKey), undefined, `${inheritedKey} must not resolve as a package`);
  assert.equal(
    planCreditGrant(sessionEvent({ metadata: { tenantId: 'uidABC123', priceKey: inheritedKey } })).action,
    'uncreditable',
    `${inheritedKey} priceKey must be uncreditable, not a grant with undefined credits`,
  );
  assert.deepEqual(
    checkoutSessionStatusView({ payment_status: 'paid', metadata: { priceKey: inheritedKey } }),
    { paid: true, credits: 0, packageName: null },
    `${inheritedKey} priceKey must promise no credits in the status view`,
  );
}
assert.equal(lookupPricePackage(PRICE_CATALOG, 'price_pro')?.credits, PRICE_CATALOG.price_pro.credits);

// --- handler: real Stripe signature verification ---------------------------
const stripe = new Stripe('sk_test_dummy');
const secret = 'whsec_test_secret';
const silent = { log: () => {}, error: () => {} };

function mockRes() {
  const res: any = { statusCode: 200, body: null, headers: {} };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}
function signedReq(event: any, signingSecret = secret) {
  const payload = JSON.stringify(event);
  const signature = (stripe.webhooks as any).generateTestHeaderString({ payload, secret: signingSecret });
  return { headers: { 'stripe-signature': signature }, body: Buffer.from(payload) };
}

const granted: any[] = [];
const handler = createStripeWebhookHandler({
  stripe,
  webhookSecret: secret,
  grantCredits: async (grant) => { granted.push(grant); return 'granted'; },
  logger: silent,
});

let res = mockRes();
await handler(signedReq(sessionEvent()), res);
assert.equal(res.statusCode, 200);
assert.equal(res.body.outcome, 'granted');
assert.equal(granted.length, 1);
assert.equal(granted[0].credits, 100);

// Forged signature (wrong secret) and missing signature fail closed.
res = mockRes();
await handler(signedReq(sessionEvent(), 'whsec_attacker'), res);
assert.equal(res.statusCode, 400);
res = mockRes();
await handler({ headers: {}, body: Buffer.from(JSON.stringify(sessionEvent())) }, res);
assert.equal(res.statusCode, 400);
// Parsed-JSON body (not raw bytes) is rejected, not re-serialized.
res = mockRes();
await handler({ headers: { 'stripe-signature': 't=1,v1=abc' }, body: sessionEvent() }, res);
assert.equal(res.statusCode, 400);
assert.equal(granted.length, 1, 'no grant from forged/malformed deliveries');

// Unpaid completion is acked without granting; uncreditable is acked too.
res = mockRes();
await handler(signedReq(sessionEvent({ payment_status: 'unpaid' })), res);
assert.equal(res.statusCode, 200);
assert.equal(res.body.outcome, 'ignored');
res = mockRes();
await handler(signedReq(sessionEvent({ metadata: { tenantId: 'guest:abc', priceKey: 'price_pack_10' } })), res);
assert.equal(res.statusCode, 200);
assert.equal(res.body.outcome, 'uncreditable');
assert.equal(granted.length, 1);

// Transient grant failure -> 500 so Stripe retries.
const failing = createStripeWebhookHandler({
  stripe, webhookSecret: secret, logger: silent,
  grantCredits: async () => { throw new Error('firestore down'); },
});
res = mockRes();
await failing(signedReq(sessionEvent()), res);
assert.equal(res.statusCode, 500);

// Unconfigured (no secret / no granter) -> 503, never a silent ack.
for (const deps of [
  { stripe, webhookSecret: '', grantCredits: async () => 'granted' as const },
  { stripe, webhookSecret: secret, grantCredits: null },
  { stripe: null, webhookSecret: secret, grantCredits: async () => 'granted' as const },
]) {
  res = mockRes();
  await createStripeWebhookHandler({ ...deps, logger: silent })(signedReq(sessionEvent()), res);
  assert.equal(res.statusCode, 503);
}

// --- Livemode guard ---------------------------------------------------------
// Key prefix decides the expected mode; the key value itself is never used.
assert.equal(expectedLivemodeFromStripeKey('sk_live_x'), true);
assert.equal(expectedLivemodeFromStripeKey('rk_live_x'), true);
assert.equal(expectedLivemodeFromStripeKey('sk_test_x'), false);
assert.equal(expectedLivemodeFromStripeKey('rk_test_x'), false);
assert.equal(expectedLivemodeFromStripeKey(''), null);
assert.equal(expectedLivemodeFromStripeKey(undefined), null);
assert.equal(expectedLivemodeFromStripeKey('whsec_x'), null);
// Test-mode event on a live server: acked, never granted (a test webhook
// secret pasted into production must not mint real credits).
const liveServer = createStripeWebhookHandler({
  stripe, webhookSecret: secret, logger: silent, expectedLivemode: true,
  grantCredits: async (grant) => { granted.push(grant); return 'granted'; },
});
res = mockRes();
await liveServer(signedReq(sessionEvent()), res); // livemode: false
assert.equal(res.statusCode, 200);
assert.equal(res.body.outcome, 'ignored');
assert.equal(granted.length, 1, 'test-mode event must not grant on a live server');
res = mockRes();
await liveServer(signedReq(sessionEvent({}, { livemode: true })), res);
assert.equal(res.body.outcome, 'granted');
assert.equal(granted.length, 2);
// Live event on a test-keyed server: 503 so Stripe retries after the
// configuration is fixed, instead of acking a real payment away.
const testServer = createStripeWebhookHandler({
  stripe, webhookSecret: secret, logger: silent, expectedLivemode: false,
  grantCredits: async (grant) => { granted.push(grant); return 'granted'; },
});
res = mockRes();
await testServer(signedReq(sessionEvent({}, { livemode: true })), res);
assert.equal(res.statusCode, 503);
assert.equal(granted.length, 2, 'live event must not grant on a test-keyed server');
// A present non-boolean event livemode names no mode and can never become
// creditable on retry, so the handler mode guard must not pre-empt the
// plan's uncreditable ack: on a test-keyed server it previously 503'd
// (Stripe retrying a permanently malformed delivery), and on a live
// server it acked as a misleading 'test-mode event' ignore.
for (const livemode of ['true', 'false', 1, 0, ['true'], {}]) {
  for (const server of [liveServer, testServer]) {
    res = mockRes();
    await server(signedReq(sessionEvent({}, { livemode })), res);
    assert.equal(res.statusCode, 200, `non-boolean event livemode=${JSON.stringify(livemode)} must ack, not retry`);
    assert.equal(res.body.outcome, 'uncreditable');
  }
}
assert.equal(granted.length, 2, 'non-boolean event livemode must never grant');
// Absent/null livemode is not malformed-present: the mode guard still
// treats it as a mismatch (fail-closed), so it cannot slip into granting
// with a fabricated livemode:false on either server.
for (const livemode of [undefined, null]) {
  res = mockRes();
  await testServer(signedReq(sessionEvent({}, { livemode })), res);
  assert.equal(res.statusCode, 503, 'absent/null livemode on a test-keyed server still 503s for retry');
  res = mockRes();
  await liveServer(signedReq(sessionEvent({}, { livemode })), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.outcome, 'ignored', 'absent/null livemode on a live server is still ignored');
}
assert.equal(granted.length, 2, 'absent/null event livemode must not grant through the handler');

// --- Firestore granter: exactly-once atomic commit -------------------------
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const config = resolveFirestoreGrantConfig({
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'svc@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    project_id: 'proj-test',
  }),
  FIREBASE_FIRESTORE_DATABASE_ID: 'db-test',
});
assert.ok(config);
assert.equal(config.projectId, 'proj-test');
assert.equal(resolveFirestoreGrantConfig({}), null);
assert.equal(resolveFirestoreGrantConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: '{broken' }), null);

const calls: any[] = [];
let commitError: any = null;
const fakeFetch = async (url: string, init: any) => {
  calls.push({ url, init });
  const json = (status: number, data: any) => ({ status, ok: status < 300, json: async () => data });
  if (url.includes('oauth2.googleapis.com')) {
    // Verify the service-account JWT really is RS256-signed by our key.
    const assertion = new URLSearchParams(init.body).get('assertion')!;
    const [header, claims, signature] = assertion.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${claims}`);
    assert.ok(verifier.verify(publicKey, Buffer.from(signature, 'base64url')), 'JWT signature must verify');
    const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString());
    assert.equal(parsed.scope, 'https://www.googleapis.com/auth/datastore');
    return json(200, { access_token: 'token-1', expires_in: 3600 });
  }
  if (url.includes('/users?documentId=')) {
    const fields = JSON.parse(init.body).fields;
    assert.equal(fields.credits.integerValue, String(STARTER_CREDITS), 'starter doc created with free balance');
    return json(409, { error: { status: 'ALREADY_EXISTS' } });
  }
  if (url.endsWith(':commit')) {
    if (commitError) return commitError;
    const writes = JSON.parse(init.body).writes;
    assert.equal(writes.length, 2, 'increment + grant record in one atomic commit');
    const [balanceWrite, grantWrite] = writes;
    assert.match(balanceWrite.update.name, /documents\/users\/uidABC123$/);
    assert.deepEqual(balanceWrite.updateMask.fieldPaths, ['lastCreditGrantAt'], 'mask must not replace other user fields');
    assert.equal(balanceWrite.updateTransforms[0].fieldPath, 'credits');
    assert.equal(balanceWrite.updateTransforms[0].increment.integerValue, '100');
    assert.match(grantWrite.update.name, /documents\/stripe_credit_grants\/cs_test_abc123$/);
    assert.deepEqual(grantWrite.currentDocument, { exists: false }, 'exactly-once precondition');
    assert.equal(grantWrite.update.fields.uid.stringValue, 'uidABC123');
    assert.equal(grantWrite.update.fields.paymentIntentId.stringValue, 'pi_test_123', 'grant record stores payment intent for refund reconciliation');
    assert.equal(grantWrite.update.fields.customerId.stringValue, 'cus_test_123');
    return json(200, { writeResults: [{}, {}] });
  }
  throw new Error(`unexpected fetch ${url}`);
};

const granter = createFirestoreCreditGranter(config, { fetchFn: fakeFetch });
assert.equal(grantPlan.action, 'grant');
if (grantPlan.action === 'grant') {
  assert.equal(await granter(grantPlan.grant), 'granted');
  // Duplicate delivery: precondition failure is a duplicate, not an error,
  // and the atomic commit means the increment did not run again.
  commitError = { status: 400, ok: false, json: async () => ({ error: { status: 'FAILED_PRECONDITION' } }) };
  assert.equal(await granter(grantPlan.grant), 'duplicate');
  // Transient Firestore failure throws so the handler returns 500.
  commitError = { status: 503, ok: false, json: async () => ({ error: { status: 'UNAVAILABLE' } }) };
  await assert.rejects(() => granter(grantPlan.grant), /commit failed/);
  commitError = null;
}
// Token is cached across grants (one OAuth exchange for three grants).
assert.equal(calls.filter((c) => c.url.includes('oauth2.googleapis.com')).length, 1);
// Every outbound call carries an abort signal (the per-grant deadline).
assert.ok(calls.every((c) => c.init.signal instanceof AbortSignal), 'all Google calls must be deadline-bounded');

// --- grant deadline: a hung Google call must not hang the webhook ----------
// Node fetch has no total timeout, so without the deadline a stalled token
// exchange / Firestore call would hold the handler past Stripe's delivery
// timeout. Expiry throws -> handler 500 -> Stripe retries; a commit that
// landed before its response was lost acks as duplicate on that retry.
assert.equal(grantPlan.action, 'grant');
if (grantPlan.action === 'grant') {
  const hangUntilAbort = (_url: string, init: any) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  });
  // AbortSignal.timeout's timer is unref'd; in production the listening
  // socket keeps the event loop alive until it fires. Mirror that here.
  const keepAlive = setInterval(() => {}, 1000);
  const startedAt = Date.now();
  const hangingGranter = createFirestoreCreditGranter(config, { fetchFn: hangUntilAbort, grantTimeoutMs: 30 });
  await assert.rejects(() => hangingGranter(grantPlan.grant), /timed out/, 'hung token exchange must hit the grant deadline');
  assert.ok(Date.now() - startedAt < 2000, 'deadline must fire promptly, not at fetch defaults');

  // Deadline also covers reading the response body, not just headers:
  // token headers arrive but the JSON body stalls.
  const stalledBodyGranter = createFirestoreCreditGranter(config, {
    grantTimeoutMs: 30,
    fetchFn: async (_url: string, init: any) => ({
      status: 200, ok: true,
      json: () => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      }),
    }),
  });
  await assert.rejects(() => stalledBodyGranter(grantPlan.grant), /timed out reading/, 'stalled body must hit the grant deadline');

  // A merely non-JSON body still reads as null (prior behaviour): a commit
  // with an unparseable body but ok status is a grant, not a timeout.
  const nonJsonGranter = createFirestoreCreditGranter(config, {
    fetchFn: async (url: string) => {
      if (url.includes('oauth2.googleapis.com')) return { status: 200, ok: true, json: async () => ({ access_token: 'token-2', expires_in: 3600 }) };
      if (url.includes('/users?documentId=')) return { status: 409, ok: false, json: async () => ({ error: { status: 'ALREADY_EXISTS' } }) };
      return { status: 200, ok: true, json: async () => { throw new SyntaxError('not json'); } };
    },
  });
  assert.equal(await nonJsonGranter(grantPlan.grant), 'granted');
  clearInterval(keepAlive);
}

// --- checkoutSessionStatusView (return-page display) ------------------------
// Same truth rules as granting: catalog wins over metadata, and
// no_payment_required is paid (the webhook grants it), unpaid shows nothing.
assert.deepEqual(
  checkoutSessionStatusView({ mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 49900, metadata: { tenantId: 'uidABC123', userId: 'uidABC123', priceKey: 'price_pack_10', credits: '100000', packageName: 'Forged Pack' } }),
  { paid: true, credits: PRICE_CATALOG.price_pack_10.credits, packageName: PRICE_CATALOG.price_pack_10.packageName },
  'tampered metadata must not inflate the displayed credits/package',
);
assert.deepEqual(
  checkoutSessionStatusView({ mode: 'payment', status: 'complete', payment_status: 'no_payment_required', amount_total: 0, metadata: { tenantId: 'uidABC123', userId: 'uidABC123', priceKey: 'price_solo_1' } }),
  { paid: true, credits: PRICE_CATALOG.price_solo_1.credits, packageName: PRICE_CATALOG.price_solo_1.packageName },
  'fully discounted session is paid, matching the webhook grant',
);
// Status-view parity with the webhook consistency checks: a session the
// webhook would not grant on (open/expired, non-payment mode, 'paid' with
// no positive amount_total, tenantId/userId disagreement) must not promise
// credits/package on the return page either. It still reports paid (money
// may have arrived), mirroring the unknown-priceKey view below.
for (const inconsistent of [
  { status: 'open' },
  { status: 'expired' },
  { status: ['open'] },
  { status: ['complete'] },
  { status: true },
  { status: '' },
  { mode: 'subscription' },
  { mode: 'setup' },
  { mode: '' },
  { mode: '   ' },
  { mode: 0 },
  { mode: false },
  { amount_total: 0 },
  { amount_total: -100 },
  { amount_total: 499.5 },
  { amount_total: null },
  { amount_total: 1e21 },
  { metadata: { tenantId: 'uidABC123', userId: 'uidOTHER999', priceKey: 'price_pack_10' } },
  { client_reference_id: 'uidOTHER999' },
  { currency: 'rupees' },
  { livemode: 'true' },
  { object: 'payment_intent' },
  { object: ['checkout.session'] },
  { payment_status: 'no_payment_required', amount_total: 49900 },
  { metadata: { tenantId: ['uidABC123'], userId: ['uidABC123'], priceKey: 'price_pack_10' } },
  { metadata: { tenantId: 'uidABC123', userId: 'uidABC123', priceKey: ['price_pack_10'] } },
  // Owner binding parity: the webhook acks a paid session with no
  // signed-in owner (guest/absent/empty stamps, or only a
  // client_reference_id with no metadata owner) as uncreditable, so
  // the return page must not promise it credits either.
  { metadata: { priceKey: 'price_pack_10' } },
  { metadata: { tenantId: 'guest:abc123', userId: 'guest:abc123', priceKey: 'price_pack_10' } },
  { metadata: { tenantId: '', userId: '   ', priceKey: 'price_pack_10' } },
  { metadata: { priceKey: 'price_pack_10' }, client_reference_id: 'uidABC123' },
]) {
  assert.deepEqual(
    checkoutSessionStatusView({
      mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 49900,
      metadata: { tenantId: 'uidABC123', userId: 'uidABC123', priceKey: 'price_pack_10' },
      ...inconsistent,
    }),
    { paid: true, credits: 0, packageName: null },
    `inconsistent session ${JSON.stringify(inconsistent)} must promise no credits`,
  );
}
// Back-compatible shapes still display: status/mode absent (older API
// versions), single-owner metadata.
assert.deepEqual(
  checkoutSessionStatusView({ payment_status: 'paid', amount_total: 49900, metadata: { userId: 'uidABC123', priceKey: 'price_pack_10' } }),
  { paid: true, credits: PRICE_CATALOG.price_pack_10.credits, packageName: PRICE_CATALOG.price_pack_10.packageName },
  'absent status/mode with a positive amount still displays catalog credits',
);
assert.deepEqual(
  checkoutSessionStatusView({ payment_status: 'unpaid', metadata: { priceKey: 'price_pro', credits: '500' } }),
  { paid: false, credits: 0, packageName: null },
  'unpaid session displays no credits/package',
);
assert.deepEqual(
  checkoutSessionStatusView({ payment_status: 'paid', metadata: { priceKey: 'price_unknown', credits: '500', packageName: 'X' } }),
  { paid: true, credits: 0, packageName: null },
  'unknown pack: paid but no promised credits (webhook treats it uncreditable)',
);
// Non-string payment_status never displays as paid either (parity above).
for (const payment_status of [['paid'], ['no_payment_required'], true]) {
  assert.deepEqual(
    checkoutSessionStatusView({ payment_status, amount_total: 49900, metadata: { priceKey: 'price_pack_10' } }),
    { paid: false, credits: 0, packageName: null },
    `non-string payment_status ${JSON.stringify(payment_status)} must not display as paid`,
  );
}
assert.deepEqual(checkoutSessionStatusView(null), { paid: false, credits: 0, packageName: null });
assert.deepEqual(checkoutSessionStatusView({}), { paid: false, credits: 0, packageName: null });

// --- server wiring structure ------------------------------------------------
const server = read('server.ts');
const webhookRoute = server.indexOf("app.post('/api/stripe/webhook', express.raw(");
assert.ok(webhookRoute > 0, 'webhook route must use express.raw');
assert.ok(webhookRoute < server.indexOf('const apiJson = express.json'), 'webhook must register before the JSON parser');
assert.match(server, /createStripeWebhookHandler\(\{/, 'webhook handler must be wired');
assert.match(server, /expectedLivemode: expectedLivemodeFromStripeKey\(process\.env\.STRIPE_SECRET_KEY\)/, 'webhook mode guard must be wired from the Stripe key');
assert.match(server, /workspaceIdentity\?\.kind !== 'firebase'/, 'guest checkout must be rejected (no balance to credit)');
assert.doesNotMatch(server, /const PRICE_CATALOG/, 'catalog lives in the billing module only');
assert.equal((server.match(/res\.json\(checkoutSessionStatusView\(session\)\)/g) || []).length, 2, 'both checkout status routes use the catalog-backed view');
assert.doesNotMatch(server, /metadata\?\.credits/, 'status routes must not trust metadata credits');
assert.match(server, /lookupPricePackage\(PRICE_CATALOG, requestedKey\)/, 'checkout creation must use the own-property catalog lookup');
assert.doesNotMatch(server, /PRICE_CATALOG\[requestedKey\]/, 'checkout creation must not bare-index the catalog (inherited keys)');
// Checkout creation stamps the owner on the session (client_reference_id)
// and on the PaymentIntent (payment_intent_data.metadata, copied to the
// charge), so refund/charge events — which carry no session metadata —
// still identify whose credits a payment bought.
assert.match(server, /client_reference_id: tenantId\(req\)/, 'checkout creation must stamp client_reference_id with the uid');
assert.match(server, /payment_intent_data: \{ metadata: \{ tenantId: tenantId\(req\), userId: tenantId\(req\), priceKey: requestedKey/, 'checkout creation must stamp PaymentIntent metadata');
const rules = read('firestore.rules');
assert.match(rules, /match \/stripe_credit_grants\/\{sessionId\} \{\s*allow read, write: if false;/, 'grant records are server-only');

console.log('Stripe webhook credit-granting regression passed.');
