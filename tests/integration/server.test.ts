import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, ensureSession, writeJsonAtomic } from '../../scripts/lib/paths.ts';
import { validateManifest } from '../../scripts/lib/manifest.ts';
import { validateBrief } from '../../scripts/lib/prompt.ts';
import { emptyDecisions, saveDecisions } from '../../scripts/lib/decisions.ts';
import { makePlaceholder } from '../../scripts/lib/image.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GALLERY = join(ROOT, 'assets', 'gallery.html');
const TOKEN = 'test-session-token-0123456789';

interface HttpResponse {
  status: number;
  body: string;
  json: unknown;
}

function httpRequest(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<HttpResponse> {
  const payload = options.body ?? '';
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          host: `127.0.0.1:${port}`,
          ...(payload ? { 'content-length': String(Buffer.byteLength(payload)) } : {}),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(body);
          } catch {
            json = undefined;
          }
          resolvePromise({ status: response.statusCode ?? 0, body, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForPort(file: string, timeoutMs = 15_000): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(file)) {
      try {
        const state = JSON.parse(readFileSync(file, 'utf8')) as { port?: number };
        if (typeof state.port === 'number') return state.port;
      } catch {
        // still being written
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('server did not start');
}

test('review server: hardened API, decisions, export and shutdown', { timeout: 90_000, skip: !existsSync(GALLERY) }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'urs-server-'));
  const sessionDir = join(dir, '.redesign-session');
  const child: ChildProcess[] = [];
  try {
    const layout = ensureSession(sessionDir);
    const manifest = validateManifest({
      projectRoot: dir,
      screens: [
        {
          id: 'home',
          name: 'Visão geral',
          route: '/',
          entryFile: 'pages/index.html',
          styleFiles: ['styles/app.css'],
          capture: { url: 'http://localhost:3000/' },
          a11y: { headings: ['Visão geral'], navItems: ['Contas'], ctas: ['Transferir'], labels: ['Saldo'] },
        },
      ],
    }).manifest;
    if (!manifest) throw new Error('manifest fixture failed');
    writeJsonAtomic(layout.manifestFile, manifest);
    const brief = validateBrief({
      intent: 'dark fintech',
      theme: 'dark',
      palette: { background: '#0B0E13', surface: '#141922', text: '#E8ECF4', accent: '#5B8CFF' },
      typography: { body: 'Inter' },
      surfaces: { radius: '14px', elevation: 'soft', density: 'comfortable' },
      language: 'pt-BR',
    }).brief;
    if (!brief) throw new Error('brief fixture failed');
    writeJsonAtomic(layout.briefFile, brief);
    ensureDir(join(layout.screensDir, 'home'));
    ensureDir(join(layout.variantsDir, 'home'));
    const before = await makePlaceholder({ width: 320, height: 180, screenName: 'Home', variant: 'A' });
    writeFileSync(join(layout.screensDir, 'home', 'before.png'), before);
    for (const variant of ['A', 'B', 'C'] as const) {
      const image = await makePlaceholder({ width: 320, height: 180, screenName: 'Home', variant });
      writeFileSync(join(layout.variantsDir, 'home', `${variant}.png`), image);
      writeJsonAtomic(join(layout.variantsDir, 'home', `${variant}.meta.json`), {
        screenId: 'home',
        variant,
        model: 'mock/offline',
        resolution: '2K',
        file: `${variant}.png`,
        mime: 'image/png',
        width: 320,
        height: 180,
        bytes: image.byteLength,
        generatedAt: new Date().toISOString(),
        mock: true,
        usage: { cost: 0 },
      });
    }
    writeJsonAtomic(layout.manifestFile, {
      ...manifest,
      screens: [{ ...manifest.screens[0], beforeFile: 'screens/home/before.png', imageSize: { width: 320, height: 180 } }],
    });
    saveDecisions(layout.decisionsFile, emptyDecisions());

    const server = spawn(process.execPath, [join(ROOT, 'scripts', 'review-server.ts'), '--session', sessionDir, '--port', '0', '--no-open', '--token', TOKEN], {
      cwd: ROOT,
      stdio: 'ignore',
    });
    child.push(server);
    const port = await waitForPort(layout.serverFile);

    // DNS rebinding: wrong Host header is rejected even for the gallery.
    const badHost = await httpRequest(port, '/', { headers: { host: 'evil.example.com' } });
    assert.equal(badHost.status, 403);

    // Gallery HTML is served with the placeholders replaced and a CSP nonce.
    const page = await httpRequest(port, '/');
    assert.equal(page.status, 200);
    assert.match(page.body, /urs-data/);
    assert.doesNotMatch(page.body, /__URS_MODE__/);
    assert.doesNotMatch(page.body, /id="urs-data"[^>]*>__URS_DATA__</);
    assert.match(page.body, /"mode":\s*"server"/);

    // Session API requires the token.
    assert.equal((await httpRequest(port, '/api/session')).status, 403);
    const session = await httpRequest(port, '/api/session', { headers: { 'x-session-token': TOKEN } });
    assert.equal(session.status, 200);
    const data = session.json as { ok: boolean; data: { screens: { id: string; variants: unknown[] }[]; session: { totalCost: number } } };
    assert.equal(data.ok, true);
    assert.equal(data.data.screens.length, 1);
    assert.equal(data.data.screens[0]?.variants.length, 3);
    assert.match(page.body, new RegExp(`x-session-token|${TOKEN.slice(0, 6)}`));

    // CSRF: text/plain POST is refused.
    const plain = await httpRequest(port, '/api/decisions', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-session-token': TOKEN, origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ screenId: 'home', decision: 'approved', variant: 'B' }),
    });
    assert.equal(plain.status, 415);

    // CSRF: foreign Origin is refused.
    const foreign = await httpRequest(port, '/api/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': TOKEN, origin: 'http://evil.example.com' },
      body: JSON.stringify({ screenId: 'home', decision: 'approved', variant: 'B' }),
    });
    assert.equal(foreign.status, 403);

    // Valid decision is persisted.
    const ok = await httpRequest(port, '/api/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': TOKEN, origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ screenId: 'home', decision: 'approved', variant: 'B', note: 'manter azul' }),
    });
    assert.equal(ok.status, 200);
    const saved = JSON.parse(readFileSync(layout.decisionsFile, 'utf8')) as { screens: Record<string, { variant?: string; note?: string }> };
    assert.equal(saved.screens.home?.variant, 'B');
    assert.equal(saved.screens.home?.note, 'manter azul');

    // Invalid payload is rejected.
    const invalid = await httpRequest(port, '/api/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': TOKEN, origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ screenId: 'home', decision: 'approved' }),
    });
    assert.equal(invalid.status, 400);

    // Path traversal on the image route is blocked.
    const traversal = await httpRequest(port, `/img/..%2F..%2Fsession.json?t=${TOKEN}`);
    assert.equal(traversal.status, 403);

    // A real image is served with the token.
    const image = await httpRequest(port, `/img/screens/home/before.png?t=${TOKEN}`);
    assert.equal(image.status, 200);

    // Handoff export runs from the same server.
    const exported = await httpRequest(port, '/api/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': TOKEN, origin: `http://127.0.0.1:${port}` },
      body: '{}',
    });
    assert.equal(exported.status, 200);
    const exportJson = exported.json as { ok: boolean; approved: number; indexPath: string };
    assert.equal(exportJson.ok, true);
    assert.equal(exportJson.approved, 1);
    assert.ok(existsSync(join(dir, 'redesign-handoff', 'INDEX.md')));
    const handoffIndex = await httpRequest(port, exportJson.indexPath);
    assert.equal(handoffIndex.status, 200);
    assert.match(handoffIndex.body, /Redesign handoff/);

    // Finish marks completion and schedules shutdown.
    const finish = await httpRequest(port, '/api/finish', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': TOKEN, origin: `http://127.0.0.1:${port}` },
      body: '{}',
    });
    assert.equal(finish.status, 200);
    const completed = JSON.parse(readFileSync(layout.decisionsFile, 'utf8')) as { status: string };
    assert.equal(completed.status, 'completed');
  } finally {
    for (const proc of child) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
