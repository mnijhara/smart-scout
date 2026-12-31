const baseUrl = (process.env.LIVE_URL || 'https://smartscout.online').replace(/\/$/, '');
const expectedCommit = process.env.EXPECTED_COMMIT || process.env.GITHUB_SHA || '';
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_REQUEST_TIMEOUT_MS = 60_000;

function requestTimeoutMs() {
  const configured = Number(process.env.LIVE_REQUEST_TIMEOUT_MS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(MAX_REQUEST_TIMEOUT_MS, Math.floor(configured));
}

const REQUEST_TIMEOUT_MS = requestTimeoutMs();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(path, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) return response;
      const body = await response.text();
      lastError = new Error(`${path} returned HTTP ${response.status}: ${body.slice(0, 160).replace(/\s+/g, ' ')}`);
      if (response.status < 500 || attempt === attempts) throw lastError;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) throw error;
    }
    await sleep(1500 * attempt);
  }
  throw lastError;
}

// This job validates the network/static contract only. Client-rendered UI and
// button behavior belong to the Playwright live-public-e2e workflow; asserting
// React text against the raw HTML response creates false negatives on SPA hosts.
const publicPages = ['/', '/hire'];
for (const path of publicPages) {
  const response = await get(path);
  const html = await response.text();
  if (!/<title>[^<]*Smart Scout/i.test(html)) throw new Error(`${path} is missing a Smart Scout title`);
  if (!/viewport[^>]+width=device-width/i.test(html)) throw new Error(`${path} is missing a responsive viewport`);
  if (!/root|app/i.test(html)) throw new Error(`${path} does not contain an application mount point`);
}

const health = await get('/api/recruiting/health');
const healthPayload = await health.json();
if (healthPayload?.ok !== true) throw new Error('Recruiting health endpoint is not healthy');

// Session bootstrap is intentionally public: it establishes the anonymous
// browser session/cookie that subsequent recruiting APIs require.
const session = await get('/api/recruiting/session');
const sessionPayload = await session.json();
if (sessionPayload?.ok !== true) throw new Error('Recruiting session bootstrap is not healthy');

const securityHeaders = [
  ['x-content-type-options', 'nosniff'],
  ['x-frame-options', 'SAMEORIGIN'],
  ['referrer-policy', 'strict-origin-when-cross-origin'],
  ['permissions-policy', 'camera=(self), geolocation=(), payment=(self), microphone=(self)'],
];
for (const [name, expected] of securityHeaders) {
  const actual = String(health.headers.get(name) || '').trim();
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`Live security header mismatch for ${name}: expected ${expected}, got ${actual || 'missing'}`);
  }
}
if (baseUrl.startsWith('https://') && !String(health.headers.get('strict-transport-security') || '').toLowerCase().includes('max-age=31536000')) {
  throw new Error('Live HTTPS response is missing the expected one-year HSTS policy');
}

const release = await get('/release.json');
const contentType = String(release.headers.get('content-type') || '').toLowerCase();
if (!contentType.includes('application/json')) {
  throw new Error(`/release.json must be served as JSON, got content-type ${contentType || 'missing'}`);
}
const payload = await release.json();
if (!/^[0-9a-f]{40}$/i.test(payload?.commit || '')) {
  throw new Error(`Live release.json has no full commit SHA: ${payload?.commit || 'missing'}`);
}
if (expectedCommit && payload.commit.toLowerCase() !== expectedCommit.toLowerCase()) {
  throw new Error(`LIVE_BUILD_MISMATCH: expected ${expectedCommit}, live ${payload.commit}`);
}

console.log(`Live static/security audit passed: ${baseUrl}`);
console.log(`Live request timeout: ${REQUEST_TIMEOUT_MS}ms`);
console.log(`Recruiting health: ${healthPayload.version || 'unknown'}`);
console.log(`Live release SHA: ${payload.commit}`);
