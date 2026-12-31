// Regression: .ics calendar downloads must not let untrusted candidate /
// role text inject calendar properties, break RFC 5545 line limits, or
// become path-like download filenames.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildIcsCalendar,
  escapeIcsText,
  foldIcsLine,
  generateICS,
  safeDownloadFilename,
} from '../src/lib/calendarUtils';

// --- Escaping: CRLF injection, separators, backslashes, control chars ---
assert.equal(
  escapeIcsText('Evil\r\nURL:https://phish.example'),
  'Evil\\nURL:https://phish.example',
);
assert.equal(escapeIcsText('a,b;c\\d'), 'a\\,b\\;c\\\\d');
assert.equal(escapeIcsText('a\u0000b\u001fc'), 'abc');
assert.equal(escapeIcsText('line1\nline2\rline3'), 'line1\\nline2\\nline3');

// --- Folding: 75-octet physical lines, lossless unfolding ---
const unfold = (ics: string) => ics.replace(/\r\n /g, '');
for (const sample of [
  'SUMMARY:' + 'x'.repeat(300),
  'SUMMARY:' + 'é'.repeat(120), // 2-byte UTF-8
  'SUMMARY:' + '😀'.repeat(60), // surrogate pairs / 4-byte UTF-8
  'DESCRIPTION:' + 'a\\,b\\;c\\n'.repeat(40), // escape pairs at folds
  'SUMMARY:short',
]) {
  const folded = foldIcsLine(sample);
  for (const physical of folded.split('\r\n')) {
    assert.ok(
      Buffer.byteLength(physical, 'utf8') <= 75,
      `physical line exceeds 75 octets: ${Buffer.byteLength(physical, 'utf8')}`,
    );
  }
  assert.equal(unfold(folded), sample, 'unfolding must restore the logical line');
}

// --- generateICS: injection, method, folding, invalid date ---
const evilName = 'Evil\r\nURL:https://phish.example\r\nATTENDEE:mailto:victim@example.com';
const ics = generateICS(evilName, 'recruiter@example.com', new Date('2026-01-15T10:00:00Z'));
assert.ok(!/^URL:/m.test(ics), 'injected URL property must not appear');
assert.ok(!/^ATTENDEE:/m.test(ics), 'injected ATTENDEE property must not appear');
assert.ok(ics.includes('METHOD:PUBLISH'), 'no ORGANIZER/ATTENDEE => PUBLISH, not REQUEST');
assert.ok(!ics.includes('METHOD:REQUEST'));
assert.ok(ics.endsWith('\r\n'), 'calendar must end with CRLF');
for (const physical of ics.split('\r\n')) {
  assert.ok(Buffer.byteLength(physical, 'utf8') <= 75, 'generateICS line exceeds 75 octets');
}
assert.ok(unfold(ics).includes('SUMMARY:Technical Interview: Evil\\nURL:'));

const longIcs = generateICS('N'.repeat(200), 'r@example.com', new Date('2026-01-15T10:00:00Z'));
for (const physical of longIcs.split('\r\n')) {
  assert.ok(Buffer.byteLength(physical, 'utf8') <= 75, 'long-name line exceeds 75 octets');
}
assert.throws(() => generateICS('A', 'r@example.com', new Date(NaN)), /valid interview date/);
assert.ok(generateICS('', 'r@example.com', new Date()).includes('SUMMARY:Technical Interview: Candidate'));

// --- buildIcsCalendar folds and terminates ---
const built = buildIcsCalendar(['BEGIN:VCALENDAR', 'SUMMARY:' + 'y'.repeat(200), 'END:VCALENDAR']);
assert.ok(built.endsWith('END:VCALENDAR\r\n'));
assert.equal(unfold(built), 'BEGIN:VCALENDAR\r\nSUMMARY:' + 'y'.repeat(200) + '\r\nEND:VCALENDAR\r\n');

// --- Filenames: no paths, controls, leading dots; unicode kept; bounded ---
assert.equal(safeDownloadFilename('../../etc/passwd'), 'etc_passwd');
assert.equal(safeDownloadFilename('..\\..\\evil'), 'evil');
assert.equal(safeDownloadFilename('Asha Verma'), 'Asha_Verma');
assert.equal(safeDownloadFilename(''), 'download');
assert.equal(safeDownloadFilename('...'), 'download');
assert.ok(safeDownloadFilename('x'.repeat(300)).length <= 80);
assert.ok(!/[/\\:*?"<>|\u0000-\u001f]/.test(safeDownloadFilename('a/b\\c:d*e?f"g<h>i|j')));
assert.equal(safeDownloadFilename('अशा वर्मा'), 'अशा_वर्मा');

// --- Wiring: both download sites use the shared helpers ---
const hiring = fs.readFileSync('components/HiringLifecycleRelease.tsx', 'utf8');
assert.match(hiring, /from'\.\.\/src\/lib\/calendarUtils'/);
assert.match(hiring, /SUMMARY:\$\{escapeIcsText\(/);
assert.match(hiring, /DESCRIPTION:\$\{escapeIcsText\(/);
assert.match(hiring, /buildIcsCalendar\(\[/);
assert.match(hiring, /safeDownloadFilename\(`SmartScout_Interview_/);
assert.match(hiring, /encodeURIComponent\(String\(interviewId/);
assert.doesNotMatch(hiring, /SUMMARY:Smart Scout Structured Interview: \$\{candName\}/);
assert.doesNotMatch(hiring, /'METHOD:REQUEST'/);
assert.match(hiring, /Choose a valid interview date and time/);

const scheduler = fs.readFileSync('components/InterviewScheduler.tsx', 'utf8');
assert.match(scheduler, /safeDownloadFilename\(`\$\{activeName\}_Interview`\)/);

const utils = fs.readFileSync('src/lib/calendarUtils.ts', 'utf8');
assert.doesNotMatch(utils, /METHOD:REQUEST/);
assert.match(utils, /link\.download = safeDownloadFilename\(baseName\)/);

console.log('ICS calendar integrity regression checks passed.');
