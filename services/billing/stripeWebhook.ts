// Stripe webhook credit granting.
//
// Round 1 closed the client-side credit exploit (the success_url redirect
// grants nothing and Firestore rules forbid client credit increases), but
// that left paid checkouts with no server-side fulfillment at all: money
// could be taken and credits never arrive. This module is the missing
// fulfillment path. It is the ONLY code path that increases a credit
// balance, and it only runs on a signature-verified Stripe event.
//
// Safety properties:
// - Signature verified with stripe.webhooks.constructEvent over the exact
//   raw request bytes (the route must use express.raw, mounted before the
//   JSON body parser). Missing secret/signature fails closed.
// - Credits come from the server-side PRICE_CATALOG keyed by the priceKey
//   metadata this server set at checkout creation — never from a credits
//   amount supplied by the client or trusted from metadata alone.
// - Fulfillment only for the string event types
//   checkout.session.completed /
//   checkout.session.async_payment_succeeded (a non-string type such as
//   ['checkout.session.completed'] is never String()-coerced into the
//   fulfillment signal) with payment_status paid (or
//   no_payment_required for a fully discounted session), read as a
//   string enum only — a non-string payment_status (e.g. ['paid']) is
//   never String()-coerced into the fulfillment signal. A completed but
//   unpaid session (delayed payment method) grants nothing; the async
//   success event grants later.
// - Exactly once per checkout session: the balance increment and a
//   stripe_credit_grants/{sessionId} record are written in one atomic
//   Firestore commit, and the grant record carries an exists:false
//   precondition, so duplicate deliveries / Stripe retries / the
//   completed+async pair can never double-grant. A precondition failure
//   is reported as a duplicate and acked.
// - Transient failures (Firestore/network/auth 5xx) return 500 so Stripe
//   retries; permanent problems (guest workspace, unknown package) are
//   logged loudly and acked with 200 because retrying cannot fix them.
// - Mode guard: the event's livemode must match the mode of the Stripe
//   secret key this server runs with (sk_live_/rk_live_ vs sk_test_/
//   rk_test_). Stripe keeps test and live keys, prices and webhook
//   secrets separate, but a test-mode webhook secret pasted into
//   production would otherwise verify simulated payments and grant real
//   credits. Test events on a live server are acked and ignored; a live
//   event on a test-keyed server returns 503 so Stripe keeps retrying
//   until the configuration is fixed instead of dropping a real payment.
// - Unconfigured (no webhook secret or no Firestore service account)
//   returns 503 so Stripe keeps retrying and the misconfiguration is
//   visible in the Stripe dashboard instead of silently dropping payments.
// - Session consistency: a fulfillment event whose session contradicts
//   itself never grants — a top-level event `object` discriminator
//   present but not the string 'event' (the delivery then does not
//   describe a v1 snapshot Event; a v2 thin event carries no session
//   snapshot to grant on), an event `livemode` present but not a boolean
//   (it names no mode, yet is what the grant record would store), an
//   event `id` present but not a well-formed evt_ string (the grant
//   record stores it as the delivery's reconciliation key, and
//   String()-coercing ['evt_...']/{} would fabricate one), a
//   session `object` discriminator present but not the
//   string 'checkout.session' (data.object then describes some other
//   Stripe object kind, however paid-looking its fields are), mode
//   present but not a non-empty string (mode is a non-nullable enum, so
//   ''/0/false is malformed, not absent, and must not slip past the
//   truthiness mode check as if no mode was reported), status
//   present but not the string 'complete'
//   (a non-string/empty status is not read as absent), 'paid' with a
//   non-positive/non-integer amount_total (a free session reports
//   'no_payment_required'), 'no_payment_required' with a present non-zero
//   amount_total (in payment mode that status means a zero total, so a
//   priced session reporting it was never paid for), a
//   present-but-malformed currency (Stripe's is
//   a three-letter ISO code in lowercase, nullable when absent; granting
//   would store the garbage verbatim beside amount_total in the grant
//   record, corrupting the amount+currency pair reconciliation keys
//   off), a session livemode that is present but not a boolean or that
//   disagrees with the event's livemode (the mode guard above trusts the
//   event alone, so a test-mode session inside a live event would
//   otherwise grant real credits for a simulated payment), or
//   tenantId/userId metadata disagreeing about
//   whose balance to credit, or present but not strings (Stripe metadata
//   is a string-to-string map; String()-coercing an array/number stamp
//   would mint credits to an owner the session never named as a string,
//   and a non-string priceKey likewise never names a catalog package).
//   Retrying cannot fix these, so they ack as
//   uncreditable for manual reconciliation instead of granting on a
//   snapshot that does not describe a completed purchase by one user.
//   The return-page status view applies the same checks (plus mode), so
//   it never promises credits the webhook would refuse.
// - Own-account only: checkout sessions are created on this server's
//   Stripe account (no Connect), and events for a connected account's
//   objects carry a top-level `account` id. Such an event describes a
//   payment to some other account — its metadata could name any
//   uid/priceKey — so it never grants; acking it as uncreditable logs
//   the misconfiguration (e.g. an endpoint created with "Events from:
//   Connected accounts" instead of "Your account") for reconciliation.
// - Owner stamps: checkout creation sets client_reference_id and
//   payment_intent_data.metadata to the same uid/priceKey as the session
//   metadata. Session metadata does not propagate to the PaymentIntent or
//   charge, so without the PaymentIntent stamp a refund/charge event
//   would carry nothing identifying whose credits it bought; a
//   client_reference_id disagreeing with the metadata owner is treated
//   as an inconsistent session (above) and never grants.
// - Reconciliation keys: the grant record also stores the session's
//   PaymentIntent and Customer ids (when present and well-formed).
//   Refund/chargeback events identify a charge by payment_intent, not by
//   checkout session, so without these a future clawback could not find
//   the grant it must reverse. Recording them now, before payments go
//   live, means no grant will lack them; clawback itself stays an owner
//   decision and is NOT implemented here.
// - Bounded granting: every outbound call (OAuth token, starter create,
//   atomic commit, auth retry) shares one per-grant deadline. Node fetch
//   has no total timeout (undici waits ~300s for headers), so a hung
//   Google call would otherwise hang the webhook past Stripe's delivery
//   timeout and pile up concurrent retries. A deadline expiry throws, the
//   handler 500s, and Stripe retries; if the commit had in fact landed
//   before the response was lost, the retry hits the exists:false
//   precondition and acks as duplicate instead of double-granting.
//
// The balance lives in Firestore users/{uid}.credits (the client listens
// to that document), so granting writes there via the Firestore REST API
// with a service-account OAuth token. No firebase-admin dependency: the
// JWT is signed with node:crypto. Service-account writes bypass Firestore
// rules, which keep forbidding client-side increases.
import { createSign } from 'node:crypto';

