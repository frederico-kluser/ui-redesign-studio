import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverProject } from '../scripts/lib/discover.ts';
import { loadManifest, saveManifest } from '../scripts/lib/manifest.ts';
import { ensureSession, readJsonIfExists } from '../scripts/lib/paths.ts';
import { briefFromManifest, briefToJson } from '../scripts/lib/prompt.ts';
import { emptyDecisions, saveDecisions } from '../scripts/lib/decisions.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const start = Date.now();
const step = (message: string): void => {
  process.stdout.write(`▸ ${message}\n`);
};

function run(script: string, args: string[]): void {
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    throw new Error(`${script} failed with exit ${result.status}`);
  }
  process.stdout.write(result.stderr ?? '');
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'urs-e2e-'));
  const sessionDir = join(dir, '.redesign-session');
  const outDir = join(dir, 'redesign-handoff');
  let server: ChildProcess | undefined;
  try {
    const port = 4319;
    step(`starting demo app on :${port}`);
    server = spawn(process.execPath, [join(ROOT, 'examples', 'demo-app', 'server.ts'), '--port', String(port)], { stdio: 'ignore' });
    await new Promise((resolveReady) => setTimeout(resolveReady, 700));

    step('discovering screens');
    const discovery = discoverProject({ root: join(ROOT, 'examples', 'demo-app'), baseUrl: `http://127.0.0.1:${port}` });
    if (discovery.manifest.screens.length !== 6) throw new Error(`expected 6 screens, got ${discovery.manifest.screens.length}`);
    const layout = ensureSession(sessionDir);
    saveManifest(layout.manifestFile, discovery.manifest);
    writeFileSync(layout.briefFile, briefToJson(briefFromManifest(discovery.manifest, 'editorial dark fintech')));

    step('capturing screens with Playwright');
    run('capture-web.ts', ['--session', sessionDir, '--base-url', `http://127.0.0.1:${port}`]);
    const capturedManifest = loadManifest(layout.manifestFile);
    const captured = capturedManifest.screens.filter((screen) => screen.beforeFile).length;
    if (captured !== 6) throw new Error(`expected 6 captured screens, got ${captured}`);

    step('generating variants (mock, no credits)');
    run('generate-variants.ts', ['--session', sessionDir, '--mock']);
    const variants = readdirSync(layout.variantsDir).reduce((sum, screen) => sum + readdirSync(join(layout.variantsDir, screen)).filter((file) => /^[ABC]\.png$/.test(file)).length, 0);
    if (variants !== 18) throw new Error(`expected 18 variants, got ${variants}`);

    step('recording review decisions');
    const decisions = emptyDecisions();
    decisions.screens.home = { decision: 'approved', variant: 'B', note: 'aprovar var B mantendo o azul', updatedAt: new Date().toISOString() };
    decisions.screens.insights = { decision: 'approved', variant: 'C', updatedAt: new Date().toISOString() };
    decisions.screens.settings = { decision: 'cancelled', updatedAt: new Date().toISOString() };
    saveDecisions(layout.decisionsFile, decisions);

    step('exporting the handoff');
    run('build-handoff.ts', ['--session', sessionDir, '--out', outDir, '--allow-incomplete']);
    const required = ['INDEX.md', 'DESIGN_DELTA.md', 'manifest.approved.json', join('screens', '01-home', 'INSTRUCTIONS.md'), join('screens', '01-home', 'code-changes.json')];
    for (const file of required) if (!existsSync(join(outDir, file))) throw new Error(`missing handoff file ${file}`);
    const approvedManifest = JSON.parse(readFileSync(join(outDir, 'manifest.approved.json'), 'utf8')) as { screens: unknown[]; cancelled: string[] };
    if (approvedManifest.screens.length !== 2) throw new Error('expected 2 approved screens');
    if (!approvedManifest.cancelled.includes('settings')) throw new Error('cancelled screen not recorded');
    const codeChanges = JSON.parse(readFileSync(join(outDir, 'screens', '01-home', 'code-changes.json'), 'utf8')) as {
      changes: { filePath: string; blastRadius: string }[];
    };
    if (!codeChanges.changes.some((change) => change.filePath === 'styles/app.css' && change.blastRadius === 'shared')) {
      throw new Error('expected styles/app.css to be a shared change');
    }

    step('writing the offline review gallery');
    run('review-server.ts', ['--session', sessionDir, '--static', join(sessionDir, 'review.html')]);
    const gallery = readFileSync(join(sessionDir, 'review.html'), 'utf8');
    if (gallery.includes('__URS_DATA__') || gallery.includes('__URS_MODE__')) throw new Error('static gallery placeholders were not replaced');

    const estimate = readJsonIfExists<{ estimate?: { total?: number } }>(join(sessionDir, 'estimate.json'))?.estimate;
    process.stdout.write(`\n✔ e2e ok in ${((Date.now() - start) / 1000).toFixed(1)}s · 6 screens · 18 variants · 2 approved · handoff at ${outDir}\n`);
    if (estimate?.total) process.stdout.write(`  (real generation would cost ~$${estimate.total.toFixed(3)} at 2K)\n`);
  } finally {
    server?.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

void main();
