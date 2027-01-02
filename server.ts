import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID, createHash } from 'crypto';
import { Resend } from 'resend';
import * as ics from 'ics';
import Stripe from 'stripe';
import { jsPDF } from 'jspdf';
import recruitingRouter from './services/recruiting/api.js';
import documentRouter from './services/recruiting/documentRoutes.js';
import browserSourceRouter from './services/recruiting/browserSourceRoutes.js';
import { createControlPlaneRouter } from './services/recruiting/controlPlane.js';
import { requireFirebaseAuth, requireWorkspaceAuth, authenticatedTenantId, workspaceSessionInfo } from './services/recruiting/firebaseAuth.js';
import { createApiRateLimitMiddleware } from './services/recruiting/rateLimitMiddleware.js';
import { checkRateLimit, scopedRateLimitKey } from './services/recruiting/rateLimit.js';
import { PRICE_CATALOG, lookupPricePackage, checkoutSessionStatusView, createStripeWebhookHandler, createFirestoreCreditGranter, resolveFirestoreGrantConfig, expectedLivemodeFromStripeKey } from './services/billing/stripeWebhook.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
function escapeHtml(value: unknown): string { return String(value ?? '').replace(/[&<>\"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' }[char] || char)); }
function singleLine(value: unknown, max: number): string { return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }
function isValidEmail(value: unknown): boolean { const email = String(value ?? '').trim(); return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }
// Consequential endpoints (email sending, checkout creation) are reachable by
// auto-created guest workspaces, so the per-tenant limiter alone resets with
// every fresh guest cookie. This per-IP bucket cannot be reset that way.
function requireIpAbuseLimit(limit: number, windowMs: number) {
  return (req: any, res: any, next: any) => {
    const client = String(req.ip || req.socket?.remoteAddress || '').trim();
    if (!client) return res.status(400).json({ error: 'Rate-limit identity is unavailable' });
    const result = checkRateLimit(scopedRateLimitKey('ip-abuse', req.method, req.path, client), limit, windowMs);
    if (!result.allowed) { res.setHeader('Retry-After', String(result.retryAfterSeconds)); return res.status(429).json({ error: 'Too many requests. Please retry shortly.' }); }
    next();
  };
}
// Per-recipient bucket, independent of IP/tenant: the per-IP cap alone still
// lets one source flood a single inbox (120/hour) and lets distributed
// sources flood it without limit. Keyed on a hash of the normalized address
// (trimmed, lowercased, +tag stripped for bucketing only) so the limiter map
// never stores recipient addresses. 10/hour/endpoint leaves room for legit
// resends and multi-role invitations to the same candidate.
function recipientBucketKey(path: string, email: unknown): string {
  const normalized = String(email ?? '').trim().toLowerCase();
  const [local = '', ...domainParts] = normalized.split('@');
  const bucketAddress = `${local.split('+')[0]}@${domainParts.join('@')}`;
  return scopedRateLimitKey('email-recipient', 'POST', path, createHash('sha256').update(bucketAddress).digest('hex'));
}
function requireRecipientLimit(req: any, res: any, email: unknown): boolean {
  const result = checkRateLimit(recipientBucketKey(req.path, email), 10, 60 * 60_000);
  if (result.allowed) return true;
  res.setHeader('Retry-After', String(result.retryAfterSeconds));
  res.status(429).json({ success: false, error: 'Too many emails to this recipient. Please retry later.' });
  return false;
}
// Optional client Idempotency-Key (one per logical send/checkout attempt,
// reused on retry): namespaced by tenant+endpoint and hashed before it
// reaches Resend/Stripe, so a key can neither collide across workspaces nor
// leak workspace identity to the provider. Absent header = previous
// behaviour; malformed header = 400 instead of a provider error.
function providerIdempotencyKey(req: any, res: any): string | null | undefined {
  const raw = String(req.header?.('idempotency-key') || '').trim();
  if (!raw) return undefined;
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(raw)) { res.status(400).json({ success: false, error: 'Idempotency-Key header is invalid.' }); return null; }
  const tenant = String(req.rateLimitTenant || '');
  return `smartscout-${createHash('sha256').update(`${tenant}|${req.method}|${req.path}|${raw}`).digest('hex')}`;
}

// Scores reach the email subject, HTML and PDF verbatim: clamp to a real
// percentage instead of trusting the client (e.g. 9999% or NaN).
function clampScore(value: unknown): number { const n = Number(value); return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 0; }
// The invitation's interview link is presented as the official link in mail
// from the brand domain (and as the .ics URL). Any-HTTPS validation let a
// guest workspace send brand-domain mail whose official link pointed at an
// arbitrary site. Only the brand hosts (or the configured public origin,
// e.g. staging) with a bounded interviewId are accepted; the frontend only
// ever builds https://smartscout.online/?interviewId=... links.
function isAllowedInterviewLink(value: unknown): boolean {
  const raw = String(value ?? '').trim();
  if (!raw) return true;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.username || url.password || url.hash) return false;
  if (url.pathname !== '/') return false;
  const interviewId = url.searchParams.get('interviewId') || '';
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(interviewId)) return false;
  const configured = process.env.PUBLIC_BASE_URL?.replace(/\/$/, '');
  if (configured && url.origin === configured) return true;
  return url.protocol === 'https:' && ['smartscout.online', 'www.smartscout.online'].includes(url.hostname);
}


