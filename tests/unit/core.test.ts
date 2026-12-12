import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, usageError, type CliSpec, type CliMeta } from '../../scripts/lib/cli.ts';
import { parseAriaSnapshot, planSlices, redactionScript, summarizeMaskAudit } from '../../scripts/lib/capture.ts';
import { globToRegExp } from '../../scripts/lib/glob.ts';
import {
  emptyDecisions,
  loadDecisions,
  saveDecisions,
  summarizeDecisions,
  validateDecisionInput,
} from '../../scripts/lib/decisions.ts';
import { tokenMatches, guardRequest, readJsonBody, securityHeaders } from '../../scripts/lib/security.ts';
import type { IncomingMessage } from 'node:http';
import { validateManifest } from '../../scripts/lib/manifest.ts';

const SPEC: CliSpec = {
  session: { type: 'string', default: '.redesign-session' },
  only: { type: 'array' },
  concurrency: { type: 'number', default: 5 },
  force: { type: 'boolean' },
  res: { type: 'string', default: '2K', choices: ['1K', '2K'] },
  yes: { type: 'boolean', alias: 'y' },
};
const META: CliMeta = { name: 'demo', summary: 'demo', usage: 'demo [options]' };

test('parseArgs handles defaults, arrays, aliases, equals and booleans', () => {
  const parsed = parseArgs(['--only', 'home,accounts', '--only', 'cards', '-y', '--concurrency=3', '--res', '1K', 'extra'], SPEC, META);
  assert.equal(parsed.help, false);
  assert.deepEqual(parsed.values.only, ['home', 'accounts', 'cards']);
  assert.equal(parsed.values.concurrency, 3);
  assert.equal(parsed.values.yes, true);
  assert.equal(parsed.values.res, '1K');
  assert.deepEqual(parsed.positionals, ['extra']);
  assert.equal(parsed.values.session, '.redesign-session');
});

test('parseArgs rejects unknown options and bad choices with exit code 2', () => {
  assert.throws(() => parseArgs(['--nope'], SPEC, META), (error: unknown) => {
    assert.equal((error as { code: number }).code, 2);
    return true;
  });
  assert.throws(() => parseArgs(['--res', '8K'], SPEC, META), /--res must be one of/);
  assert.throws(() => parseArgs(['--concurrency', 'x'], SPEC, META), /expects a number/);
  assert.throws(() => parseArgs(['--force=maybe'], SPEC, META), /expects a boolean/);
});

test('parseArgs recognises --help and --json', () => {
  const parsed = parseArgs(['--help', '--json'], SPEC, META);
  assert.equal(parsed.help, true);
  assert.equal(parsed.values.json, true);
});

test('glob matching supports ** and single-star semantics', () => {
  assert.equal(globToRegExp('app/**').test('app/dashboard/page.tsx'), true);
  assert.equal(globToRegExp('src/*.tsx').test('src/App.tsx'), true);
  assert.equal(globToRegExp('src/*.tsx').test('src/pages/App.tsx'), false);
});

test('ariaSnapshot parsing extracts roles and names', () => {
  const parsed = parseAriaSnapshot(`- heading "Visão geral" [level=1]
- navigation:
  - link "Contas"
  - link "Transferir"
- button "Pagar boleto"
- textbox "Valor"
- heading "Movimentações" [level=2]`);
  assert.deepEqual(parsed.snapshot.headings, ['Visão geral', 'Movimentações']);
  assert.deepEqual(parsed.snapshot.navItems, ['Contas', 'Transferir']);
  assert.deepEqual(parsed.snapshot.ctas, ['Pagar boleto']);
  assert.deepEqual(parsed.snapshot.labels, ['Valor']);
});

test('slice planning keeps full page under the safe height and slices long pages', () => {
  const short = planSlices(1800, 810, { fullPage: true });
  assert.equal(short.length, 1);
  assert.equal(short[0].fullPage, true);
  const tall = planSlices(30_000, 810, { fullPage: true });
  assert.ok(tall.length > 1 && tall.length <= 8);
  assert.equal(tall[0].fullPage, false);
  assert.equal(tall[1].y, 810);
  const viewportOnly = planSlices(5000, 810, {});
  assert.equal(viewportOnly.length, 1);
  assert.equal(viewportOnly[0].fullPage, false);
});

test('redaction script covers every sensitive pattern', () => {
  const script = redactionScript();
  for (const fragment of ['email', 'cpf', 'cnpj', 'card', 'phone', '••••']) assert.ok(script.includes(fragment), fragment);
});

test('mask audit summary reports matches', () => {
  assert.match(summarizeMaskAudit([{ selector: '.pii', matches: 2 }]), /\.pii \(2\)/);
  assert.match(summarizeMaskAudit([{ selector: '.pii', matches: 0 }]), /no PII selectors/);
});

