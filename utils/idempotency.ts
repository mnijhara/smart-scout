// One Idempotency-Key per logical attempt (send invitation/report, create
// checkout): the same scope + same payload reuses the key, so a retry or a
// double-submit race is deduped by Resend/Stripe instead of emailing the
// candidate twice or opening a second checkout session. Editing the payload
// mints a fresh key (providers reject a reused key with a changed payload),
// and clearIdempotencyKey after success lets a deliberate later resend or
// repeat purchase go through as a new attempt.
type Attempt = { fingerprint: string; key: string };
const attempts = new Map<string, Attempt>();

function fingerprint(payload: unknown): string {
  const text = JSON.stringify(payload) ?? '';
  // cyrb53: small non-crypto hash so the store never retains payload bodies
  // (candidate emails, report text) just to detect edits between retries.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length}:${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

export function idempotencyKeyFor(scope: string, payload: unknown): string {
  const print = fingerprint(payload);
  const existing = attempts.get(scope);
  if (existing && existing.fingerprint === print) return existing.key;
  const key = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `attempt-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  attempts.set(scope, { fingerprint: print, key });
  return key;
}

export function clearIdempotencyKey(scope: string): void {
  attempts.delete(scope);
}
