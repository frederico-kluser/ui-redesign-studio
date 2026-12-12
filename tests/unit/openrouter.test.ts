import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  BudgetTracker,
  OpenRouterError,
  apiKeyFromEnv,
  estimateBatchCost,
  generateImage,
  getImageEndpoints,
  getKeyInfo,
} from '../../scripts/lib/openrouter.ts';

const pngB64 = async (): Promise<string> => {
  const buffer = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#223344' } }).png().toBuffer();
  return buffer.toString('base64');
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const cfg = (fetchImpl: typeof fetch) => ({ apiKey: 'sk-test', fetchImpl });

test('cost estimate includes image, prompt and thinking tokens', () => {
  const estimate = estimateBatchCost({ screens: 6, variantsPerScreen: 3, resolution: '2K' });
  assert.equal(estimate.images, 18);
  assert.ok(estimate.totalMin < estimate.total);
  assert.ok(estimate.total < estimate.totalMax);
  assert.ok(estimate.total > 0.8 && estimate.total < 1.4, `unexpected total ${estimate.total}`);
  assert.ok(estimate.thinkingCost > 0);
  assert.throws(() => estimateBatchCost({ screens: 1, resolution: '64K' }), /unknown resolution/);
});

test('budget tracker refuses to exceed the cap and settles reservations', () => {
  const budget = new BudgetTracker(0.1);
  budget.reserve(0.05);
  assert.throws(() => budget.reserve(0.06), (error: unknown) => {
    assert.ok(error instanceof OpenRouterError);
    assert.equal(error.code, 4);
    return true;
  });
  budget.settle(0.04, 0.05);
  assert.equal(budget.spent, 0.04);
  assert.equal(budget.reserved, 0);
});

test('generateImage returns a decoded image with usage and sniffed format', async () => {
  const b64 = await pngB64();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return jsonResponse({
      data: [{ b64_json: b64, media_type: 'image/png' }],
      usage: { cost: 0.0391, prompt_tokens: 1132, completion_tokens: 1626, completion_tokens_details: { image_tokens: 1120, reasoning_tokens: 506 } },
      model: 'google/gemini-nano-banana-3',
      provider: 'google-ai-studio',
    });
  }) as unknown as typeof fetch;
  const result = await generateImage(cfg(fetchImpl), {
    model: 'google/gemini-nano-banana-3',
    prompt: 'restyle',
    inputReferences: ['data:image/png;base64,AAAA'],
  });
  assert.equal(calls, 1);
  assert.equal(result.image.format, 'png');
  assert.equal(result.image.info.width, 16);
  assert.equal(result.usage.cost, 0.0391);
  assert.equal(result.usage.imageTokens, 1120);
  assert.equal(result.provider, 'google-ai-studio');
  assert.equal(result.attempts, 1);
});

test('429 is retried after Retry-After and succeeds', async () => {
  const b64 = await pngB64();
  let calls = 0;
  const retries: number[] = [];
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: { message: 'rate limited', error_type: 'rate_limit' } }, 429, { 'retry-after': '0' });
    return jsonResponse({ data: [{ b64_json: b64 }], usage: { cost: 0.01 } });
  }) as unknown as typeof fetch;
  const result = await generateImage(cfg(fetchImpl), {
    model: 'm',
    prompt: 'p',
    inputReferences: [],
    maxAttempts: 3,
    onRetry: (info) => retries.push(info.attempt),
  });
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.deepEqual(retries, [1]);
});

test('402 with openrouter_credits aborts immediately with exit code 4', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return jsonResponse({ error: { message: 'insufficient credits', metadata: { limit_source: 'openrouter_credits' } } }, 402);
  }) as unknown as typeof fetch;
  await assert.rejects(
    generateImage(cfg(fetchImpl), { model: 'm', prompt: 'p', inputReferences: [], maxAttempts: 3 }),
    (error: unknown) => {
      assert.ok(error instanceof OpenRouterError);
      assert.equal(error.code, 4);
      assert.equal(error.limitSource, 'openrouter_credits');
      return true;
    },
  );
  assert.equal(calls, 1, 'credit exhaustion must not be retried');
});

test('402 in-flight budget is retried', async () => {
  const b64 = await pngB64();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse({ error: { message: 'in flight', metadata: { limit_source: 'openrouter_in_flight_budget' } } }, 402, { 'retry-after': '0' });
    }
    return jsonResponse({ data: [{ b64_json: b64 }] });
  }) as unknown as typeof fetch;
  const result = await generateImage(cfg(fetchImpl), { model: 'm', prompt: 'p', inputReferences: [], maxAttempts: 2 });
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
});

test('403 openrouter_key_limit is a budget error, not a retry', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return jsonResponse({ error: { message: 'key limit', metadata: { limit_source: 'openrouter_key_limit' } } }, 403);
  }) as unknown as typeof fetch;
  await assert.rejects(generateImage(cfg(fetchImpl), { model: 'm', prompt: 'p', inputReferences: [] }), (error: unknown) => {
    assert.ok(error instanceof OpenRouterError);
    assert.equal(error.code, 4);
    return true;
  });
  assert.equal(calls, 1);
});

test('key info and endpoint discovery parse the documented shapes', async () => {
  const fetchImpl = (async (url: string) => {
    if (url.endsWith('/key')) {
      return jsonResponse({ data: { label: 'my-key', usage: 1.25, limit: null, limit_remaining: null, is_free_tier: false } });
    }
    return jsonResponse({
      data: {
        endpoints: [
          { tag: 'google-ai-studio', provider_name: 'Google AI Studio', supported_parameters: ['resolution', 'aspect_ratio', 'input_references'], pricing: { image_output: '0.00003' }, latency_last_30m: { p50: 13.95 } },
        ],
      },
    });
  }) as unknown as typeof fetch;
  const key = await getKeyInfo(cfg(fetchImpl));
  assert.equal(key.label, 'my-key');
  assert.equal(key.limitRemaining, null);
  const endpoints = await getImageEndpoints(cfg(fetchImpl), 'google/gemini-nano-banana-3');
  assert.equal(endpoints.endpoints.length, 1);
  assert.deepEqual(endpoints.endpoints[0]?.supportedParameters, ['resolution', 'aspect_ratio', 'input_references']);
  assert.equal(endpoints.endpoints[0]?.latency, 13.95);
});

test('missing API key fails with a usage error and a hint', () => {
  assert.throws(
    () => apiKeyFromEnv({}),
    (error: unknown) => {
      assert.equal((error as { code: number }).code, 2);
      assert.match((error as Error).message, /OPENROUTER_API_KEY/);
      return true;
    },
  );
});