export interface PricePackage {
  env: string;
  credits: number;
  packageName: string;
}

// Single source of truth for purchasable packs: checkout creation reads
// the Stripe price id from `env`, the webhook grants `credits`.
export const PRICE_CATALOG: Record<string, PricePackage> = {
  price_solo_1: { env: 'STRIPE_PRICE_AUDIO_SOLO', credits: 10, packageName: 'Audio Interview Solo' },
  price_pack_10: { env: 'STRIPE_PRICE_AUDIO_PACK_10', credits: 100, packageName: 'Audio Interview Pack' },
  price_essentials: { env: 'STRIPE_PRICE_RECRUITER_ESSENTIALS', credits: 150, packageName: 'Recruiter Essentials' },
  price_pro: { env: 'STRIPE_PRICE_TALENT_ACQUISITION_PRO', credits: 500, packageName: 'Talent Acquisition Pro' },
};

/**
 * Own-property catalog lookup. PRICE_CATALOG is a plain object, so a bare
 * `catalog[key]` also resolves inherited Object.prototype members:
 * priceKey "constructor" / "__proto__" / "toString" would pass a truthiness
 * check with credits/env/packageName all undefined — checkout creation
 * then 503s instead of 400, the status view promises undefined credits,
 * and planCreditGrant would build a grant Firestore rejects, turning a
 * permanently uncreditable session into a 500 Stripe retries for days.
 * Inherited keys are not packages; only own entries count.
 */
export function lookupPricePackage(
  catalog: Record<string, PricePackage>,
  priceKey: string,
): PricePackage | undefined {
  if (!Object.hasOwn(catalog, priceKey)) return undefined;
  const packageDef = catalog[priceKey];
  if (!packageDef || !Number.isInteger(packageDef.credits) || packageDef.credits <= 0
    || typeof packageDef.env !== 'string' || !packageDef.env
    || typeof packageDef.packageName !== 'string' || !packageDef.packageName) {
    return undefined;
  }
  return packageDef;
}

// Free starter balance a brand-new users document is created with (the
// client shows 10 before the document exists; Firestore rules require a
// client-created document to start at exactly this).
export const STARTER_CREDITS = 10;

export const FULFILLMENT_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);

export interface CreditGrant {
  sessionId: string;
  uid: string;
  credits: number;
  priceKey: string;
  packageName: string;
  eventId: string;
  eventType: string;
  livemode: boolean;
  amountTotal: number | null;
  currency: string | null;
  paymentIntentId: string | null;
  customerId: string | null;
}

export type GrantPlan =
  | { action: 'grant'; grant: CreditGrant }
  | { action: 'ignore'; reason: string }
  | { action: 'uncreditable'; reason: string; sessionId: string | null };

const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]+$/;
const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9_]+$/;
// Firebase uids are alphanumeric (some providers add -/_); a guest
// workspace id (guest:<hex>) can never match, by design.
const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PAYMENT_INTENT_PATTERN = /^pi_[A-Za-z0-9_]+$/;
const CUSTOMER_PATTERN = /^cus_[A-Za-z0-9_]+$/;

// Stripe expandable fields arrive as an id string, or as the expanded
// object when the endpoint expands them. Accept either, but only a
// well-formed id of the expected kind is recorded — anything else is
// null (the grant itself never depends on these reconciliation keys).
function stripeObjectId(value: any, pattern: RegExp): string | null {
  const id = typeof value === 'string' ? value : (value && typeof value.id === 'string' ? value.id : '');
  return pattern.test(id) ? id : null;
}

