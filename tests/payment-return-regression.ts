import assert from 'node:assert/strict';
import fs from 'node:fs';

// The Stripe success_url is just a browser redirect anyone can type.
// Credits must never be granted (or removed) from URL parameters such as
// ?payment=success&credits=-9999 — only the server-verified checkout
// session status may drive what the return page shows, and it grants
// nothing client-side (Firestore rules also forbid client credit increases).

const app = fs.readFileSync('App.tsx', 'utf8');
assert.doesNotMatch(app, /searchParams\.get\('credits'\)/, 'App must not read a credits URL parameter');
assert.doesNotMatch(app, /searchParams\.get\('package'\)/, 'App must not read a package URL parameter');
assert.doesNotMatch(app, /paymentStatus === 'success'[\s\S]{0,400}updateUserCredits/, 'payment return must not write credits');

const { parsePaymentReturn, verifyPaymentReturn, stripPaymentParams } = await import('../utils/paymentReturn');

// Crafted links carry no authority: credits/package params are ignored.
assert.deepEqual(parsePaymentReturn('?payment=success&credits=100000&package=Pro'), { status: 'success', sessionId: null });
assert.deepEqual(parsePaymentReturn('?payment=success&credits=-9999'), { status: 'success', sessionId: null });
assert.deepEqual(parsePaymentReturn('?payment=cancel'), { status: 'cancel', sessionId: null });
assert.equal(parsePaymentReturn('?credits=100000'), null);
assert.equal(parsePaymentReturn(''), null);
assert.deepEqual(
  parsePaymentReturn('?payment=success&session_id=cs_test_abc123'),
  { status: 'success', sessionId: 'cs_test_abc123' },
);
// Malformed session ids never reach the verification endpoint.
assert.deepEqual(parsePaymentReturn('?payment=success&session_id=../../etc'), { status: 'success', sessionId: null });

// Verification is server-side and display-only.
const paidFetch = async (url: string) => {
  assert.match(url, /^\/api\/checkout\/session-status\?session_id=cs_test_abc123$/);
  return { ok: true, json: async () => ({ paid: true, credits: 100, packageName: 'Audio Interview Pack' }) };
};
assert.deepEqual(await verifyPaymentReturn(paidFetch as any, 'cs_test_abc123'), {
  paid: true, credits: 100, packageName: 'Audio Interview Pack',
});
const unpaidFetch = async () => ({ ok: true, json: async () => ({ paid: false, credits: 9999, packageName: 'Forged' }) });
assert.deepEqual(await verifyPaymentReturn(unpaidFetch as any, 'cs_test_abc123'), {
  paid: false, credits: 0, packageName: null,
});
const failingFetch = async () => { throw new Error('offline'); };
assert.equal(await verifyPaymentReturn(failingFetch as any, 'cs_test_abc123'), null);
assert.equal(await verifyPaymentReturn(paidFetch as any, null), null);

// Stripping return params preserves unrelated params (e.g. interview links).
assert.equal(stripPaymentParams('?payment=success&session_id=cs_x&credits=5&interviewId=abc'), '?interviewId=abc');
assert.equal(stripPaymentParams('?payment=cancel'), '');

// Credit writes reject values that could wipe or corrupt a balance.
const supabase = fs.readFileSync('services/supabase.ts', 'utf8');
assert.match(supabase, /Number\.isFinite\(credits\)/, 'updateUserCredits must validate finite credits');
assert.match(supabase, /credits < 0/, 'updateUserCredits must reject negative credits');

console.log('payment-return regression: PASS');
