import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderSafeMarkdown, safeExternalUrl } from '../utils/safeMarkdown';

// AI/candidate markdown must never inject raw HTML or dangerous-scheme
// links into the recruiter's session; normal markdown must still render.
const attacks = [
  'hi <img src=x onerror=alert(1)>',
  '<script>alert(1)</script>',
  '<iframe src="https://evil.example"></iframe>',
  '[click](javascript:alert(1))',
  '[click](JaVaScRiPt:alert(1))',
  '[click](java&#115;cript:alert(1))',
  '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '[click](//evil.example/phish)',
  '![x](javascript:alert(1))',
  '![x](data:image/svg+xml,<svg onload=alert(1)>)',
  '<a href="javascript:alert(1)">raw</a>',
];
for (const payload of attacks) {
  const html = renderSafeMarkdown(payload);
  assert.doesNotMatch(html, /<script|<iframe|<img[^>]+onerror|href="javascript:|href="data:|src="javascript:|src="data:|href="\/\/evil\.example/i, `payload must be inert: ${payload} -> ${html}`);
}

const benign = renderSafeMarkdown('# Title\n\n- **bold** item\n- [profile](https://www.linkedin.com/in/example)\n- [mail](mailto:a@example.com)\n- [home](/hire)');
assert.match(benign, /<h1>Title<\/h1>/, 'headings render');
assert.match(benign, /<strong>bold<\/strong>/, 'emphasis renders');
assert.match(benign, /href="https:\/\/www\.linkedin\.com\/in\/example" target="_blank" rel="noopener noreferrer"/, 'external links get noopener');
assert.match(benign, /href="mailto:a@example\.com"/, 'mailto links render');
assert.match(benign, /href="\/hire"/, 'relative links render');
assert.equal(renderSafeMarkdown(null), '', 'non-string input is empty');
assert.equal(renderSafeMarkdown(42), '', 'numeric input is empty');

// Candidate profile URLs come from extension/AI data: http(s) only.
assert.equal(safeExternalUrl('https://www.linkedin.com/in/example'), 'https://www.linkedin.com/in/example');
assert.equal(safeExternalUrl('javascript:alert(1)'), null);
assert.equal(safeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
assert.equal(safeExternalUrl('https://user:pass@evil.example/'), null);
assert.equal(safeExternalUrl('//evil.example'), null);
assert.equal(safeExternalUrl(undefined), null);

// Both dangerouslySetInnerHTML sinks must go through the safe renderer,
// and the live hiring view must not link raw profileUrl values.
for (const file of ['components/ChatInterface.tsx', 'components/AnalysisDashboard.tsx']) {
  const src = fs.readFileSync(file, 'utf8');
  assert.match(src, /renderSafeMarkdown\(/, `${file} must use renderSafeMarkdown`);
  assert.doesNotMatch(src, /marked\.parse\(/, `${file} must not render raw marked output`);
}
const hiring = fs.readFileSync('components/HiringLifecycleRelease.tsx', 'utf8');
assert.match(hiring, /safeExternalUrl\(c\.profileUrl\)/, 'profile links must be scheme-checked');
assert.doesNotMatch(hiring, /href=\{c\.profileUrl\}/, 'raw profileUrl must not be an href');

console.log('markdown-xss-regression: raw HTML escaped, dangerous schemes dropped, benign markdown intact');
