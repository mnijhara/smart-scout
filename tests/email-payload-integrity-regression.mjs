import assert from 'node:assert/strict';
import fs from 'node:fs';

// Brand-domain email must not carry an off-brand "official" interview link,
// absurd scores/dates, or crash (500) on malformed array entries; invalid
// payloads must be rejected before they consume the per-recipient quota.
const server = fs.readFileSync('server.ts', 'utf8');

// Interview link: allowlisted hosts only, root path, bounded interviewId,
// no embedded credentials or fragment.
assert.match(server, /function isAllowedInterviewLink/, 'interview link validator must exist');
assert.match(server, /'smartscout\.online', 'www\.smartscout\.online'/, 'brand hosts must be allowlisted');
assert.match(server, /url\.username \|\| url\.password \|\| url\.hash/, 'credentials/fragment in interview link must be rejected');
assert.match(server, /url\.pathname !== '\/'/, 'interview link path must be the root interview route');
assert.match(server, /searchParams\.get\('interviewId'\)/, 'interview link must carry an interviewId');
assert.doesNotMatch(server, /interviewLink must use HTTPS/, 'any-HTTPS interview link check must not return');

// Validation runs before the per-recipient bucket is consumed.
const invitation = server.slice(server.indexOf("app.post('/api/send-invitation'"));
assert.ok(invitation.indexOf('isAllowedInterviewLink(interviewLink)') < invitation.indexOf('requireRecipientLimit(req, res, candidateEmail)'), 'invitation link must validate before recipient quota');
const report = server.slice(server.indexOf("app.post('/api/send-report'"), server.indexOf("app.post('/api/send-invitation'"));
assert.ok(report.indexOf('parameters and responses must be arrays') < report.indexOf('requireRecipientLimit(req, res, recruiterEmail)'), 'report arrays must validate before recipient quota');

// Scores are clamped to 0-100; null/non-object entries cannot 500 the PDF.
assert.match(server, /Math\.min\(100, Math\.max\(0, Math\.round\(n\)\)\)/, 'scores must clamp to 0-100');
assert.doesNotMatch(server, /Number\(overallScore\) \|\| 0/, 'raw overallScore must not reach subject/PDF');
assert.match(server, /typeof p === 'object'\) \? p : \{\}/, 'parameter entries must be object-guarded');
assert.match(server, /typeof r === 'object'\) \? r : \{\}/, 'response entries must be object-guarded');

// Scheduled time is bounded; free-text fields must actually be strings.
assert.match(server, /366 \* 24 \* 60 \* 60_000/, 'scheduledAt must be bounded to a sane window');
assert.match(server, /typeof jd !== 'string'/, 'jd attachment must be a string');
assert.match(server, /typeof emailBody !== 'string'/, 'emailBody must be a string');

// Client-supplied request ids are reflected in a header and logs: bound them.
assert.match(server, /\^\[A-Za-z0-9\._:-\]\{1,128\}\$/, 'x-request-id must be charset/length bounded');

console.log('email-payload-integrity-regression: link allowlist, clamped scores, bounded schedule, safe request-id OK');
