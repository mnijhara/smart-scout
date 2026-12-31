import assert from 'node:assert/strict';
import fs from 'node:fs';

const entry = fs.readFileSync('index.tsx', 'utf8');
const server = fs.readFileSync('server.ts', 'utf8');
const viteConfig = fs.readFileSync('vite.config.ts', 'utf8');

// The landing page is the only eager view: workspace, legacy app, Firebase
// auth gate and JD import must be lazy so marketing visitors do not download
// the whole product (Firebase, GenAI, PDF/DOCX parsers) up front.
assert.match(entry, /import LandingPageRelease from '\.\/components\/LandingPageRelease'/, 'landing page stays eager');
for (const [name, path] of [
  ['App', './App'],
  ['HiringLifecycleRelease', './components/HiringLifecycleRelease'],
  ['JDImportBridge', './components/JDImportBridge'],
  ['AuthGateRelease', './components/AuthGateRelease'],
]) {
  assert.match(
    entry,
    new RegExp(`const ${name} = React\\.lazy\\(\\(\\) => import\\('${path.replace(/[./]/g, '\\$&')}'\\)\\)`),
    `${name} must be loaded with React.lazy`,
  );
  assert.doesNotMatch(
    entry,
    new RegExp(`^import ${name} from`, 'm'),
    `${name} must not be statically imported by the entry`,
  );
}
assert.match(entry, /<React\.Suspense fallback=\{<RouteLoading \/>\}>/, 'lazy routes need a loading fallback');
assert.match(entry, /class RouteErrorBoundary/, 'a failed lazy chunk must offer recovery, not a blank page');
assert.match(entry, /window\.location\.reload\(\)/, 'chunk-load failure recovery reloads for the current shell');

// Candidate interview invitations link to /?interviewId=…; that must reach
// the interview (App), not the marketing landing page.
assert.match(entry, /searchParams\.get\('interviewId'\)/, 'interviewId search param must be honoured');
assert.match(entry, /hashParams\.get\('interviewId'\)/, 'interviewId hash param must be honoured');
assert.match(entry, /path === '\/old' \|\| hasInterviewLink\(\)/, 'interview links must render App');
assert.match(entry, /path === '\/hire'/, 'workspace route must remain /hire');

// API responses carry candidate/workspace data and must never be cached;
// Vite's content-hashed assets are immutable and cacheable for a year.
assert.match(server, /app\.use\('\/api', \(_req, res, next\) => \{ res\.setHeader\('Cache-Control', 'no-store'\); next\(\); \}\)/, 'API responses must be no-store');
assert.match(server, /'Cache-Control', 'public, max-age=31536000, immutable'/, 'hashed assets must be immutable');
assert.match(server, /filePath\.includes\(`\$\{path\.sep\}assets\$\{path\.sep\}`\)/, 'immutable caching applies only under dist/assets');

// Heavy route-only libraries must not be pinned to named vendor chunks:
// Rollup placed shared helpers in the PDF-export chunk, dragging it into
// the landing page preload list even after route-level lazy loading.
for (const chunk of ['vendor-firebase', 'vendor-genai', 'vendor-pdf-export', 'vendor-doc-parsers']) {
  assert.doesNotMatch(viteConfig, new RegExp(`return '${chunk}'`), `${chunk} must follow lazy route chunks`);
}
assert.match(viteConfig, /return 'vendor-react'/, 'shared React chunk stays pinned');
assert.match(viteConfig, /return 'vendor-icons'/, 'shared icon chunk stays pinned');

console.log('Landing code-split and cache contract: OK');
