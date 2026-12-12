import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHandoff } from '../../scripts/lib/handoff.ts';
import { validateManifest } from '../../scripts/lib/manifest.ts';
import { validateBrief } from '../../scripts/lib/prompt.ts';
import { emptyDecisions } from '../../scripts/lib/decisions.ts';
import { ensureDir, writeJsonAtomic } from '../../scripts/lib/paths.ts';
import { makePlaceholder } from '../../scripts/lib/image.ts';

function fixture(): { dir: string; sessionDir: string; manifest: NonNullable<ReturnType<typeof validateManifest>['manifest']>; brief: NonNullable<ReturnType<typeof validateBrief>['brief']>; decisions: ReturnType<typeof emptyDecisions>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'urs-handoff-'));
  const sessionDir = join(dir, '.redesign-session');
  ensureDir(join(sessionDir, 'screens', 'home'));
  ensureDir(join(sessionDir, 'variants', 'home'));
  ensureDir(join(sessionDir, 'screens', 'accounts'));
  writeFileSync(join(sessionDir, 'screens', 'home', 'before.png'), Buffer.from('fake-before'));
  writeFileSync(join(sessionDir, 'screens', 'accounts', 'before.png'), Buffer.from('fake-before'));
  const manifest = validateManifest({
    projectRoot: dir,
    framework: ['next'],
    language: 'ts',
    screens: [
      {
        id: 'home',
        name: 'Visão geral',
        route: '/',
        entryFile: 'src/app/page.tsx',
        componentFiles: ['src/components/StatCard.tsx'],
        styleFiles: ['src/styles/theme.css'],
        capture: { url: 'http://localhost:3000/', steps: [{ action: 'click', selector: 'text=Ver mais' }], viewport: { width: 1440, height: 810 } },
        a11y: { headings: ['Visão geral'], navItems: ['Contas'], ctas: ['Transferir'], labels: ['Saldo'] },
        beforeFile: 'screens/home/before.png',
      },
      {
        id: 'accounts',
        name: 'Contas',
        route: '/accounts',
        entryFile: 'src/app/accounts/page.tsx',
        componentFiles: ['src/components/StatCard.tsx'],
        styleFiles: ['src/styles/theme.css'],
        capture: { url: 'http://localhost:3000/accounts' },
      },
    ],
  }).manifest;
  if (!manifest) throw new Error('manifest fixture invalid');
  const brief = validateBrief({
    intent: 'dark editorial fintech',
    theme: 'dark',
    palette: { background: '#0B0E13', surface: '#141922', text: '#E8ECF4', accent: '#5B8CFF', accentContrast: '#0A1020', border: '#232C3B' },
    typography: { body: 'Inter' },
    surfaces: { radius: '14px', elevation: 'soft', density: 'comfortable' },
    language: 'pt-BR',
    constraints: ['Preserve the logo.'],
  }).brief;
  if (!brief) throw new Error('brief fixture invalid');
  const decisions = emptyDecisions();
  decisions.screens.home = { decision: 'approved', variant: 'B', note: 'manter o azul no CTA', updatedAt: new Date().toISOString() };
  decisions.screens.accounts = { decision: 'cancelled', updatedAt: new Date().toISOString() };
  return {
    dir,
    sessionDir,
    manifest,
    brief,
    decisions,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('buildHandoff exports only approved screens with anchored files', async () => {
  const fx = fixture();
  try {
    const variant = await makePlaceholder({ width: 320, height: 180, screenName: 'Visão geral', variant: 'B' });
    writeFileSync(join(fx.sessionDir, 'variants', 'home', 'B.png'), variant);
    writeJsonAtomic(join(fx.sessionDir, 'variants', 'home', 'B.meta.json'), {
      screenId: 'home',
      variant: 'B',
      model: 'google/gemini-nano-banana-3',
      resolution: '2K',
      file: 'B.png',
      mime: 'image/png',
      width: 320,
      height: 180,
      bytes: variant.byteLength,
      generatedAt: new Date().toISOString(),
      usage: { cost: 0.0559 },
      palette: { observed: ['#0B0E13'], drift: [{ expected: '#0B0E13', observed: '#0B0E14', distance: 1, withinTolerance: true }] },
    });

    const result = await buildHandoff({
      sessionDir: fx.sessionDir,
      outDir: join(fx.dir, 'redesign-handoff'),
      manifest: fx.manifest,
      decisions: fx.decisions,
      brief: fx.brief,
      model: 'google/gemini-nano-banana-3',
      resolution: '2K',
    });
    assert.equal(result.ok, true);
    assert.equal(result.approved, 1);
    assert.equal(result.skipped, 1);
    assert.ok(Math.abs(result.totalCost - 0.0559) < 1e-9);
    assert.ok(existsSync(join(result.outDir, 'INDEX.md')));
    assert.ok(existsSync(join(result.outDir, 'DESIGN_DELTA.md')));
    assert.ok(existsSync(join(result.outDir, 'manifest.approved.json')));
    const screenDir = join(result.outDir, 'screens', '01-home');
    for (const file of ['before.png', 'reference.png', 'INSTRUCTIONS.md', 'code-changes.json', 'navigation.spec.ts', 'README.md']) {
      assert.ok(existsSync(join(screenDir, file)), `missing ${file}`);
    }
    assert.ok(!existsSync(join(result.outDir, 'screens', '02-accounts')), 'cancelled screen must not be exported');

    const instructions = readFileSync(join(screenDir, 'INSTRUCTIONS.md'), 'utf8');
    assert.match(instructions, /Como chegar na tela/);
    assert.match(instructions, /Diff visual por região/);
    assert.match(instructions, /Arquivos e símbolos exatos/);
    assert.match(instructions, /Plano passo a passo/);
    assert.match(instructions, /Critérios de aceite/);
    assert.match(instructions, /manter o azul no CTA/);
    assert.match(instructions, /src\/app\/page\.tsx/);
    assert.match(instructions, /shared/);

    const changes = JSON.parse(readFileSync(join(screenDir, 'code-changes.json'), 'utf8')) as {
      changes: { filePath: string; blastRadius: string; usedBy: string[] }[];
      variant: string;
    };
    assert.equal(changes.variant, 'B');
    const shared = changes.changes.find((change) => change.filePath === 'src/components/StatCard.tsx');
    assert.equal(shared?.blastRadius, 'shared');
    assert.deepEqual(shared?.usedBy.sort(), ['accounts', 'home']);
    const entry = changes.changes.find((change) => change.filePath === 'src/app/page.tsx');
    assert.equal(entry?.blastRadius, 'local');

    const delta = readFileSync(join(result.outDir, 'DESIGN_DELTA.md'), 'utf8');
    assert.match(delta, /#5B8CFF/);
    assert.match(delta, /@theme/);
    assert.match(delta, /--color-canvas/);
    assert.match(delta, /#0B0E14/);

    const index = readFileSync(join(result.outDir, 'INDEX.md'), 'utf8');
    assert.match(index, /Telas aprovadas/);
    assert.match(index, /Mapa de impacto/);
    assert.match(index, /screens\/01-home/);

    const manifestApproved = JSON.parse(readFileSync(join(result.outDir, 'manifest.approved.json'), 'utf8')) as {
      screens: { id: string; reference: string; variant: string }[];
      cancelled: string[];
    };
    assert.equal(manifestApproved.screens.length, 1);
    assert.equal(manifestApproved.screens[0]?.variant, 'B');
    assert.deepEqual(manifestApproved.cancelled, ['accounts']);
    assert.ok(readdirSync(join(result.outDir, 'screens')).length === 1);
  } finally {
    fx.cleanup();
  }
});

test('buildHandoff reports a warning and exports nothing when the approved image is missing', async () => {
  const fx = fixture();
  try {
    const result = await buildHandoff({
      sessionDir: fx.sessionDir,
      outDir: join(fx.dir, 'out'),
      manifest: fx.manifest,
      decisions: fx.decisions,
      brief: fx.brief,
    });
    assert.equal(result.ok, false);
    assert.equal(result.approved, 0);
    assert.match(result.warnings.join(' '), /no image on disk/);
  } finally {
    fx.cleanup();
  }
});