/**
 * Why a paid-looking session contradicts itself, or null when it is
 * consistent. Shared by planCreditGrant (granting) and
 * checkoutSessionStatusView (return-page display) so the banner can never
 * promise credits the webhook would refuse to grant:
 * - object discriminator present but not the string 'checkout.session'
 *   (absent/null tolerated);
 * - mode present but not a non-empty string (absent/null tolerated;
 *   mode is a non-nullable enum, so ''/0/false is malformed, not
 *   absent — valid non-'payment' modes are refused by the callers);
 * - status present but not the string 'complete' (absent/null tolerated:
 *   older API versions omit it; a non-string/empty status such as
 *   ['open'] is present, not absent);
 * - payment_status 'paid' without a positive safe-integer amount_total
 *   (a truly free session reports 'no_payment_required', not 'paid';
 *   beyond MAX_SAFE_INTEGER the amount cannot be recorded exactly);
 * - payment_status 'no_payment_required' with a present non-zero
 *   amount_total (in payment mode that status means a zero total;
 *   absent/null amount_total tolerated, it is nullable);
 * - currency present but not a three-letter ISO code (absent/null
 *   tolerated: the field is nullable in Stripe's types);
 * - session livemode present but not a boolean (absent/null tolerated),
 *   or — when the caller knows the event's livemode — disagreeing with
 *   it: the handler mode guard checks the event alone, so without this
 *   a test-mode session inside a live event would grant real credits;
 * - tenantId/userId metadata present but not strings (Stripe metadata
 *   is a string-to-string map), or both present but disagreeing about
 *   whose balance to credit.
 */

// A metadata stamp as a trimmed string, or '' when absent/null/not a
// string. Never String()-coerce: ['uidABC123'] and 12345678 would
// otherwise become uid-shaped owners, and ['price_pack_10'] a catalog
// key, minting credits the session never named.
function metadataString(metadata: any, key: string): string {
  const value = metadata?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

// payment_status as a string, or '' when absent/not a string. It is a
// string enum (paid/unpaid/no_payment_required) and the fulfillment
// signal itself, so never String()-coerce it: ['paid'] would otherwise
// become 'paid' and mint credits on a session that never reported
// payment. A non-string reads as not-paid in both granting and the
// status view, exactly like 'unpaid'/missing.
function paymentStatusString(session: any): string {
  const value = session?.payment_status;
  return typeof value === 'string' ? value : '';
}
function inconsistentSessionReason(session: any, paymentStatus: string, eventLivemode?: unknown): string | null {
  // The `object` discriminator names the Stripe object kind and is the
  // string 'checkout.session' on a Checkout Session. A present value
  // naming another kind (or a non-string such as ['checkout.session'])
  // means data.object does not describe a Checkout Session at all,
  // however paid-looking its other fields are. Absent/null tolerated
  // (older API shapes/fixtures); the malformed value is not echoed.
  const rawObject = session?.object;
  if (rawObject !== undefined && rawObject !== null && rawObject !== 'checkout.session') {
    return 'checkout session object discriminator is present but is not checkout.session';
  }
  // mode is a non-nullable string enum (payment/setup/subscription):
  // absent/null tolerated (older fixtures), but a present value that is
  // not a non-empty string — '', whitespace, 0, false — is malformed,
  // not absent. The callers' truthiness mode check would otherwise read
  // a falsy malformed mode as absent and grant/promise credits on a
  // session that never reported payment mode. Valid non-'payment'
  // strings are refused by the callers (ignore / no promised credits),
  // so they are not flagged here; the malformed value is not echoed.
  const rawMode = session?.mode;
  if (rawMode !== undefined && rawMode !== null
    && (typeof rawMode !== 'string' || rawMode.trim() === '')) {
    return 'checkout session mode is present but is not a non-empty string, so whether it was a one-time payment is ambiguous';
  }
  // status is a nullable string enum (open/complete/expired): absent/null
  // tolerated, but a present value must be the string 'complete'. Reading
  // a non-string/empty status as absent would grant on ['open'] — a
  // session that never reported completion as a string. The malformed
  // value itself is not echoed into the reason/log.
  const rawStatus = session?.status;
  if (rawStatus !== undefined && rawStatus !== null
    && (typeof rawStatus !== 'string' || rawStatus.trim() !== 'complete')) {
    return 'checkout session status is present but is not complete';
  }
  // Safe-integer, not just integer: past MAX_SAFE_INTEGER a JS number
  // cannot name the exact minor units charged, and String(1e21) is
  // '1e+21', which Firestore rejects as an int64 integerValue — the
  // grant commit would fail permanently, turning an uncreditable
  // session into a 500 Stripe retries for days. No real catalog total
  // approaches 2^53 minor units.
  if (paymentStatus === 'paid'
    && (!Number.isSafeInteger(session?.amount_total) || session.amount_total <= 0)) {
    return 'paid checkout session has no positive amount_total';
  }
  // Mirror image: 'no_payment_required' in payment mode means nothing
  // was to collect — a fully discounted, zero-total session (the other
  // explanations, setup mode and a subscription billing-cycle anchor,
  // are non-'payment' modes the callers already refuse). A present
  // amount_total that is not exactly 0 contradicts that, and granting
  // would mint credits for a priced session no payment was required
  // for. Absent/null tolerated: amount_total is nullable in Stripe's
  // types, as with currency below.
  if (paymentStatus === 'no_payment_required'
    && session?.amount_total !== undefined && session?.amount_total !== null
    && session.amount_total !== 0) {
    return 'no_payment_required checkout session has a non-zero amount_total, so whether payment was due is ambiguous';
  }
  // Stripe's currency is a three-letter ISO code in lowercase and is
  // nullable, so absent/null is tolerated — but a present value that is
  // not a three-letter code contradicts the amount_total it denominates.
  // Granting would store it verbatim in the grant record, corrupting the
  // amount+currency pair refund reconciliation keys off. The malformed
  // value itself is not echoed into the reason/log.
  const currency = session?.currency;
  if (currency !== undefined && currency !== null
    && (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency.trim()))) {
    return 'checkout session currency is present but is not a three-letter ISO code';
  }
  // The Checkout Session carries its own livemode boolean (true = live,
  // false = test). A present non-boolean contradicts the session, and a
  // boolean disagreeing with the event's livemode means the two halves
  // of the delivery describe different modes — granting would mint
  // credits on the event's mode for a payment made in the other (and
  // record that wrong mode in the grant record). Absent/null tolerated;
  // the status view passes no event mode, so it checks shape only.
  const sessionLivemode = session?.livemode;
  if (sessionLivemode !== undefined && sessionLivemode !== null) {
    if (typeof sessionLivemode !== 'boolean') {
      return 'checkout session livemode is present but is not a boolean';
    }
    if (typeof eventLivemode === 'boolean' && sessionLivemode !== eventLivemode) {
      return 'checkout session livemode disagrees with the event livemode, so whether real money moved is ambiguous';
    }
  }
  const metadata = session?.metadata || {};
  // Owner stamps must be strings when present (absent/null tolerated):
  // a non-string stamp contradicts the session about whose balance to
  // credit, and coercing it could name a different owner entirely.
  for (const key of ['tenantId', 'userId']) {
    const value = metadata[key];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return `checkout metadata ${key} is present but is not a string, so the credit balance owner is ambiguous`;
    }
  }
  const tenantId = metadataString(metadata, 'tenantId');
  const userId = metadataString(metadata, 'userId');
  if (tenantId && userId && tenantId !== userId) {
    return 'checkout metadata tenantId and userId disagree, so the credit balance owner is ambiguous';
  }
  // Checkout creation also stamps client_reference_id with the same uid
  // (Stripe's reconciliation field for the session). A present value that
  // is not a string, or that names a different owner than the metadata,
  // contradicts the session about whose balance to credit. Absent/null
  // (sessions created before the stamp existed) is tolerated.
  const clientReferenceId = session?.client_reference_id;
  if (clientReferenceId !== undefined && clientReferenceId !== null) {
    const reference = typeof clientReferenceId === 'string' ? clientReferenceId.trim() : '';
    const owner = tenantId || userId;
    if (!reference || (owner && reference !== owner)) {
      return 'checkout client_reference_id disagrees with the metadata credit balance owner';
    }
  }
  return null;
}

