/**
 * OpenRouter Images client for Nano Banana 3.
 *
 * Hard-won constraints baked in:
 *  - n is always 1 (providers reject >1); variation comes from three prompts;
 *  - seed / temperature / top_p are never sent (the model errors on them);
 *  - binary format comes from magic bytes, never from a possibly missing
 *    media_type;
 *  - 402 is classified by error.metadata.limit_source: only the in-flight
 *    budget is retryable, key/credit exhaustion aborts the batch;
 *  - 429/502 honour Retry-After with exponential backoff + jitter;
 *  - provider.data_collection = "deny" is always sent.
 */

import { EXIT, StudioError } from './cli.ts';
import { backoffDelay, parseRetryAfter, sleep } from './pool.ts';
import { probeImage, sniffImageFormat, type ImageInfo } from './image.ts';

export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_MODEL = 'google/gemini-nano-banana-3';
export const DEFAULT_RESOLUTION = '2K';
export const DEFAULT_FALLBACK_MODEL = 'google/gemini-nano-banana-2.1';

export interface OpenRouterOptions {
  apiKey: string;
  baseUrl?: string;
  referer?: string;
  title?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface KeyInfo {
  label?: string;
  usage?: number;
  limit?: number | null;
  limitRemaining?: number | null;
  isFreeTier?: boolean;
  raw: unknown;
}

export interface ModelEndpoint {
  tag: string;
  providerName?: string;
  supportedParameters: string[];
  pricing?: Record<string, unknown>;
  throughput?: number;
  latency?: number;
  contextLength?: number;
}

export interface EndpointsInfo {
  model: string;
  endpoints: ModelEndpoint[];
  raw: unknown;
}

export interface ImageOutput {
  buffer: Buffer;
  mime: string;
  format: string;
  info: ImageInfo;
}

export interface UsageInfo {
  cost?: number;
  promptTokens?: number;
  completionTokens?: number;
  imageTokens?: number;
  reasoningTokens?: number;
}

export interface GenerateRequest {
  model: string;
  prompt: string;
  resolution?: string;
  aspectRatio?: string;
  responseFormat?: 'b64_json' | 'url';
  /** `resolution` (guide) or `size` fallback — the caller picks what the model advertises */
  size?: string;
  outputFormat?: 'png' | 'jpeg' | 'webp';
  background?: 'auto' | 'transparent' | 'opaque';
  inputReferences: string[];
  provider?: Record<string, unknown>;
  timeoutMs?: number;
  maxAttempts?: number;
  onRetry?: (info: { attempt: number; delayMs: number; status: number; reason: string }) => void;
}

export interface GenerateResult {
  image: ImageOutput;
  usage: UsageInfo;
  model: string;
  provider?: string;
  attempts: number;
  latencyMs: number;
  requestId?: string;
  raw: unknown;
}

export interface OpenRouterErrorOptions {
  status?: number;
  errorType?: string;
  retryable?: boolean;
  limitSource?: string;
  retryAfterMs?: number;
  code?: (typeof EXIT)[keyof typeof EXIT];
  hint?: string;
  raw?: unknown;
}

export class OpenRouterError extends StudioError {
  readonly status?: number;
  readonly errorType?: string;
  readonly retryable: boolean;
  readonly limitSource?: string;
  readonly retryAfterMs?: number;
  readonly raw?: unknown;

  constructor(message: string, options: OpenRouterErrorOptions = {}) {
    super(message, { code: options.code ?? EXIT.FAIL, hint: options.hint });
    this.name = 'OpenRouterError';
    this.status = options.status;
    this.errorType = options.errorType;
    this.retryable = options.retryable ?? false;
    this.limitSource = options.limitSource;
    this.retryAfterMs = options.retryAfterMs;
    this.raw = options.raw;
  }
}

function authHeaders(options: OpenRouterOptions): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
    'Content-Type': 'application/json',
    'X-OpenRouter-Title': options.title ?? 'ui-redesign-studio',
    'HTTP-Referer': options.referer ?? 'https://github.com/ui-redesign-studio',
  };
  return headers;
}

interface JsonResponse {
  status: number;
  headers: Headers;
  body: unknown;
  text: string;
}

async function requestJson(
  url: string,
  init: RequestInit,
  options: OpenRouterOptions,
  timeoutMs: number,
): Promise<JsonResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, headers: { ...authHeaders(options), ...(init.headers as Record<string, string> | undefined) }, signal: controller.signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const aborted = controller.signal.aborted;
    throw new OpenRouterError(aborted ? `request to ${url} timed out after ${timeoutMs}ms` : `network error calling ${url}: ${message}`, {
      retryable: true,
      hint: 'check connectivity / proxy settings and retry; the on-disk checkpoint is preserved',
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: response.status, headers: response.headers, body, text };
}

