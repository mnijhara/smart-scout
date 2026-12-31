import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync('server.ts', 'utf8');

assert.match(source, /Content-Security-Policy/);
assert.match(source, /default-src 'self'/);
assert.match(source, /script-src 'self'/);
assert.match(source, /frame-ancestors 'self'/);
assert.match(source, /base-uri 'self'/);
assert.match(source, /form-action 'self'/);
assert.match(source, /connect-src 'self' https:\/\/identitytoolkit\.googleapis\.com/);
// The policy must not break the app's own features: Firebase Auth loads the
// gapi script and an authDomain iframe for Google sign-in, the credits
// listener talks to Firestore, TTS playback uses data: audio, and the
// self-hosted PDF.js worker needs worker-src 'self'.
assert.match(source, /script-src 'self' https:\/\/apis\.google\.com/);
assert.match(source, /frame-src https:\/\/gen-lang-client-0431516636\.firebaseapp\.com/);
assert.match(source, /connect-src[^;]*https:\/\/firestore\.googleapis\.com/);
assert.match(source, /media-src 'self' data: blob:/);
assert.match(source, /worker-src 'self' blob:/);
assert.match(source, /object-src 'none'/);
const geminiService = fs.readFileSync('services/geminiService.ts', 'utf8');
assert.doesNotMatch(geminiService, /unpkg\.com/, 'PDF.js worker must be self-hosted, not loaded from a CDN');
assert.match(geminiService, /pdfjs-dist\/build\/pdf\.worker\.min\.mjs\?url/, 'PDF.js worker must come from the installed pdfjs-dist');

console.log('Content-Security-Policy contract: OK');