/**
 * Decide what a verified Stripe event means for credit granting. Pure:
 * no I/O, so the whole decision matrix is unit-testable.
 */
export function planCreditGrant(event: any, catalog: Record<string, PricePackage> = PRICE_CATALOG): GrantPlan {
  // Event type is a string enum and the fulfillment signal itself, so
  // read it string-only like payment_status: never String()-coerce it,
  // or ['checkout.session.completed'] would become that type and mint
  // credits on an event that never reported its type as a string. A
  // non-string reads as missing (and is not echoed into the reason).
  const type = typeof event?.type === 'string' ? event.type : '';
  if (!FULFILLMENT_EVENT_TYPES.has(type)) return { action: 'ignore', reason: `event type ${type || '(missing)'} does not fulfill credits` };

  const session = event?.data?.object || {};
  const sessionId = typeof session.id === 'string' && SESSION_ID_PATTERN.test(session.id) ? session.id : null;
  if (!sessionId) return { action: 'uncreditable', reason: 'checkout session id is missing or malformed', sessionId: null };
  // The top-level Event `object` discriminator is the string 'event' on
  // a v1 snapshot delivery — the only kind carrying a session snapshot
  // to grant on. A present value naming another kind (including
  // 'v2.core.event', a thin event with no snapshot) or a non-string such
  // as ['event'] means the delivery does not describe a v1 Event at
  // all, however paid-looking its nested fields are. Absent/null
  // tolerated (older fixtures); the malformed value is not echoed.
  const eventObject = event?.object;
  if (eventObject !== undefined && eventObject !== null && eventObject !== 'event') {
    return { action: 'uncreditable', reason: 'event object discriminator is present but is not event, so the delivery is not a snapshot event', sessionId };
  }
  // The Event `livemode` is a boolean (true = live, false = test) and is
  // what the grant record stores and the session livemode is checked
  // against below. A present non-boolean ('true', 1, ['true']) names no
  // mode: with an unrecognized key prefix the handler's mode guard is
  // off, so granting would record livemode:false for a possibly-live
  // payment and skip the session/event disagreement check entirely.
  // Absent/null tolerated (older fixtures); value not echoed.
  const eventLivemode = event?.livemode;
  if (eventLivemode !== undefined && eventLivemode !== null && typeof eventLivemode !== 'boolean') {
    return { action: 'uncreditable', reason: 'event livemode is present but is not a boolean, so whether real money moved is ambiguous', sessionId };
  }
  // The Event `id` is a string unique identifier (evt_...) and is stored
  // verbatim in the grant record as the delivery's reconciliation key.
  // A present value that is not a well-formed evt_ string must not be
  // String()-coerced into one: ['evt_...'] coerces to that id and {} to
  // '[object Object]', so granting would record a fabricated event id
  // no Stripe delivery ever carried. Absent/null tolerated (older
  // fixtures, records ''); the malformed value is not echoed.
  const rawEventId = event?.id;
  if (rawEventId !== undefined && rawEventId !== null
    && (typeof rawEventId !== 'string' || !EVENT_ID_PATTERN.test(rawEventId))) {
    return { action: 'uncreditable', reason: 'event id is present but is not a well-formed evt_ identifier, so the delivery cannot be reconciled', sessionId };
  }
  const eventId = typeof rawEventId === 'string' ? rawEventId : '';
  // Connected-account events carry the connected account's id in the
  // top-level `account` field; own-account events omit it. This server
  // never creates sessions on a connected account, so a present value
  // (well-formed or not) means the payment went to another Stripe
  // account and must not mint credits here. The account id itself is
  // not echoed into the reason/log.
  const eventAccount = event?.account;
  if (eventAccount !== undefined && eventAccount !== null && eventAccount !== '') {
    return { action: 'uncreditable', reason: 'event belongs to a connected Stripe account, not this server account, so the payment was not received here', sessionId };
  }
  if (session.mode && session.mode !== 'payment') return { action: 'ignore', reason: `checkout mode ${session.mode} is not a one-time credit purchase` };

  const paymentStatus = paymentStatusString(session);
  if (paymentStatus !== 'paid' && paymentStatus !== 'no_payment_required') {
    // Delayed payment methods complete the session before money arrives;
    // async_payment_succeeded is the granting signal for those.
    return { action: 'ignore', reason: `payment_status ${paymentStatus || '(missing)'} is not paid yet` };
  }

  // A session contradicting itself (see inconsistentSessionReason) is not
  // granted on; ack for manual reconciliation.
  const inconsistent = inconsistentSessionReason(session, paymentStatus, event?.livemode);
  if (inconsistent) return { action: 'uncreditable', reason: inconsistent, sessionId };

  const metadata = session.metadata || {};
  // String-only, like the owner stamps: a non-string priceKey (e.g. an
  // array coercing to a catalog key) names no package -> uncreditable.
  const priceKey = metadataString(metadata, 'priceKey');
  const packageDef = lookupPricePackage(catalog, priceKey);
  if (!packageDef) return { action: 'uncreditable', reason: `unknown priceKey metadata ${JSON.stringify(priceKey)}`, sessionId };

  // Checkout creation stamps tenantId and userId with the same uid;
  // disagreement was rejected above, so either present value is the owner.
  const uid = metadataString(metadata, 'tenantId') || metadataString(metadata, 'userId');
  if (!UID_PATTERN.test(uid)) {
    return { action: 'uncreditable', reason: 'checkout was not bound to a signed-in user, so there is no credit balance to grant to', sessionId };
  }

  const amountTotal = Number.isInteger(session.amount_total) && session.amount_total >= 0
    ? session.amount_total
    : null;
  return {
    action: 'grant',
    grant: {
      sessionId,
      uid,
      // Server catalog wins over metadata.credits: metadata is set by this
      // server, but the catalog is the current truth for the pack and a
      // tampered/stale metadata value must never change the grant size.
      credits: packageDef.credits,
      priceKey,
      packageName: packageDef.packageName,
      eventId,
      eventType: type,
      livemode: event.livemode === true,
      amountTotal,
      // Well-formed here (malformed was rejected above); record it in
      // Stripe's canonical lowercase form for reconciliation lookups.
      currency: typeof session.currency === 'string' && session.currency.trim()
        ? session.currency.trim().toLowerCase()
        : null,
      paymentIntentId: stripeObjectId(session.payment_intent, PAYMENT_INTENT_PATTERN),
      customerId: stripeObjectId(session.customer, CUSTOMER_PATTERN),
    },
  };
}