test('decision validation enforces shape and approves only with a variant', () => {
  const ok = validateDecisionInput({ screenId: 'home', decision: 'approved', variant: 'B', note: '  keep blue  ' });
  assert.equal(ok.variant, 'B');
  assert.equal(ok.note, 'keep blue');
  assert.throws(() => validateDecisionInput({ screenId: 'home', decision: 'approved' }), /requires variant/);
  assert.throws(() => validateDecisionInput({ screenId: 'Home!', decision: 'pending' }), /slug/);
  assert.throws(() => validateDecisionInput({ screenId: 'home', decision: 'maybe' }), /approved, cancelled or pending/);
  assert.throws(() => validateDecisionInput({ screenId: 'home', decision: 'pending', note: 42 }), /note must be a string/);
});

test('decisions persist atomically and summarize against the manifest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'urs-decisions-'));
  const file = join(dir, 'decisions.json');
  try {
    const decisions = emptyDecisions();
    decisions.screens.home = { decision: 'approved', variant: 'B', updatedAt: new Date().toISOString() };
    decisions.screens.settings = { decision: 'cancelled', updatedAt: new Date().toISOString() };
    saveDecisions(file, decisions);
    const reloaded = loadDecisions(file);
    assert.equal(reloaded.screens.home?.variant, 'B');
    const manifest = validateManifest({
      screens: [{ id: 'home', route: '/' }, { id: 'settings', route: '/settings' }, { id: 'cards', route: '/cards' }],
    }).manifest;
    assert.ok(manifest);
    const summary = summarizeDecisions(manifest, reloaded);
    assert.deepEqual({ approved: summary.approved, cancelled: summary.cancelled, pending: summary.pending }, { approved: 1, cancelled: 1, pending: 1 });
    assert.ok(readFileSync(file, 'utf8').includes('"approved"'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('token comparison is constant-time safe for wrong lengths', () => {
  assert.equal(tokenMatches('abc', 'abc'), true);
  assert.equal(tokenMatches('abc', 'abd'), false);
  assert.equal(tokenMatches('abc', 'ab'), false);
  assert.equal(tokenMatches('abc', undefined), false);
});

const fakeRequest = (options: Partial<IncomingMessage> & { headers: Record<string, string> }): IncomingMessage =>
  ({ method: 'GET', ...options }) as unknown as IncomingMessage;

test('guard rejects DNS rebinding, CSRF origin, wrong content type and missing token', () => {
  const opts = { port: 4555, token: 'secret-token' };
  assert.equal(guardRequest(fakeRequest({ headers: { host: 'evil.com:4555' } }), opts).status, 403);
  assert.equal(guardRequest(fakeRequest({ headers: { host: '127.0.0.1:4555' } }), opts).status, 403, 'missing token');
  assert.equal(
    guardRequest(
      fakeRequest({ method: 'POST', headers: { host: '127.0.0.1:4555', 'x-session-token': 'secret-token', 'content-type': 'text/plain', origin: 'http://127.0.0.1:4555' } }),
      opts,
    ).status,
    415,
  );
  assert.equal(
    guardRequest(
      fakeRequest({
        method: 'POST',
        headers: { host: '127.0.0.1:4555', 'x-session-token': 'secret-token', 'content-type': 'application/json', origin: 'http://evil.com' },
      }),
      opts,
    ).status,
    403,
  );
  assert.equal(
    guardRequest(
      fakeRequest({
        method: 'POST',
        headers: {
          host: '127.0.0.1:4555',
          'x-session-token': 'secret-token',
          'content-type': 'application/json',
          origin: 'http://127.0.0.1:4555',
          'sec-fetch-site': 'cross-site',
        },
      }),
      opts,
    ).status,
    403,
  );
  assert.equal(
    guardRequest(
      fakeRequest({
        method: 'POST',
        headers: { host: 'localhost:4555', 'x-session-token': 'secret-token', 'content-type': 'application/json', origin: 'http://localhost:4555' },
      }),
      opts,
    ).ok,
    true,
  );
});

test('readJsonBody enforces the size limit and parses JSON', async () => {
  const stream = async function* () {
    yield Buffer.from('{"a":1}');
  };
  const body = await readJsonBody(stream() as unknown as IncomingMessage, 1024);
  assert.deepEqual(body, { a: 1 });
  const big = async function* () {
    yield Buffer.alloc(2048);
  };
  await assert.rejects(readJsonBody(big() as unknown as IncomingMessage, 1024), /exceeds/);
});

test('security headers include a strict CSP', () => {
  const headers = securityHeaders('abc123');
  assert.match(headers['content-security-policy'], /default-src 'none'/);
  assert.match(headers['content-security-policy'], /script-src 'nonce-abc123'/);
  assert.equal(headers['x-content-type-options'], 'nosniff');
});

test('usageError carries the usage exit code', () => {
  assert.equal(usageError('x').code, 2);
});
