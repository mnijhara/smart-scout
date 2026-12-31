import assert from 'node:assert/strict';
import fs from 'node:fs';

// Copy buttons must never claim success when the clipboard write failed
// (insecure context, denied permission, unfocused document), and new-tab
// opens must not hand the destination a window.opener handle.
const read = (p) => fs.readFileSync(p, 'utf8');

const helper = read('utils/clipboard.ts');
assert.match(helper, /await navigator\.clipboard\.writeText\(text\);\s*\n\s*return true;/, 'helper returns true only after a resolved write');
assert.match(helper, /document\.execCommand\('copy'\)/, 'helper keeps a legacy fallback');
assert.match(helper, /catch \{\s*\n\s*return false;/, 'helper reports failure instead of throwing');

for (const file of [
  'components/OutreachModal.tsx',
  'components/PostingAssistantModal.tsx',
  'components/SourcingAssistant.tsx',
  'components/InterviewScheduler.tsx',
  'components/HiringLifecycleRelease.tsx',
]) {
  const src = read(file);
  assert.doesNotMatch(src, /navigator\.clipboard/, `${file} must copy via utils/clipboard`);
  assert.match(src, /copyText\(/, `${file} must use copyText`);
  for (const m of src.matchAll(/window\.open\([^)]*\)/g)) {
    assert.match(m[0], /noopener/, `${file} window.open must pass noopener: ${m[0].slice(0, 80)}`);
  }
}

// Failure is surfaced to the user, not swallowed.
assert.match(read('components/OutreachModal.tsx'), /Copy failed/, 'outreach copy failure is shown');
assert.match(read('components/PostingAssistantModal.tsx'), /Copy failed/, 'posting copy failure is shown');
assert.match(read('components/SourcingAssistant.tsx'), /role="status"/, 'sourcing copy result is announced');
assert.match(read('components/InterviewScheduler.tsx'), /ok \? 'Link copied/, 'interview link copy is conditional on success');
assert.match(read('components/HiringLifecycleRelease.tsx'), /setOutreachCopied\(ok\)/, 'outreach copied state follows the real result');

console.log('clipboard-honesty-regression: honest copy feedback + noopener opens OK');