export interface CheckoutSessionStatusView {
  paid: boolean;
  credits: number;
  packageName: string | null;
}

/**
 * Display view of a retrieved Checkout Session for the return-page status
 * endpoints. Same truth rules as planCreditGrant: paid means paid or
 * no_payment_required (a fully discounted session grants via the webhook,
 * so the return banner must not call it unpaid), and credits/package come
 * from the server catalog keyed by priceKey — metadata.credits and
 * metadata.packageName are never trusted, so a stale/tampered metadata
 * value cannot make the banner promise credits the webhook will not
 * grant. Unknown priceKey reports paid with 0 credits for reconciliation,
 * mirroring the webhook's uncreditable path — and so does a session the
 * webhook would not grant on at all: a non-'payment' mode (ignored there)
 * or an internally inconsistent session (uncreditable there; see
 * inconsistentSessionReason), or a session not bound to a signed-in
 * owner: the webhook acks a guest/absent/empty owner stamp as
 * uncreditable (there is no balance to credit), so promising its
 * catalog credits here would tell the buyer credits are coming that
 * will never arrive. Grants nothing itself.
 */
export function checkoutSessionStatusView(
  session: any,
  catalog: Record<string, PricePackage> = PRICE_CATALOG,
): CheckoutSessionStatusView {
  const paymentStatus = paymentStatusString(session);
  const paid = paymentStatus === 'paid' || paymentStatus === 'no_payment_required';
  if (!paid) return { paid: false, credits: 0, packageName: null };
  if ((session?.mode && session.mode !== 'payment')
    || inconsistentSessionReason(session, paymentStatus)) {
    return { paid: true, credits: 0, packageName: null };
  }
  // Same owner binding as planCreditGrant: tenantId/userId agreement
  // was checked above, so either stamp is the owner, and it must be a
  // signed-in uid (a guest:<hex> workspace or a missing stamp has no
  // credit balance). A client_reference_id alone does not bind the
  // session here either, exactly as in granting.
  const uid = metadataString(session?.metadata, 'tenantId') || metadataString(session?.metadata, 'userId');
  if (!UID_PATTERN.test(uid)) return { paid: true, credits: 0, packageName: null };
  const packageDef = lookupPricePackage(catalog, metadataString(session?.metadata, 'priceKey'));
  if (!packageDef) return { paid: true, credits: 0, packageName: null };
  return { paid: true, credits: packageDef.credits, packageName: packageDef.packageName };
}

