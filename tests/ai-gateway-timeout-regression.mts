// Regression: AI provider calls must time out and must not leak raw
// SyntaxError/network errors when a provider hangs or returns non-JSON.
import assert from 'node:assert';
import { generateAI } from '../services/recruiting/aiGateway';

const realFetch = globalThis.fetch;
try {
  // 1. Hung provider aborts at the deadline with a plain message.
  globalThis.fetch = ((_url: any, init: any) => new Promise((_res, rej) => {
    init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  })) as any;
  await assert.rejects(
    generateAI({ provider: 'openai', apiKey: 'test-key', prompt: 'hi', timeoutMs: 1000 }),
    /OpenAI request timed out after 1s\. Please retry\./,
  );

  // 2. Non-JSON 502 gateway page -> plain provider error, no SyntaxError.
  globalThis.fetch = (async () => new Response('<html>Bad Gateway</html>', { status: 502 })) as any;
  await assert.rejects(
    generateAI({ provider: 'anthropic', apiKey: 'test-key', prompt: 'hi' }),
    /Anthropic request failed \(502\)\. Please retry\./,
  );

  // 3. Non-JSON 200 -> unreadable-response error.
  globalThis.fetch = (async () => new Response('not json', { status: 200 })) as any;
  await assert.rejects(
    generateAI({ provider: 'gemini', apiKey: 'test-key', prompt: 'hi' }),
    /Gemini returned an unreadable response\. Please retry\./,
  );

  // 4. Network failure -> plain unreachable error, no key/URL leakage.
  globalThis.fetch = (async () => { throw new TypeError('fetch failed: secret-host'); }) as any;
  await assert.rejects(
    generateAI({ provider: 'openai', apiKey: 'test-key', prompt: 'hi' }),
    (e: any) => /OpenAI could not be reached/.test(e.message) && !e.message.includes('secret-host') && !e.message.includes('test-key'),
  );

  // 5. Happy path unchanged; signal is passed to fetch.
  let sawSignal = false;
  globalThis.fetch = (async (_url: any, init: any) => {
    sawSignal = init.signal instanceof AbortSignal;
    return new Response(JSON.stringify({ choices: [{ message: { content: ' hello ' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as any;
  const ok = await generateAI({ provider: 'openai', apiKey: 'test-key', prompt: 'hi' });
  assert.equal(ok.text, 'hello');
  assert.equal(sawSignal, true);

  // 6. JSON provider error message preserved.
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status: 429 })) as any;
  await assert.rejects(generateAI({ provider: 'openai', apiKey: 'test-key', prompt: 'hi' }), /quota exceeded/);

  console.log('ai-gateway-timeout-regression: PASS (6 cases)');
} finally {
  globalThis.fetch = realFetch;
}