async function startServer() {
  const app = express(); const PORT = Number(process.env.PORT) || 3000; app.disable('x-powered-by'); app.set('trust proxy', 1);
  app.use((req, res, next) => { const suppliedRequestId = String(req.header('x-request-id') || '').trim(); const requestId = /^[A-Za-z0-9._:-]{1,128}$/.test(suppliedRequestId) ? suppliedRequestId : randomUUID(); res.setHeader('x-request-id', requestId); const started = Date.now(); res.on('finish', () => { if (req.path.startsWith('/api/')) console.log(JSON.stringify({ event: 'http_request', requestId, method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - started })); }); next(); });
  app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(), payment=(self), microphone=(self)'); res.setHeader('X-DNS-Prefetch-Control', 'off'); res.setHeader('X-Permitted-Cross-Domain-Policies', 'none'); if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains'); if (process.env.NODE_ENV === 'production') res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; media-src 'self' data: blob:; font-src 'self' data: https:; style-src 'self' 'unsafe-inline' https:; script-src 'self' https://apis.google.com; worker-src 'self' blob:; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com https://generativelanguage.googleapis.com https://api.openai.com https://api.anthropic.com; frame-src https://gen-lang-client-0431516636.firebaseapp.com; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'"); next(); });
  // The Stripe webhook is authenticated by signature over the raw body,
  // not by browser origin (Stripe sends no Origin header), so it is exempt
  // from the origin guard below.
  app.use((req, res, next) => { const configured = process.env.PUBLIC_BASE_URL?.replace(/\/$/, ''); const origin = String(req.headers.origin || '').replace(/\/$/, ''); if (req.path.replace(/\/$/, '').toLowerCase() !== '/api/stripe/webhook' && configured && origin && origin !== configured && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return res.status(403).json({ error: 'Request origin is not allowed' }); next(); });
  // API responses carry candidate/workspace data, checkout state and AI
  // connection status: never let a browser or shared cache retain them.
  app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  // Body-size scoping: JSON parsing runs before auth and rate limiting, so a
  // single global 50mb limit let any unauthenticated client make the server
  // buffer and parse 50 MB per request on every path. Only document
  // ingestion legitimately carries a large body (its 15 MB file cap is
  // ~20 MB as base64 JSON); every other route's useful payload is well
  // under 3 MB (largest is send-report: 100 Q&A pairs capped at 10k+10k
  // chars). The parser caps while streaming (including chunked and
  // gzip-inflated bodies) and the error handler below maps the overflow to
  // 413 JSON. Express routing is case-insensitive and tolerates a trailing
  // slash, so the path check normalizes both.
  // Stripe webhook: signature verification needs the exact raw bytes, so
  // this route uses express.raw and is registered BEFORE the JSON parser
  // below (a parsed/re-serialized body would never verify). It is the only
  // path that grants credits; see services/billing/stripeWebhook.ts.
  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  const firestoreGrantConfig = resolveFirestoreGrantConfig();
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '256kb' }), createStripeWebhookHandler({
    stripe,
    webhookSecret: String(process.env.STRIPE_WEBHOOK_SECRET || '').trim(),
    grantCredits: firestoreGrantConfig ? createFirestoreCreditGranter(firestoreGrantConfig) : null,
    expectedLivemode: expectedLivemodeFromStripeKey(process.env.STRIPE_SECRET_KEY),
  }));
  const documentIngestJson = express.json({ limit: '21mb' });
  const apiJson = express.json({ limit: '3mb' });
  app.use('/api', (req, res, next) => {
    // req.path here is mount-stripped of the '/api' prefix.
    const isDocumentIngest = req.path.replace(/\/$/, '').toLowerCase() === '/recruiting/candidate/ingest-document';
    return (isDocumentIngest ? documentIngestJson : apiJson)(req, res, next);
  });
  app.get('/api/recruiting/health', (_req, res) => res.json({ ok: true, service: 'smartscout-recruiting', version: process.env.GITHUB_SHA || 'local' })); app.get('/api/recruiting/session', workspaceSessionInfo);
  const tenantId = (req: any) => authenticatedTenantId(req);
  const requireApiRateLimit = createApiRateLimitMiddleware({ limit: 180, windowMs: 60_000 });
  const rateLimitTenant = (req: any, _res: any, next: any) => { req.rateLimitTenant = tenantId(req); next(); };
  app.use('/api/recruiting', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, recruitingRouter);
  app.use('/api/recruiting', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, documentRouter);
  app.use('/api/recruiting', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, browserSourceRouter);
  app.use('/api/control-plane', requireFirebaseAuth, rateLimitTenant, requireApiRateLimit, createControlPlaneRouter(tenantId));
  const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
  app.post('/api/create-checkout-session', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, requireIpAbuseLimit(120, 60 * 60_000), async (req, res) => { if (!stripe) return res.status(500).json({ error: 'Stripe is not configured' }); if ((req as any).workspaceIdentity?.kind !== 'firebase') return res.status(401).json({ error: 'Sign in before purchasing credits' }); const requestedKey = String(req.body?.priceId || '').trim(); const packageDef = lookupPricePackage(PRICE_CATALOG, requestedKey); if (!packageDef) return res.status(400).json({ error: 'Unknown pricing package' }); const actualPriceId = String(process.env[packageDef.env] || '').trim(); if (!actualPriceId) return res.status(503).json({ error: `Pricing package ${packageDef.packageName} is not configured on the server` }); const idempotencyKey = providerIdempotencyKey(req, res); if (idempotencyKey === null) return; const configuredOrigin = process.env.PUBLIC_BASE_URL?.replace(/\/$/, ''); if (!configuredOrigin || !/^https:\/\//i.test(configuredOrigin)) return res.status(500).json({ error: 'PUBLIC_BASE_URL must be configured with HTTPS for checkout' }); try { const session = await stripe.checkout.sessions.create({ payment_method_types: ['card'], line_items: [{ price: actualPriceId, quantity: 1 }], mode: 'payment', success_url: `${configuredOrigin}/?payment=success&session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${configuredOrigin}/?payment=cancel`, client_reference_id: tenantId(req), payment_intent_data: { metadata: { tenantId: tenantId(req), userId: tenantId(req), priceKey: requestedKey, packageName: packageDef.packageName } }, metadata: { tenantId: tenantId(req), userId: tenantId(req), credits: String(packageDef.credits), packageName: packageDef.packageName, priceKey: requestedKey } }, idempotencyKey ? { idempotencyKey } : undefined); res.json({ id: session.id }); } catch (err: any) { console.error('Stripe Session Error:', err); res.status(500).json({ error: 'Unable to create checkout session' }); } });
  app.get('/api/checkout/session-status', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, async (req, res) => {
    if (!stripe) return res.status(500).json({ error: 'Stripe is not configured' });
    const sessionId = String(req.query.session_id || '').trim();
    if (!sessionId || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return res.status(400).json({ error: 'A valid checkout session is required' });
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const tenant = tenantId(req);
      if (String(session.metadata?.tenantId || '') !== tenant) return res.status(403).json({ error: 'Checkout session does not belong to this workspace' });
      // Catalog-backed view (see stripeWebhook.ts): metadata credits/package
      // are never trusted, so the banner cannot promise more than the
      // webhook grants; no_payment_required counts as paid, as it does there.
      res.json(checkoutSessionStatusView(session));
    } catch (err: any) {
      console.error('Stripe Checkout Status Error:', err);
      res.status(400).json({ error: 'Unable to verify checkout session' });
    }
  });
  app.get('/api/checkout-status', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, async (req, res) => {
    if (!stripe) return res.status(500).json({ error: 'Stripe is not configured' });
    const sessionId = String(req.query.session_id || '').trim();
    if (!sessionId || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return res.status(400).json({ error: 'A valid checkout session is required' });
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const tenant = tenantId(req);
      if (String(session.metadata?.tenantId || '') !== tenant) return res.status(403).json({ error: 'Checkout session does not belong to this workspace' });
      // Catalog-backed view (see stripeWebhook.ts): metadata credits/package
      // are never trusted, so the banner cannot promise more than the
      // webhook grants; no_payment_required counts as paid, as it does there.
      res.json(checkoutSessionStatusView(session));
    } catch (err: any) {
      console.error('Stripe Checkout Status Error:', err);
      res.status(400).json({ error: 'Unable to verify checkout session' });
    }
  });
  app.post('/api/send-report', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, requireIpAbuseLimit(120, 60 * 60_000), async (req, res) => { const { recruiterEmail, candidateName, overallScore, status, reason, parameters = [], responses = [] } = req.body || {}; if (!String(recruiterEmail || '').trim() || !String(candidateName || '').trim()) return res.status(400).json({ success: false, error: 'recruiterEmail and candidateName are required.' }); if (!isValidEmail(recruiterEmail)) return res.status(400).json({ success: false, error: 'recruiterEmail must be a valid email address.' }); if (!Array.isArray(parameters) || !Array.isArray(responses)) return res.status(400).json({ success: false, error: 'parameters and responses must be arrays.' }); const score = clampScore(overallScore); if (!requireRecipientLimit(req, res, recruiterEmail)) return; const idempotencyKey = providerIdempotencyKey(req, res); if (idempotencyKey === null) return; if (!resend) return res.status(400).json({ success: false, error: 'RESEND_API_KEY is not configured.' }); try { const safeCandidate = escapeHtml(String(candidateName).slice(0, 120)); const safeStatus = escapeHtml(String(status || '').slice(0, 80)); const safeReason = escapeHtml(String(reason || '').slice(0, 20000)); const doc = new jsPDF(); doc.setFontSize(22); doc.text('Interview Report', 20, 20); doc.setFontSize(14); doc.text(`Candidate: ${String(candidateName).slice(0, 120)}`, 20, 35); doc.text(`Overall Score: ${score}%`, 20, 45); doc.text(`Status: ${String(status || '').slice(0, 80)}`, 20, 55); doc.setFontSize(16); doc.text('Executive Summary', 20, 70); doc.setFontSize(12); const splitReason = doc.splitTextToSize(String(reason || '').slice(0, 20000), 170); doc.text(splitReason, 20, 80); let y = 80 + splitReason.length * 7; doc.setFontSize(16); doc.text('Score Breakdown', 20, y + 10); doc.setFontSize(12); y += 20; parameters.slice(0, 30).forEach((p: any) => { const entry = (p && typeof p === 'object') ? p : {}; doc.text(`${String(entry.name || '').slice(0, 80)}: ${clampScore(entry.score)}%`, 20, y); y += 10; if (y > 270) { doc.addPage(); y = 20; } }); doc.setFontSize(16); doc.text('Q&A Transcript', 20, y + 10); doc.setFontSize(12); y += 20; responses.slice(0, 100).forEach((r: any, index: number) => { const entry = (r && typeof r === 'object') ? r : {}; const q = doc.splitTextToSize(`Q${index + 1}: ${String(entry.question || '').slice(0, 10000)}`, 170); doc.text(q, 20, y); y += q.length * 7; const a = doc.splitTextToSize(`A: ${String(entry.answer || '').slice(0, 10000)}`, 170); doc.text(a, 20, y); y += a.length * 7 + 5; if (y > 270) { doc.addPage(); y = 20; } }); const pdfBuffer = Buffer.from(doc.output('arraybuffer')); const { data, error } = await resend.emails.send({ from: 'SmartScout <reports@smartscout.online>', to: [String(recruiterEmail).trim()], subject: `Interview Report: ${singleLine(candidateName, 120)} (${singleLine(status, 80)} - ${score}%)`, attachments: [{ filename: `${String(candidateName).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80)}_Report.pdf`, content: pdfBuffer }], html: `<h1>Interview Report</h1><p><strong>Candidate:</strong> ${safeCandidate}</p><p><strong>Overall Score:</strong> ${score}%</p><p><strong>Status:</strong> ${safeStatus}</p><p>${safeReason}</p>` }, idempotencyKey ? { idempotencyKey } : undefined); if (error) return res.status(500).json({ success: false, error: 'Unable to send interview report' }); res.json({ success: true, data }); } catch (err: any) { console.error('Interview Report Error:', err); res.status(500).json({ success: false, error: 'Unable to send interview report' }); } });
  app.post('/api/send-invitation', requireWorkspaceAuth, rateLimitTenant, requireApiRateLimit, requireIpAbuseLimit(120, 60 * 60_000), async (req, res) => { const { candidateEmail, candidateName, designation, company, jd, emailBody, scheduledAt, interviewLink } = req.body || {}; if (!String(candidateEmail || '').trim() || !String(candidateName || '').trim()) return res.status(400).json({ success: false, error: 'candidateEmail and candidateName are required.' }); if (!isValidEmail(candidateEmail)) return res.status(400).json({ success: false, error: 'candidateEmail must be a valid email address.' }); if (jd !== undefined && jd !== null && typeof jd !== 'string') return res.status(400).json({ success: false, error: 'jd must be a string.' }); if (emailBody !== undefined && emailBody !== null && typeof emailBody !== 'string') return res.status(400).json({ success: false, error: 'emailBody must be a string.' }); if (!isAllowedInterviewLink(interviewLink)) return res.status(400).json({ success: false, error: 'interviewLink must be a Smart Scout interview link.' }); if (scheduledAt) { const when = new Date(scheduledAt).getTime(); if (!Number.isFinite(when) || when < Date.now() - 7 * 24 * 60 * 60_000 || when > Date.now() + 366 * 24 * 60 * 60_000) return res.status(400).json({ success: false, error: 'scheduledAt must be within the next year.' }); } if (!requireRecipientLimit(req, res, candidateEmail)) return; const idempotencyKey = providerIdempotencyKey(req, res); if (idempotencyKey === null) return; if (!resend) return res.status(400).json({ success: false, error: 'RESEND_API_KEY is not configured.' }); try { const safeEmailBody = escapeHtml(String(emailBody || '').slice(0, 30000)); const safeCompany = singleLine(company || 'SmartScout', 100); const safeDesignation = singleLine(designation || 'Position', 100); const safeCandidateName = singleLine(candidateName, 120); const safeInterviewLink = String(interviewLink || '').trim(); const attachments: any[] = []; if (jd) attachments.push({ filename: 'job-description.txt', content: Buffer.from(String(jd).slice(0, 200000)) }); if (scheduledAt) { const date = new Date(scheduledAt); const event: ics.EventAttributes = { start: [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()], duration: { hours: 1 }, title: `AI Interview with ${safeCompany}: ${safeCandidateName} - ${safeDesignation}`, description: `Your AI-powered audio interview is scheduled.\n\nInterview Link: ${safeInterviewLink}\n\n${String(emailBody || '').slice(0, 30000)}`, location: 'SmartScout AI Platform', url: safeInterviewLink, status: 'CONFIRMED', busyStatus: 'BUSY', organizer: { name: 'SmartScout Recruitment', email: 'interviews@smartscout.online' }, attendees: [{ name: safeCandidateName, email: String(candidateEmail).trim(), rsvp: true, partstat: 'ACCEPTED', role: 'REQ-PARTICIPANT' }] }; const { error, value } = ics.createEvent(event); if (!error && value) attachments.push({ filename: 'interview-invite.ics', content: Buffer.from(value) }); } const { data, error } = await resend.emails.send({ from: 'SmartScout <interviews@smartscout.online>', to: [String(candidateEmail).trim()], subject: `Interview Invitation: ${safeCompany} - ${safeDesignation}`, attachments, html: `<h1>Interview Invitation</h1><div style=\"white-space:pre-wrap\">${safeEmailBody}</div>${scheduledAt ? `<p>Scheduled: ${escapeHtml(new Date(scheduledAt).toLocaleString())}</p>` : ''}` }, idempotencyKey ? { idempotencyKey } : undefined); if (error) return res.status(500).json({ success: false, error: 'Unable to send interview invitation' }); res.json({ success: true, data }); } catch (err: any) { console.error('Interview Invitation Error:', err); res.status(500).json({ success: false, error: 'Unable to send interview invitation' }); } });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
  if (process.env.NODE_ENV === 'production') { app.get('/release.json', (_req, res) => { res.type('application/json'); res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.sendFile(path.join(process.cwd(), 'dist', 'release.json')); }); }
  if (process.env.NODE_ENV !== 'production') { const { createServer: createViteServer } = await import('vite'); const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' }); app.use(vite.middlewares); } else { const distPath = path.join(process.cwd(), 'dist'); /* Vite content-hashes dist/assets/*, so those files are immutable; unhashed public files keep revalidation defaults. */ app.use(express.static(distPath, { setHeaders: (res, filePath) => { if (filePath.endsWith('.html')) { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); } else if (filePath.includes(`${path.sep}assets${path.sep}`)) { res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); } } })); app.get('*all', (req, res) => { const route = req.path.replace(/\/$/, '') || '/'; if (route === '/privacy' || route === '/terms') return res.redirect(301, `${route}.html`); if (route === '/' || route === '/hire' || route === '/old') { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); return res.sendFile(path.join(distPath, 'index.html')); } res.setHeader('X-Robots-Tag', 'noindex'); return res.status(404).type('html').send('<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="robots" content="noindex" /><title>Page not found — Smart Scout</title></head><body style="font-family:system-ui,sans-serif;margin:3rem auto;max-width:32rem;padding:0 1rem;color:#242424"><h1>Page not found</h1><p>This page does not exist on Smart Scout.</p><p><a href="/">Go to Smart Scout home</a></p></body></html>'); }); }
  app.use((err: any, req: any, res: any, _next: any) => { const requestId = String(res.getHeader('x-request-id') || 'unknown'); console.error(JSON.stringify({ event: 'unhandled_error', requestId, method: req.method, path: req.path, message: err?.message || 'Unknown error' })); if (res.headersSent) return; if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body must be valid JSON', requestId }); if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large', requestId }); res.status(500).json({ error: 'Internal server error', requestId }); });
  const server = app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`)); const shutdown = (signal: string) => { console.log(JSON.stringify({ event: 'shutdown', signal })); server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 10000).unref(); }; process.once('SIGTERM', () => shutdown('SIGTERM')); process.once('SIGINT', () => shutdown('SIGINT'));
}
startServer().catch(error => { console.error(error); process.exit(1); });
