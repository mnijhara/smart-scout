import assert from 'node:assert/strict';
import fs from 'node:fs';

// Trust/legal surface: privacy + terms exist, are honest about the actual
// data flows (BYOK AI, Firebase/Supabase/Resend/Stripe), and are reachable
// from the landing footer, sitemap and clean URLs. The landing must not
// claim certifications/retention/metrics the product cannot evidence.
const privacy = fs.readFileSync('public/privacy.html', 'utf8');
const terms = fs.readFileSync('public/terms.html', 'utf8');
const landing = fs.readFileSync('components/LandingPageRelease.tsx', 'utf8');
const server = fs.readFileSync('server.ts', 'utf8');
const sitemap = fs.readFileSync('public/sitemap.xml', 'utf8');

for (const [name, page, canonical] of [
  ['privacy', privacy, 'https://smartscout.online/privacy.html'],
  ['terms', terms, 'https://smartscout.online/terms.html'],
]) {
  assert.match(page, new RegExp(`rel="canonical" href="${canonical.replace(/\//g, '\\/')}"`), `${name} canonical`);
  assert.match(page, /support@smartscout\.online/, `${name} must give the support contact`);
  assert.doesNotMatch(page, /<script/, `${name} must not need scripts (CSP script-src 'self')`);
  assert.doesNotMatch(page, /onclick=/, `${name} must not use inline handlers`);
}

// Privacy page names the real processors and the BYOK key handling.
for (const term of ['Gemini', 'OpenAI', 'Anthropic', 'Firebase', 'Supabase', 'Resend', 'Stripe', 'encrypted server-side credential vault', 'not stored in browser local storage']) {
  assert.ok(privacy.includes(term), `privacy must mention ${term}`);
}
assert.match(privacy, /human reviews and approves/i, 'privacy must state human decision control');

// Terms cover BYOK cost/terms, candidate consent, third-party site terms,
// and correcting erroneous charges.
for (const term of ['Bring your own AI', 'lawful basis', 'LinkedIn', 'human must review', 'charged in error']) {
  assert.ok(terms.includes(term), `terms must mention ${term}`);
}

// Footer links to both pages; unverifiable claims stay out of the landing.
assert.match(landing, /href="\/privacy\.html"/, 'footer must link Privacy Policy');
assert.match(landing, /href="\/terms\.html"/, 'footer must link Terms of Service');
for (const claim of ['SOC2', 'GDPR Compliant', 'Zero Data Retention', 'EEOC', 'Match Precision', 'Avg Time to Decision']) {
  assert.ok(!landing.includes(claim), `landing must not claim ${claim}`);
}

// Clean URLs redirect to the static pages; sitemap lists both.
assert.match(server, /route === '\/privacy' \|\| route === '\/terms'\) return res\.redirect\(301, `\$\{route\}\.html`\)/, 'clean legal URLs must 301 to .html');
assert.match(sitemap, /<loc>https:\/\/smartscout\.online\/privacy\.html<\/loc>/, 'sitemap must list privacy');
assert.match(sitemap, /<loc>https:\/\/smartscout\.online\/terms\.html<\/loc>/, 'sitemap must list terms');

console.log('legal-pages-regression: privacy/terms, footer links, honest claims, redirects and sitemap OK');
