import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GeminiAiService } from '../src/analytics/gemini-ai.service';

test('Gemini 3.5 Flash-Lite request omits unsupported sampling parameters', async () => {
  const previousApiKey = process.env['GEMINI_API_KEY'];
  const previousModel = process.env['GEMINI_MODEL'];
  const previousFetch = globalThis.fetch;
  process.env['GEMINI_API_KEY'] = 'test-key';
  process.env['GEMINI_MODEL'] = 'gemini-3.5-flash-lite';

  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'report text' }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const result = await new GeminiAiService().generateGeminiText('Test prompt');

    assert.equal(result, 'report text');
    assert.deepEqual(requestBody?.['generationConfig'], { maxOutputTokens: 350 });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousApiKey === undefined) delete process.env['GEMINI_API_KEY'];
    else process.env['GEMINI_API_KEY'] = previousApiKey;
    if (previousModel === undefined) delete process.env['GEMINI_MODEL'];
    else process.env['GEMINI_MODEL'] = previousModel;
  }
});