function errorPayload(body: unknown): { message: string; type?: string; metadata?: Record<string, unknown> } {
  if (!body || typeof body !== 'object') return { message: '' };
  const error = (body as Record<string, unknown>).error;
  if (!error || typeof error !== 'object') return { message: '' };
  const e = error as Record<string, unknown>;
  const metadata = typeof e.metadata === 'object' && e.metadata ? (e.metadata as Record<string, unknown>) : undefined;
  return {
    message: typeof e.message === 'string' ? e.message : '',
    ...(typeof e.error_type === 'string' ? { type: e.error_type } : typeof e.type === 'string' ? { type: e.type } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function classifyHttpError(response: JsonResponse): OpenRouterError {
  const { status, body, headers } = response;
  const payload = errorPayload(body);
  const retryAfterMs = parseRetryAfter(headers.get('retry-after'));
  const limitSource = typeof payload.metadata?.limit_source === 'string' ? payload.metadata.limit_source : undefined;
  const message = payload.message || response.text.slice(0, 500) || `HTTP ${status}`;
  const base = { status, errorType: payload.type, raw: body };

  if (status === 401) {
    return new OpenRouterError(`OpenRouter rejected the API key: ${message}`, {
      ...base,
      hint: 'set a valid OPENROUTER_API_KEY (https://openrouter.ai/keys)',
    });
  }
  if (status === 402) {
    if (limitSource === 'openrouter_in_flight_budget') {
      return new OpenRouterError(`in-flight budget exhausted: ${message}`, {
        ...base,
        retryable: true,
        limitSource,
        retryAfterMs,
        code: EXIT.BUDGET,
        hint: 'the generator will retry with lower concurrency after Retry-After',
      });
    }
    return new OpenRouterError(`insufficient credits (limit_source: ${limitSource ?? 'unknown'}): ${message}`, {
      ...base,
      code: EXIT.BUDGET,
      limitSource,
      hint: 'add credits at https://openrouter.ai/settings/credits or lower --max-budget-usd',
    });
  }
  if (status === 403 && limitSource) {
    return new OpenRouterError(`budget/permission block (${limitSource}): ${message}`, {
      ...base,
      code: EXIT.BUDGET,
      limitSource,
      hint: 'openrouter_key_limit means the per-key cap; raise it at https://openrouter.ai/settings/keys or use another key',
    });
  }
  if (status === 403) {
    return new OpenRouterError(`OpenRouter refused the request (403): ${message}`, { ...base, hint: 'check key permissions / provider privacy settings' });
  }
  if (status === 404) {
    return new OpenRouterError(`model or endpoint not found (404): ${message}`, {
      ...base,
      hint: 'pass --model with a slug that has image output, e.g. google/gemini-nano-banana-2.1',
    });
  }
  if (status === 413) {
    return new OpenRouterError(`payload too large (413): ${message}`, {
      ...base,
      hint: 'lower --max-edge or --res (the normalizer already caps references at 2048px WebP)',
    });
  }
  if (status === 400 || status === 422) {
    const imageType = payload.message.match(/image_(too_large|too_small)|unsupported_image_format|invalid_image/i)?.[0];
    return new OpenRouterError(`request rejected (${status}): ${message}`, {
      ...base,
      hint: imageType
        ? `the model rejected the input image (${imageType}); keep references <=2048px WebP and re-run`
        : 'the model may not support one of the parameters; run check-env.ts to list supported parameters',
    });
  }
  if (status === 429) {
    return new OpenRouterError(`rate limited (429): ${message}`, { ...base, retryable: true, retryAfterMs, hint: 'retrying with exponential backoff' });
  }
  if (status >= 500) {
    return new OpenRouterError(`upstream failure (${status}): ${message}`, { ...base, retryable: true, retryAfterMs, hint: 'upstream failures are not billed; retrying' });
  }
  return new OpenRouterError(`unexpected HTTP ${status}: ${message}`, { ...base });
}

export async function getKeyInfo(options: OpenRouterOptions): Promise<KeyInfo> {
  const base = options.baseUrl ?? DEFAULT_BASE_URL;
  const response = await requestJson(`${base}/key`, { method: 'GET' }, options, 20_000);
  if (response.status !== 200) throw classifyHttpError(response);
  const data = ((response.body as Record<string, unknown>)?.data ?? {}) as Record<string, unknown>;
  return {
    ...(typeof data.label === 'string' ? { label: data.label } : {}),
    ...(typeof data.usage === 'number' ? { usage: data.usage } : {}),
    ...(data.limit === null || typeof data.limit === 'number' ? { limit: data.limit as number | null } : {}),
    ...(data.limit_remaining === null || typeof data.limit_remaining === 'number'
      ? { limitRemaining: data.limit_remaining as number | null }
      : {}),
    ...(typeof data.is_free_tier === 'boolean' ? { isFreeTier: data.is_free_tier } : {}),
    raw: response.body,
  };
}

export async function getImageEndpoints(options: OpenRouterOptions, model: string): Promise<EndpointsInfo> {
  const base = options.baseUrl ?? DEFAULT_BASE_URL;
  const attempts = [`${base}/images/models/${model}/endpoints`, `${base}/models/${model}/endpoints`];
  let last: OpenRouterError | undefined;
  for (const url of attempts) {
    try {
      const response = await requestJson(url, { method: 'GET' }, options, 30_000);
      if (response.status !== 200) {
        last = classifyHttpError(response);
        continue;
      }
      // Observed shapes (2026-12-12):
      //  /images/models/{slug}/endpoints → { id, endpoints: [...] }  with
      //    supported_parameters as an OBJECT MAP and provider_tag/provider_slug;
      //  /models/{slug}/endpoints → { data: { endpoints: [...] } } with
      //    supported_parameters as an ARRAY and tag.
      const body = (response.body ?? {}) as Record<string, unknown>;
      const data = (typeof body.data === 'object' && body.data ? (body.data as Record<string, unknown>) : body);
      const endpointList = Array.isArray(data.endpoints) ? (data.endpoints as Record<string, unknown>[]) : [];
      return {
        model,
        endpoints: endpointList.map((endpoint) => {
          const rawParams = endpoint.supported_parameters;
          const supportedParameters = Array.isArray(rawParams)
            ? rawParams.filter((param): param is string => typeof param === 'string')
            : rawParams && typeof rawParams === 'object'
              ? Object.keys(rawParams as Record<string, unknown>)
              : [];
          const tag =
            (typeof endpoint.tag === 'string' && endpoint.tag) ||
            (typeof endpoint.provider_tag === 'string' && endpoint.provider_tag) ||
            (typeof endpoint.provider_slug === 'string' && endpoint.provider_slug) ||
            'unknown';
          const pricing = endpoint.pricing;
          return {
            tag,
            ...(typeof endpoint.provider_name === 'string' ? { providerName: endpoint.provider_name } : {}),
            supportedParameters,
            ...(pricing && typeof pricing === 'object' && !Array.isArray(pricing)
              ? { pricing: pricing as Record<string, unknown> }
              : Array.isArray(pricing)
                ? { pricing: { output_image: (pricing[0] as Record<string, unknown>)?.cost_usd } as Record<string, unknown> }
                : {}),
          ...(typeof endpoint.throughput_last_30m === 'object' && endpoint.throughput_last_30m
            ? { throughput: Number((endpoint.throughput_last_30m as Record<string, unknown>).p50) }
            : {}),
          ...(typeof endpoint.latency_last_30m === 'object' && endpoint.latency_last_30m
            ? { latency: Number((endpoint.latency_last_30m as Record<string, unknown>).p50) }
            : {}),
          ...(typeof endpoint.context_length === 'number' ? { contextLength: endpoint.context_length } : {}),
          };
        }),
        raw: response.body,
      };
    } catch (error) {
      last = error instanceof OpenRouterError ? error : new OpenRouterError(String(error), { retryable: true });
    }
  }
  throw last ?? new OpenRouterError(`could not discover endpoints for ${model}`);
}

function findFirstString(value: unknown, keys: string[]): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    if (typeof record[key] === 'string') return record[key] as string;
  }
  return undefined;
}

export async function generateImage(options: OpenRouterOptions, request: GenerateRequest): Promise<GenerateResult> {
  const base = options.baseUrl ?? DEFAULT_BASE_URL;
  const started = Date.now();
  const maxAttempts = request.maxAttempts ?? 4;
  const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? 240_000;
  const body: Record<string, unknown> = {
    model: request.model,
    prompt: request.prompt,
    n: 1,
    response_format: request.responseFormat ?? 'b64_json',
    input_references: request.inputReferences.map((url) => ({ type: 'image_url', image_url: { url } })),
    provider: { data_collection: 'deny', ...(request.provider ?? {}) },
  };
  if (request.resolution) body.resolution = request.resolution;
  if (request.size) body.size = request.size;
  if (request.outputFormat) body.output_format = request.outputFormat;
  if (request.background && request.background !== 'auto') body.background = request.background;
  if (request.aspectRatio && request.aspectRatio !== 'auto') body.aspect_ratio = request.aspectRatio;

  let lastError: OpenRouterError | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await requestJson(`${base}/images`, { method: 'POST', body: JSON.stringify(body) }, options, timeoutMs);
      if (response.status !== 200) {
        const error = classifyHttpError(response);
        if (!error.retryable || attempt === maxAttempts) throw error;
        lastError = error;
        const delay = error.retryAfterMs ?? backoffDelay(attempt, { baseMs: 2500 });
        request.onRetry?.({ attempt, delayMs: delay, status: response.status, reason: error.message });
        await sleep(delay);
        continue;
      }
      const payload = response.body as Record<string, unknown>;
      const data = Array.isArray(payload.data) ? (payload.data as Record<string, unknown>[]) : [];
      const first = data[0];
      if (!first) {
        throw new OpenRouterError('OpenRouter returned no image data', {
          raw: response.body,
          hint: 'some image models answer with prose on chat-style endpoints; re-check the model slug and parameters',
        });
      }
      let buffer: Buffer;
      if (typeof first.b64_json === 'string') {
        buffer = Buffer.from(first.b64_json, 'base64');
      } else if (typeof first.url === 'string') {
        const imageResponse = await fetch(first.url);
        if (!imageResponse.ok) {
          throw new OpenRouterError(`could not download generated image (HTTP ${imageResponse.status})`, { retryable: true });
        }
        buffer = Buffer.from(await imageResponse.arrayBuffer());
      } else {
        throw new OpenRouterError('image response contained neither b64_json nor url', { raw: response.body });
      }
      const sniffed = sniffImageFormat(buffer);
      const info = await probeImage(buffer);
      const usageRaw = (payload.usage ?? {}) as Record<string, unknown>;
      const details = (usageRaw.completion_tokens_details ?? {}) as Record<string, unknown>;
      const usage: UsageInfo = {
        ...(typeof usageRaw.cost === 'number' ? { cost: usageRaw.cost } : {}),
        ...(typeof usageRaw.prompt_tokens === 'number' ? { promptTokens: usageRaw.prompt_tokens } : {}),
        ...(typeof usageRaw.completion_tokens === 'number' ? { completionTokens: usageRaw.completion_tokens } : {}),
        ...(typeof details.image_tokens === 'number' ? { imageTokens: details.image_tokens } : {}),
        ...(typeof details.reasoning_tokens === 'number' ? { reasoningTokens: details.reasoning_tokens } : {}),
      };
      return {
        image: {
          buffer,
          mime: typeof first.media_type === 'string' ? first.media_type : sniffed.mime,
          format: sniffed.format === 'unknown' ? info.format : sniffed.format,
          info,
        },
        usage,
        model: typeof payload.model === 'string' ? payload.model : request.model,
        ...(findFirstString(payload, ['provider']) ? { provider: findFirstString(payload, ['provider']) } : {}),
        attempts: attempt,
        latencyMs: Date.now() - started,
        ...(typeof payload.id === 'string' ? { requestId: payload.id } : {}),
        raw: payload,
      };
    } catch (error) {
      const normalized =
        error instanceof OpenRouterError
          ? error
          : new OpenRouterError(error instanceof Error ? error.message : String(error), { retryable: true });
      lastError = normalized;
      if (!normalized.retryable || attempt === maxAttempts) throw normalized;
      const delay = normalized.retryAfterMs ?? backoffDelay(attempt, { baseMs: 2500 });
      request.onRetry?.({ attempt, delayMs: delay, status: normalized.status ?? 0, reason: normalized.message });
      await sleep(delay);
    }
  }
  throw lastError ?? new OpenRouterError('image generation failed after retries');
}