// ---------------------------------------------------------------------------
// Firestore REST granting (service-account OAuth, no extra dependency)
// ---------------------------------------------------------------------------

export interface FirestoreGrantConfig {
  projectId: string;
  databaseId: string;
  clientEmail: string;
  privateKey: string;
}

// Public identifiers already shipped in the client bundle
// (firebase-applet-config.json); env vars override them. Not secrets.
const DEFAULT_FIREBASE_PROJECT_ID = 'gen-lang-client-0431516636';
const DEFAULT_FIRESTORE_DATABASE_ID = 'ai-studio-49e574f5-ec26-4440-ad1d-6b94f3dc2ec4';

export function resolveFirestoreGrantConfig(env: Record<string, string | undefined> = process.env): FirestoreGrantConfig | null {
  let clientEmail = String(env.FIREBASE_CLIENT_EMAIL || '').trim();
  let privateKey = String(env.FIREBASE_PRIVATE_KEY || '').trim();
  let projectId = String(env.FIREBASE_PROJECT_ID || '').trim();

  const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      clientEmail = clientEmail || String(parsed.client_email || '').trim();
      privateKey = privateKey || String(parsed.private_key || '').trim();
      projectId = projectId || String(parsed.project_id || '').trim();
    } catch {
      return null;
    }
  }
  if (!clientEmail || !privateKey) return null;
  return {
    projectId: projectId || DEFAULT_FIREBASE_PROJECT_ID,
    databaseId: String(env.FIREBASE_FIRESTORE_DATABASE_ID || '').trim() || DEFAULT_FIRESTORE_DATABASE_ID,
    clientEmail,
    // Env vars commonly carry the PEM with literal \n escapes.
    privateKey: privateKey.replace(/\\n/g, '\n'),
  };
}

type FetchFn = (url: string, init?: any) => Promise<any>;

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export interface GrantCreditsDeps {
  fetchFn?: FetchFn;
  now?: () => number;
  tokenUrl?: string;
  firestoreBaseUrl?: string;
  // Total budget for one grant (all outbound calls share it). Clamped to
  // [10ms, 60s]; default 20s, comfortably inside Stripe's delivery window
  // while leaving room for token + starter + commit on a slow network.
  grantTimeoutMs?: number;
}

export const DEFAULT_GRANT_TIMEOUT_MS = 20_000;

export type GrantOutcome = 'granted' | 'duplicate';

/**
 * Build the exactly-once grant function. Throws on transient failure so
 * the webhook handler can return 500 and let Stripe retry.
 */
