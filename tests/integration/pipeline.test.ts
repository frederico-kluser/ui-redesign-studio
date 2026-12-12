import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverProject } from '../../scripts/lib/discover.ts';
import { saveManifest } from '../../scripts/lib/manifest.ts';
import { ensureSession, writeJsonAtomic } from '../../scripts/lib/paths.ts';
import { briefFromManifest, briefToJson } from '../../scripts/lib/prompt.ts';
import { emptyDecisions, saveDecisions } from '../../scripts/lib/decisions.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEMO = join(ROOT, 'examples', 'demo-app');

test('pipeline: discover -> mock generate -> decisions -> handoff', { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'urs-pipeline-'));
  const sessionDir = join(dir, '.redesign-session');
  try {
    const discovery = discoverProject({ root: DEMO, baseUrl: 'http://127.0.0.1:4319' });
    assert.equal(discovery.manifest.screens.length, 6);
    const layout = ensureSession(sessionDir);
    saveManifest(layout.manifestFile, discovery.manifest);
    writeFileSync(layout.briefFile, briefToJson(briefFromManifest(discovery.manifest, 'editorial dark fintech')));

    const generate = spawnSync(process.execPath, [join(ROOT, 'scripts', 'generate-variants.ts'), '--session', sessionDir, '--mock'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(generate.status, 0, generate.stderr);
    assert.match(generate.stderr, /18 generated/);
    const variantDirs = readdirSync(layout.variantsDir);
    assert.equal(variantDirs.length, 6);
    const homeVariants = readdirSync(join(layout.variantsDir, 'home')).filter((file) => /^[ABC]\.png$/.test(file));
    assert.deepEqual(homeVariants.sort(), ['A.png', 'B.png', 'C.png']);
    assert.ok(existsSync(join(layout.variantsDir, 'home', 'B.meta.json')));

    const decisions = emptyDecisions();
    decisions.screens.home = { decision: 'approved', variant: 'B', note: 'aprovado com o azul', updatedAt: new Date().toISOString() };
    decisions.screens.accounts = { decision: 'approved', variant: 'C', updatedAt: new Date().toISOString() };
    decisions.screens.settings = { decision: 'cancelled', updatedAt: new Date().toISOString() };
    saveDecisions(layout.decisionsFile, decisions);

    const out = join(dir, 'redesign-handoff');
    const handoff = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts', 'build-handoff.ts'), '--session', sessionDir, '--out', out, '--allow-incomplete'],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(handoff.status, 0, handoff.stderr);
    assert.match(handoff.stderr, /approved screens: 2/);
    assert.ok(existsSync(join(out, 'INDEX.md')));
    const screens = readdirSync(join(out, 'screens')).sort();
    assert.equal(screens.length, 2);
    assert.ok(screens[0]?.startsWith('01-'));
    const first = readFileSync(join(out, 'screens', screens[0] as string, 'code-changes.json'), 'utf8');
    assert.match(first, /"filePath"/);
    assert.match(first, /styles\/app\.css/);
    assert.match(first, /"blastRadius": "shared"/);

    // Determinism: rebuilding the handoff produces the same file list.
    const before = readdirSync(join(out, 'screens')).join(',');
    const rebuild = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-handoff.ts'), '--session', sessionDir, '--out', out], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(rebuild.status, 0, rebuild.stderr);
    assert.equal(readdirSync(join(out, 'screens')).join(','), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('generate-variants refuses to spend without --yes (exit code 3)', { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'urs-gate-'));
  const sessionDir = join(dir, '.redesign-session');
  try {
    const discovery = discoverProject({ root: DEMO });
    const layout = ensureSession(sessionDir);
    saveManifest(layout.manifestFile, discovery.manifest);
    writeFileSync(layout.briefFile, briefToJson(briefFromManifest(discovery.manifest, 'test')));
    let code = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts', 'generate-variants.ts'), '--session', sessionDir], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (error) {
      const failure = error as { status?: number; stderr?: string };
      code = failure.status ?? 0;
      stderr = failure.stderr ?? '';
    }
    assert.equal(code, 3);
    assert.match(stderr, /spend confirmation required/);
    const estimate = JSON.parse(readFileSync(join(layout.session, 'estimate.json'), 'utf8')) as { tasks: number };
    assert.equal(estimate.tasks, 18);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handoff refuses to export with no approved screen', { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'urs-empty-'));
  const sessionDir = join(dir, '.redesign-session');
  try {
    const discovery = discoverProject({ root: DEMO });
    const layout = ensureSession(sessionDir);
    saveManifest(layout.manifestFile, discovery.manifest);
    writeFileSync(layout.briefFile, briefToJson(briefFromManifest(discovery.manifest, 'test')));
    saveDecisions(layout.decisionsFile, emptyDecisions());
    let code = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-handoff.ts'), '--session', sessionDir], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      const failure = error as { status?: number; stderr?: string };
      code = failure.status ?? 0;
      stderr = failure.stderr ?? '';
    }
    assert.equal(code, 2);
    assert.match(stderr, /no approved screens yet/);
    writeJsonAtomic(join(sessionDir, 'unused.json'), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
