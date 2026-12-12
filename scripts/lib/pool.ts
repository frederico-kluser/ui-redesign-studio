/** Concurrency, backoff and retry-after helpers shared by the generator. */

import { EXIT, StudioError } from './cli.ts';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitter?: number;
}

/** Exponential backoff with full jitter, deterministic when jitter = 0. */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? 2000;
  const max = options.maxMs ?? 60_000;
  const jitter = options.jitter ?? 0.25;
  const raw = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const spread = raw * jitter;
  const value = raw - spread / 2 + Math.random() * spread;
  return Math.round(value);
}

/** Parse `Retry-After` (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

export type PoolResult<R> = { status: 'fulfilled'; value: R } | { status: 'rejected'; reason: unknown };

export interface PoolOptions {
  concurrency: number;
  onStart?: (index: number) => void;
  onSettled?: (index: number, result: PoolResult<unknown>, done: number, total: number) => void;
  /** Return true to stop scheduling new work (e.g. a fatal budget error). */
  shouldAbort?: (reason: unknown) => boolean;
}

/**
 * Run `worker` over `items` with bounded concurrency. Unlike a rejected
 * Promise.all, every item settles and a fatal error stops new work while the
 * in-flight ones finish (so already-paid images are always written to disk).
 */
export async function runPool<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: PoolOptions,
): Promise<PoolResult<R>[]> {
  const results: PoolResult<R>[] = new Array(items.length);
  let next = 0;
  let done = 0;
  let aborted = false;
  const concurrency = Math.max(1, Math.min(options.concurrency, items.length || 1));

  async function lane(): Promise<void> {
    for (;;) {
      if (aborted) return;
      const index = next++;
      if (index >= items.length) return;
      options.onStart?.(index);
      let result: PoolResult<R>;
      try {
        result = { status: 'fulfilled', value: await worker(items[index] as T, index) };
      } catch (reason) {
        result = { status: 'rejected', reason };
        if (options.shouldAbort?.(reason)) aborted = true;
      }
      results[index] = result;
      done += 1;
      options.onSettled?.(index, result as PoolResult<unknown>, done, items.length);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => lane()));
  // Items never started because of an abort stay undefined: mark them as skipped.
  for (let i = 0; i < results.length; i++) {
    if (!results[i]) {
      results[i] = {
        status: 'rejected',
        reason: new StudioError('skipped: batch aborted before this item started', {
          code: EXIT.BUDGET,
          hint: 're-run the same command to resume from the on-disk checkpoint',
        }),
      };
    }
  }
  return results;
}