export function createFirestoreCreditGranter(config: FirestoreGrantConfig, deps: GrantCreditsDeps = {}) {
  const fetchFn: FetchFn = deps.fetchFn || ((url, init) => fetch(url, init));
  const now = deps.now || Date.now;
  const tokenUrl = deps.tokenUrl || 'https://oauth2.googleapis.com/token';
  const documentsBase = deps.firestoreBaseUrl
    || `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/databases/${encodeURIComponent(config.databaseId)}/documents`;
  const documentName = (path: string) => `projects/${config.projectId}/databases/${config.databaseId}/documents/${path}`;

  const grantTimeoutMs = Math.min(60_000, Math.max(10,
    Number.isFinite(deps.grantTimeoutMs) ? Number(deps.grantTimeoutMs) : DEFAULT_GRANT_TIMEOUT_MS));

  let cachedToken: { value: string; expiresAtMs: number } | null = null;

  // One fetch + JSON body read under the grant deadline. The abort signal
  // covers headers AND body (a fresh signal per call; its clock starts at
  // creation). A non-JSON body still reads as null, as before, but a
  // deadline expiry is never swallowed as an empty body.
  async function fetchJson(url: string, init: any, deadlineMs: number): Promise<{ status: number; ok: boolean; data: any }> {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) throw new Error('Firestore credit grant timed out before an outbound call could start');
    let response: any;
    try {
      response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(remainingMs) });
    } catch (error: any) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new Error('Firestore credit grant timed out waiting for Google to respond');
      }
      throw error;
    }
    let data: any = null;
    try {
      data = await response.json();
    } catch (error: any) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new Error('Firestore credit grant timed out reading the Google response');
      }
      data = null;
    }
    return { status: response.status, ok: response.ok, data };
  }

  async function accessToken(deadlineMs: number): Promise<string> {
    if (cachedToken && cachedToken.expiresAtMs - now() > 60_000) return cachedToken.value;
    const issuedAt = Math.floor(now() / 1000);
    const unsigned = `${base64UrlJson({ alg: 'RS256', typ: 'JWT' })}.${base64UrlJson({
      iss: config.clientEmail,
      sub: config.clientEmail,
      aud: tokenUrl,
      scope: 'https://www.googleapis.com/auth/datastore',
      iat: issuedAt,
      exp: issuedAt + 3600,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(config.privateKey).toString('base64url');
    const { status, ok, data } = await fetchJson(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }).toString(),
    }, deadlineMs);
    if (!ok || !data?.access_token) {
      throw new Error(`Firestore service-account token exchange failed (${status})`);
    }
    cachedToken = { value: String(data.access_token), expiresAtMs: now() + Math.max(60, Number(data.expires_in) || 3600) * 1000 };
    return cachedToken.value;
  }

  async function firestoreRequest(path: string, init: any, deadlineMs: number, retryOnAuthFailure = true): Promise<{ status: number; ok: boolean; data: any }> {
    const token = await accessToken(deadlineMs);
    const result = await fetchJson(`${documentsBase}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(init?.headers || {}) },
    }, deadlineMs);
    if (result.status === 401 && retryOnAuthFailure) {
      cachedToken = null;
      return firestoreRequest(path, init, deadlineMs, false);
    }
    return result;
  }

  return async function grantCreditsOnce(grant: CreditGrant): Promise<GrantOutcome> {
    const deadlineMs = now() + grantTimeoutMs;
    // A buyer who has never spent credits may not have a users document
    // yet (the client only shows the starter balance locally). Create it
    // with the starter balance first so the increment does not silently
    // swallow those 10 credits. ALREADY_EXISTS is the normal path.
    const starter = await firestoreRequest(`/users?documentId=${encodeURIComponent(grant.uid)}`, {
      method: 'POST',
      body: JSON.stringify({ fields: { credits: { integerValue: String(STARTER_CREDITS) } } }),
    }, deadlineMs);
    if (!starter.ok && starter.data?.error?.status !== 'ALREADY_EXISTS') {
      throw new Error(`Firestore starter-balance create failed (${starter.status})`);
    }

    const grantedAt = new Date(now()).toISOString();
    const grantFields: Record<string, unknown> = {
      uid: { stringValue: grant.uid },
      credits: { integerValue: String(grant.credits) },
      priceKey: { stringValue: grant.priceKey },
      packageName: { stringValue: grant.packageName },
      eventId: { stringValue: grant.eventId },
      eventType: { stringValue: grant.eventType },
      livemode: { booleanValue: grant.livemode },
      grantedAt: { timestampValue: grantedAt },
    };
    if (grant.amountTotal !== null) grantFields.amountTotal = { integerValue: String(grant.amountTotal) };
    if (grant.currency) grantFields.currency = { stringValue: grant.currency };
    if (grant.paymentIntentId) grantFields.paymentIntentId = { stringValue: grant.paymentIntentId };
    if (grant.customerId) grantFields.customerId = { stringValue: grant.customerId };

    // One atomic commit: increment the balance AND record the grant. The
    // exists:false precondition on the grant record is the exactly-once
    // guard — if this session was already granted, the whole commit
    // (including the increment) is rejected.
    const commit = await firestoreRequest(':commit', {
      method: 'POST',
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: documentName(`users/${grant.uid}`),
              fields: { lastCreditGrantAt: { timestampValue: grantedAt } },
            },
            updateMask: { fieldPaths: ['lastCreditGrantAt'] },
            updateTransforms: [
              { fieldPath: 'credits', increment: { integerValue: String(grant.credits) } },
            ],
          },
          {
            update: {
              name: documentName(`stripe_credit_grants/${grant.sessionId}`),
              fields: grantFields,
            },
            currentDocument: { exists: false },
          },
        ],
      }),
    }, deadlineMs);
    if (commit.ok) return 'granted';
    const errorStatus = String(commit.data?.error?.status || '');
    if (errorStatus === 'FAILED_PRECONDITION' || errorStatus === 'ALREADY_EXISTS') return 'duplicate';
    throw new Error(`Firestore credit grant commit failed (${commit.status} ${errorStatus || 'unknown'})`);
  };
}