/**
 * Cost model (USD), calibrated against a live 1K edit on 2026-12-12:
 * image tokens 1120 → $0.0336 + prompt 1132 tok → $0.0017 + thinking 506 tok
 * → $0.0038 = $0.0391 billed. Thinking tokens are charged on every call.
 */
export const RESOLUTION_IMAGE_TOKENS: Record<string, number> = {
  '1K': 1120,
  '2K': 1680,
  '4K': 3767,
  '8K': 11340,
};

export const IMAGE_TOKEN_USD = 30 / 1_000_000;
export const INPUT_TOKEN_USD = 1.5 / 1_000_000;
export const THINKING_TOKEN_USD = 7.5 / 1_000_000;
export const TYPICAL_THINKING_TOKENS = 506;
/** Kept for backwards compatibility with older docs/scripts. */
export const RESOLUTION_UNIT_COST: Record<string, number> = {
  '1K': 0.0391,
  '2K': 0.0559,
  '4K': 0.1185,
  '8K': 0.3457,
};

export interface CostEstimate {
  currency: 'USD';
  screens: number;
  variantsPerScreen: number;
  resolution: string;
  images: number;
  imageCost: number;
  inputCost: number;
  thinkingCost: number;
  total: number;
  totalMin: number;
  totalMax: number;
  perScreen: number;
  assumptions: string[];
}

