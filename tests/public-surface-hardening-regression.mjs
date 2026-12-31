import assert from 'node:assert/strict';
import fs from 'node:fs';

const server = fs.readFileSync('server.ts', 'utf8');
const index = fs.readFileSync('index.html', 'utf8');

// CSP must not depend on PUBLIC_BASE_URL being configured.
assert.match(server, /NODE_ENV === 'production'\) res\.setHeader\('Content-Security-Policy'/, 'production CSP must be unconditional');
assert.doesNotMatch(server, /if \(process\.env\.PUBLIC_BASE_URL\) res\.setHeader\('Content-Security-Policy'/, 'CSP must not be gated on PUBLIC_BASE_URL');

// Unknown API paths return JSON 404, not the SPA shell with HTTP 200.
assert.match(server, /app\.use\('\/api', \(_req, res\) => res\.status\(404\)\.json\(\{ error: 'Not found' \}\)\)/, 'unknown /api paths must return JSON 404');

// SPA shell only for real routes; everything else is a real noindex 404.
assert.match(server, /route === '\/' \|\| route === '\/hire' \|\| route === '\/old'/, 'SPA fallback must be limited to real routes');
assert.match(server, /X-Robots-Tag', 'noindex'/, '404 responses must be noindex');

// Body-parse failures map to 400/413 JSON instead of a generic 500.
assert.match(server, /entity\.parse\.failed'\) return res\.status\(400\)/, 'malformed JSON must return 400');
assert.match(server, /entity\.too\.large'\) return res\.status\(413\)/, 'oversized JSON must return 413');

// Consequential endpoints carry a per-IP abuse bucket that a fresh guest
// cookie cannot reset, on top of the per-tenant limiter.
for (const route of ['/api/create-checkout-session', '/api/send-report', '/api/send-invitation']) {
  const pattern = new RegExp(`app\\.post\\('${route.replace(/\//g, '\\/')}', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, requireIpAbuseLimit\\(`);
  assert.match(server, pattern, `${route} must have a per-IP abuse limit`);
}
assert.match(server, /scopedRateLimitKey\('ip-abuse', req\.method, req\.path, client\)/, 'abuse bucket must key on client IP');

// Email recipients are validated and subject fields are single-line.
assert.match(server, /isValidEmail\(recruiterEmail\)/, 'send-report must validate the recipient');
assert.match(server, /isValidEmail\(candidateEmail\)/, 'send-invitation must validate the recipient');
assert.match(server, /singleLine\(candidateName, 120\)/, 'email subject fields must be single-line');

// index.html carries no inline script or inline handler for CSP to block,
// and social cards point at the PNG share image.
assert.doesNotMatch(index, /<script>(?!<\/script>)/, 'index.html must not contain inline scripts');
assert.doesNotMatch(index, /onclick=/, 'index.html must not contain inline event handlers');
assert.match(index, /<script src="\/home-button\.js"><\/script>/, 'home-button script must be external');
assert.match(index, /rel="canonical" href="https:\/\/smartscout\.online\/"/, 'canonical URL must be present');
assert.match(index, /og:image" content="https:\/\/smartscout\.online\/brand\/smartscout-share\.png/, 'OG image must be the PNG share asset');
assert.match(index, /twitter:image" content="https:\/\/smartscout\.online\/brand\/smartscout-share\.png/, 'Twitter image must be the PNG share asset');

// Crawler basics exist and keep the workspace out of the index.
const robots = fs.readFileSync('public/robots.txt', 'utf8');
assert.match(robots, /Disallow: \/hire/, 'robots.txt must disallow the workspace');
assert.match(robots, /Disallow: \/api\//, 'robots.txt must disallow the API');
assert.match(robots, /Sitemap: https:\/\/smartscout\.online\/sitemap\.xml/, 'robots.txt must reference the sitemap');
const sitemap = fs.readFileSync('public/sitemap.xml', 'utf8');
assert.match(sitemap, /<loc>https:\/\/smartscout\.online\/<\/loc>/, 'sitemap must list the home page');

// Per-recipient email bucket: independent of IP/tenant, hashed normalized
// address (+tag stripped for bucketing), 10/hour, 429 + Retry-After.
assert.match(server, /requireRecipientLimit\(req, res, recruiterEmail\)/, 'send-report must cap per recipient');
assert.match(server, /requireRecipientLimit\(req, res, candidateEmail\)/, 'send-invitation must cap per recipient');
assert.match(server, /scopedRateLimitKey\('email-recipient', 'POST', path, createHash\('sha256'\)/, 'recipient bucket must key on a hashed address');
assert.match(server, /checkRateLimit\(recipientBucketKey\(req\.path, email\), 10, 60 \* 60_000\)/, 'recipient cap must be 10/hour');
assert.match(server, /local\.split\('\+'\)\[0\]/, 'recipient bucket must strip +tags');

// Idempotency-Key: validated, tenant-namespaced + hashed server-side, passed
// to Resend (both emails) and Stripe checkout; frontend mints one key per
// logical attempt and clears it after success.
assert.match(server, /providerIdempotencyKey\(req, res\)/, 'consequential endpoints must read Idempotency-Key');
assert.equal((server.match(/idempotencyKey \? \{ idempotencyKey \} : undefined/g) || []).length, 3, 'Resend x2 + Stripe must receive the idempotency key');
assert.match(server, /\^\[A-Za-z0-9\._:-\]\{8,128\}\$/, 'malformed Idempotency-Key must be rejected');
for (const file of ['components/Pricing.tsx', 'components/InterviewScheduler.tsx', 'components/BulkInterviewScheduler.tsx', 'components/AudioInterview.tsx']) {
  const src = fs.readFileSync(file, 'utf8');
  assert.match(src, /'Idempotency-Key': idempotencyKeyFor\(/, `${file} must send an Idempotency-Key`);
  assert.match(src, /clearIdempotencyKey\(/, `${file} must clear the key after success`);
}
const idempotencyUtil = fs.readFileSync('utils/idempotency.ts', 'utf8');
assert.match(idempotencyUtil, /existing\.fingerprint === print/, 'same payload must reuse the attempt key');

// Route-scoped JSON body limits: parsing precedes auth/rate limiting, so the
// old global 50mb limit was an unauthenticated memory/CPU lever on every
// path. Only document ingestion (15 MB file as base64) keeps a large limit;
// everything else is 3 MB and parsing is scoped to /api.
assert.doesNotMatch(server, /limit: '50mb'/, 'global 50mb JSON limit must not return');
assert.match(server, /const documentIngestJson = express\.json\(\{ limit: '21mb' \}\)/, 'document ingestion keeps a 21mb parser');
assert.match(server, /const apiJson = express\.json\(\{ limit: '3mb' \}\)/, 'other API routes use a 3mb parser');
assert.match(server, /app\.use\('\/api', \(req, res, next\) => \{/, 'JSON parsing must be scoped to /api');
assert.match(server, /replace\(\/\\\/\$\/, ''\)\.toLowerCase\(\) === '\/recruiting\/candidate\/ingest-document'/, 'ingest path check must use the mount-stripped path, normalized for case and trailing slash');

console.log('Public-surface hardening contract: OK');
