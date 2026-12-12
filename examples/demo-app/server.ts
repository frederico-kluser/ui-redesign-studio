#!/usr/bin/env node
/**
 * Zero-dependency static server for the Orbit Finance demo app.
 * Used by the end-to-end test: discover -> capture -> mock variants -> gallery.
 *
 *   node examples/demo-app/server.ts --port 4319
 */

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const portArgIndex = process.argv.indexOf('--port');
const port = Number(process.env.PORT ?? (portArgIndex !== -1 ? process.argv[portArgIndex + 1] : 4319));

const ROUTES: Record<string, string> = {
  '/': 'pages/index.html',
  '/accounts': 'pages/accounts.html',
  '/transfer': 'pages/transfer.html',
  '/cards': 'pages/cards.html',
  '/insights': 'pages/insights.html',
  '/settings': 'pages/settings.html',
};

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://localhost:${port}`);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.length > 1) pathname = pathname.replace(/\/$/, '');

  const mapped = ROUTES[pathname];
  let file = mapped ? join(here, mapped) : join(here, normalize(pathname).replace(/^([/\\])+/, ''));
  if (!file.startsWith(here)) {
    response.writeHead(403).end('forbidden');
    return;
  }
  if (!mapped && pathname.endsWith('.html')) file = join(here, 'pages', pathname.replace(/^\//, ''));
  if (!existsSync(file)) {
    response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h1>404</h1><p>${pathname} not found</p></body></html>`);
    return;
  }
  const body = readFileSync(file);
  response.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'content-length': body.byteLength,
  });
  response.end(body);
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Orbit Finance demo on http://127.0.0.1:${port}\n`);
});
