/** Hardening primitives for the local review server. */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StudioError } from './cli.ts';
import { randomToken } from './paths.ts';

export function createSessionToken(): string {
  return randomToken(32);
}

/** Constant-time comparison that never leaks length through timing. */
export function tokenMatches(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) {
    // Still do a comparison of equal length buffers to keep timing flat.
    const padded = Buffer.alloc(a.length);
    b.copy(padded, 0, 0, Math.min(a.length, b.length));
    timingSafeEqual(a, padded);
    return false;
  }
  return timingSafeEqual(a, b);
}

export interface RequestGuardResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface GuardOptions {
  port: number;
  token: string;
  requireToken?: boolean;
  requireJson?: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Reject DNS rebinding (Host), CSRF (Origin / Content-Type / token) and
 * cross-site fetches before any handler sees the request.
 */
export function guardRequest(request: IncomingMessage, options: GuardOptions): RequestGuardResult {
  const host = request.headers.host ?? '';
  const [hostname, portText] = splitHost(host);
  if (!LOOPBACK_HOSTS.has(hostname) || Number(portText) !== options.port) {
    return { ok: false, status: 403, error: `invalid Host header: ${host}` };
  }
  const method = request.method ?? 'GET';
  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite) {
    if (options.requireJson !== false) {
      const contentType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
      if (contentType !== 'application/json') {
        return { ok: false, status: 415, error: 'Content-Type must be application/json' };
      }
    }
    const origin = request.headers.origin;
    if (origin !== undefined) {
      const allowed = [`http://127.0.0.1:${options.port}`, `http://localhost:${options.port}`];
      if (!allowed.includes(origin)) return { ok: false, status: 403, error: `invalid Origin: ${origin}` };
    }
    const fetchSite = request.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return { ok: false, status: 403, error: `cross-site fetch blocked (${fetchSite})` };
    }
  }
  if (options.requireToken !== false) {
    const token = request.headers['x-session-token'];
    if (!tokenMatches(options.token, typeof token === 'string' ? token : undefined)) {
      return { ok: false, status: 403, error: 'missing or invalid X-Session-Token' };
    }
  }
  return { ok: true };
}

function splitHost(host: string): [string, string] {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return [host.slice(0, end + 1), host.slice(end + 2)];
  }
  const index = host.lastIndexOf(':');
  return index === -1 ? [host, ''] : [host.slice(0, index), host.slice(index + 1)];
}

export function securityHeaders(nonce?: string): Record<string, string> {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'self'";
  // Styles deliberately use 'unsafe-inline' WITHOUT a nonce: a nonce makes
  // browsers ignore 'unsafe-inline', and the gallery legitimately sets style
  // attributes (widths, transforms). Scripts remain nonce-locked.
  const styleSrc = "'self' 'unsafe-inline'";
  return {
    'content-security-policy': [
      "default-src 'none'",
      `script-src ${scriptSrc}`,
      `style-src ${styleSrc}`,
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'no-store',
  };
}

export class BodyTooLarge extends StudioError {
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`, { code: 2 });
  }
}

export async function readJsonBody<T = unknown>(request: IncomingMessage, limit = 256 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new BodyTooLarge(limit);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new StudioError('invalid JSON body', { code: 2 });
  }
}

export function sendJson(response: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.byteLength,
    ...securityHeaders(),
    ...extraHeaders,
  });
  response.end(body);
}

export function sendError(response: ServerResponse, status: number, message: string): void {
  sendJson(response, status, { ok: false, error: message });
}

export const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};