export function estimateBatchCost(input: {
  screens: number;
  variantsPerScreen?: number;
  resolution?: string;
  anchor?: boolean;
  promptTokens?: number;
}): CostEstimate {
  const variants = input.variantsPerScreen ?? 3;
  const resolution = input.resolution ?? DEFAULT_RESOLUTION;
  const imageTokens = RESOLUTION_IMAGE_TOKENS[resolution];
  if (!imageTokens) {
    throw new OpenRouterError(`unknown resolution "${resolution}"`, { hint: `use one of ${Object.keys(RESOLUTION_UNIT_COST).join(', ')}` });
  }
  const images = input.screens * variants;
  const screenshotTokens = 1120;
  const promptTokens = input.promptTokens ?? 900;
  const anchorTokens = input.anchor ? 1120 : 0;
  const inputTokens = screenshotTokens + promptTokens + anchorTokens;
  const inputCost = images * inputTokens * INPUT_TOKEN_USD;
  const imageCost = images * imageTokens * IMAGE_TOKEN_USD;
  const thinkingCost = images * TYPICAL_THINKING_TOKENS * THINKING_TOKEN_USD;
  const total = imageCost + inputCost + thinkingCost;
  return {
    currency: 'USD',
    screens: input.screens,
    variantsPerScreen: variants,
    resolution,
    images,
    imageCost: round(imageCost),
    inputCost: round(inputCost),
    thinkingCost: round(thinkingCost),
    total: round(total),
    // Live 1K generations billed $0.062–$0.064 against a $0.040 midpoint
    // (thinking tokens vary per prompt), so the band is intentionally wide.
    totalMin: round(total * 0.9),
    totalMax: round(total * 1.8),
    perScreen: round(total / Math.max(1, input.screens)),
    assumptions: [
      `${imageTokens} image output tokens per ${resolution} image at $30/M = $${round(imageTokens * IMAGE_TOKEN_USD)}`,
      `input ~1120 tokens per screenshot reference + ~${promptTokens} prompt tokens at $1.50/M`,
      `~${TYPICAL_THINKING_TOKENS} thinking tokens per call at $7.50/M (billed even when not requested)`,
      input.anchor ? 'style anchor rewrites add ~1120 input tokens per call' : 'no style anchor references',
      'synchronous Images API only (Batch API is not used with input references)',
      'range reflects provider variance measured in the wild ($0.036–$0.051 per 1K image)',
    ],
  };
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export class BudgetTracker {
  readonly maxUsd?: number;
  spent = 0;
  reserved = 0;

  constructor(maxUsd?: number) {
    this.maxUsd = maxUsd;
  }

  reserve(estimateUsd: number): void {
    if (this.maxUsd === undefined) return;
    if (this.spent + this.reserved + estimateUsd > this.maxUsd + 1e-9) {
      throw new OpenRouterError(
        `budget guard: ${(this.spent + this.reserved + estimateUsd).toFixed(4)} USD would exceed --max-budget-usd ${this.maxUsd}`,
        {
          code: EXIT.BUDGET,
          hint: 'raise --max-budget-usd, reduce the screen set, or use --mock',
        },
      );
    }
    this.reserved += estimateUsd;
  }

  settle(actualUsd: number | undefined, estimateUsd: number): void {
    this.reserved = Math.max(0, this.reserved - estimateUsd);
    this.spent += actualUsd ?? estimateUsd;
  }
}

export function apiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.OPENROUTER_API_KEY?.trim();
  if (!key) {
    throw new StudioError('OPENROUTER_API_KEY is not set', {
      code: EXIT.USAGE,
      hint: 'export OPENROUTER_API_KEY=sk-or-v1-... (never commit it) or run with --mock',
    });
  }
  return key;
}