// ---------------------------------------------------------------------------
// Express handler
// ---------------------------------------------------------------------------

/**
 * Expected event livemode for a Stripe secret/restricted key, from its
 * prefix only (the key itself is never logged or returned). Null for an
 * unrecognized prefix, in which case no mode check is applied.
 */
export function expectedLivemodeFromStripeKey(key: string | undefined | null): boolean | null {
  const value = String(key || '').trim();
  if (/^(sk|rk)_live_/.test(value)) return true;
  if (/^(sk|rk)_test_/.test(value)) return false;
  return null;
}

export interface StripeWebhookDeps {
  // A Stripe instance (only webhooks.constructEvent is used), or null.
  stripe: any | null;
  webhookSecret: string;
  // Exactly-once granter, or null when Firestore granting is unconfigured.
  grantCredits: ((grant: CreditGrant) => Promise<GrantOutcome>) | null;
  // Mode this server expects events in (see expectedLivemodeFromStripeKey);
  // null/undefined disables the check for unrecognized key formats.
  expectedLivemode?: boolean | null;
  catalog?: Record<string, PricePackage>;
  logger?: Pick<Console, 'log' | 'error'>;
}

export function createStripeWebhookHandler(deps: StripeWebhookDeps) {
  const logger = deps.logger || console;
  return async (req: any, res: any) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.stripe || !deps.webhookSecret || !deps.grantCredits) {
      // Fail visible, not silent: 503 makes Stripe retry and surfaces the
      // misconfiguration instead of acking a payment we cannot fulfill.
      logger.error(JSON.stringify({
        event: 'stripe_webhook_unconfigured',
        stripe: Boolean(deps.stripe),
        webhookSecret: Boolean(deps.webhookSecret),
        creditGranting: Boolean(deps.grantCredits),
      }));
      return res.status(503).json({ error: 'Stripe webhook is not configured' });
    }

    const signature = String(req.headers?.['stripe-signature'] || '');
    if (!signature || !Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Missing Stripe signature or raw body' });
    }

    let event: any;
    try {
      event = deps.stripe.webhooks.constructEvent(req.body, signature, deps.webhookSecret);
    } catch {
      // Forged or mis-signed delivery. Never log the body/signature.
      logger.error(JSON.stringify({ event: 'stripe_webhook_signature_rejected' }));
      return res.status(400).json({ error: 'Invalid Stripe signature' });
    }

    // A present non-boolean livemode names no mode, so it is not a mode
    // mismatch to retry/ignore here: planCreditGrant acks it uncreditable
    // (retrying can never make it creditable, and calling it a test-mode
    // event would misdescribe it). Absent/null stays a mismatch below —
    // fail-closed, never granted with a fabricated livemode:false.
    const malformedLivemode = event.livemode !== undefined && event.livemode !== null
      && typeof event.livemode !== 'boolean';
    if (!malformedLivemode
      && deps.expectedLivemode !== null && deps.expectedLivemode !== undefined
      && event.livemode !== deps.expectedLivemode) {
      logger.error(JSON.stringify({
        event: 'stripe_webhook_livemode_mismatch',
        stripeEventId: String(event.id || ''),
        expectedLivemode: deps.expectedLivemode,
        eventLivemode: event.livemode === true,
      }));
      if (deps.expectedLivemode === false) {
        // Real money, wrong-mode server config: 503 so Stripe retries for
        // up to 3 days and the payment can still be fulfilled after the
        // live keys/secret are put in place.
        return res.status(503).json({ error: 'Stripe webhook mode does not match server configuration' });
      }
      // Simulated payment reaching a live server must never grant; ack so
      // Stripe stops retrying a delivery that can never become creditable.
      return res.json({ received: true, outcome: 'ignored', reason: 'test-mode event on a live server' });
    }

    const plan = planCreditGrant(event, deps.catalog);
    if (plan.action === 'ignore') {
      return res.json({ received: true, outcome: 'ignored', reason: plan.reason });
    }
    if (plan.action === 'uncreditable') {
      // Paid, but retrying will never make it creditable. Ack so Stripe
      // stops retrying, and log at error level for manual reconciliation
      // (refund or manual grant) with the session id to look up.
      logger.error(JSON.stringify({
        event: 'stripe_webhook_uncreditable',
        sessionId: plan.sessionId,
        stripeEventId: String(event.id || ''),
        reason: plan.reason,
      }));
      return res.json({ received: true, outcome: 'uncreditable' });
    }

    try {
      const outcome = await deps.grantCredits(plan.grant);
      logger.log(JSON.stringify({
        event: 'stripe_credit_grant',
        outcome,
        sessionId: plan.grant.sessionId,
        uid: plan.grant.uid,
        credits: plan.grant.credits,
        priceKey: plan.grant.priceKey,
        livemode: plan.grant.livemode,
      }));
      return res.json({ received: true, outcome });
    } catch (error: any) {
      // Transient: 500 so Stripe retries with backoff for up to 3 days.
      logger.error(JSON.stringify({
        event: 'stripe_credit_grant_failed',
        sessionId: plan.grant.sessionId,
        message: error?.message || 'Unknown error',
      }));
      return res.status(500).json({ error: 'Credit granting failed; Stripe should retry' });
    }
  };
}
