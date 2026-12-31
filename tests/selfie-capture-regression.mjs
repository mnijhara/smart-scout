import assert from 'node:assert/strict';
import fs from 'node:fs';

// Candidate identity step: the camera must never outlive the component or a
// superseded request (privacy), and a blank/not-yet-ready frame must never
// be accepted as the verification photo.
const src = fs.readFileSync('components/SelfieCapture.tsx', 'utf8');

// Stale/unmounted getUserMedia resolutions stop their tracks immediately.
assert.match(src, /requestIdRef/, 'camera requests must be generation-guarded');
assert.match(src, /requestId !== requestIdRef\.current/, 'stale camera resolution must be detected');
assert.match(src, /stream\.getTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\)/, 'stale stream tracks must be stopped');
assert.match(src, /requestIdRef\.current \+= 1;\s*\n\s*stopCamera\(\);/, 'unmount must invalidate pending requests and stop the camera');
// A new request replaces (stops) any previous stream instead of leaking it.
assert.match(src, /const startCamera = useCallback\(async \(\) => \{\s*\n\s*const requestId = \+\+requestIdRef\.current;\s*\n\s*stopCamera\(\);/, 'starting the camera must stop the previous stream first');

// Capture only from a ready video with real dimensions — no blank fallback.
assert.doesNotMatch(src, /videoWidth \|\| 640/, 'blank-frame dimension fallback must not return');
assert.match(src, /video\.readyState < 2 \|\| video\.videoWidth === 0 \|\| video\.videoHeight === 0/, 'capture must validate a ready frame');
assert.match(src, /disabled=\{!cameraReady\}/, 'capture button must stay disabled until the camera is ready');
assert.match(src, /dataUrl\.startsWith\('data:image\/jpeg'\)/, 'captured photo must be validated before acceptance');

// Error/starting states are announced; controls cannot submit a form.
assert.match(src, /role="alert"/, 'camera errors must be announced');
assert.match(src, /role="status"/, 'camera starting state must be announced');
assert.equal((src.match(/type="button"/g) || []).length, 4, 'all selfie controls must be type=button');
assert.match(src, /aria-label="Camera preview for identity verification"/, 'video preview needs an accessible name');

console.log('selfie-capture-regression: camera lifecycle, ready-frame validation and a11y OK');
