#!/usr/bin/env node
/**
 * Phase 1a — map every screen of the app to its route and source files.
 *
 * Writes <session>/manifest.json plus a starter <session>/brief.json so the
 * agent only has to refine the design intent instead of starting from zero.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  arr,
  bool,
  createLogger,
  formatHelp,
  num,
  parseArgs,
  printHelpAndExit,
  runCli,
  str,
  usageError,
  type CliMeta,
  type CliSpec,
} from './lib/cli.ts';
import { describeDiscovery, discoverProject } from './lib/discover.ts';
import { estimateBatchCost, DEFAULT_MODEL, DEFAULT_RESOLUTION } from './lib/openrouter.ts';
import { briefToJson, briefFromManifest, validateBrief } from './lib/prompt.ts';
import { ensureSession, readJsonIfExists, writeTextAtomic } from './lib/paths.ts';
import { saveManifest } from './lib/manifest.ts';

const META: CliMeta = {
  name: 'discover-screens',
  summary: 'map every app screen to a route, source files and capture recipe',
  usage: 'node scripts/discover-screens.ts --root <app> [--base-url <url>] [options]',
  description:
    'Scans the repository (Next.js, Remix, React Router, Vue/Nuxt, SvelteKit, Astro, Angular, Expo/React Native, Flutter, static HTML) and writes .redesign-session/manifest.json with one record per screen: route, entry file, component/style/layout files and a capture recipe.',
  examples: [
    'node scripts/discover-screens.ts --root . --base-url http://localhost:3000',
    'node scripts/discover-screens.ts --root apps/web --include "app/**" --max-screens 20',
    'node scripts/discover-screens.ts --root . --params id=42 --json',
  ],
  positionals: { name: '[root]', desc: 'project root (same as --root)' },
};

const SPEC: CliSpec = {
  root: { type: 'string', default: '.', placeholder: '<dir>', desc: 'app repository root' },
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory (default <root>/.redesign-session)' },
  'base-url': { type: 'string', placeholder: '<url>', desc: 'running app URL used to build capture URLs' },
  include: { type: 'array', placeholder: '<glob,glob>', desc: 'only keep routes/files matching these globs' },
  exclude: { type: 'array', placeholder: '<glob,glob>', desc: 'drop routes/files matching these globs' },
  'max-screens': { type: 'number', placeholder: '<n>', desc: 'cap the number of discovered screens' },
  'max-depth': { type: 'number', default: 3, placeholder: '<n>', desc: 'import graph depth per screen' },
  platform: { type: 'string', default: 'auto', choices: ['auto', 'web', 'mobile', 'manual'], desc: 'override the detected platform' },
  params: { type: 'array', placeholder: '<name=value,...>', desc: 'concrete values for dynamic route segments' },
  'no-brief': { type: 'boolean', desc: 'do not scaffold brief.json' },
};

function parseParams(values: ReturnType<typeof parseArgs>['values']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of arr(values, 'params')) {
    const index = entry.indexOf('=');
    if (index === -1) throw usageError(`--params expects name=value, got "${entry}"`);
    out[entry.slice(0, index).trim()] = entry.slice(index + 1).trim();
  }
  return out;
}

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const root = str(parsed.values, 'root') || parsed.positionals[0] || '.';
  const sessionDir = str(parsed.values, 'session') || join(root, '.redesign-session');
  const baseUrl = str(parsed.values, 'base-url') || undefined;
  const platform = str(parsed.values, 'platform', 'auto');
  const started = Date.now();

  logger.step(`scanning ${root}`);
  const result = discoverProject({
    root,
    ...(baseUrl ? { baseUrl } : {}),
    include: arr(parsed.values, 'include'),
    exclude: arr(parsed.values, 'exclude'),
    maxScreens: num(parsed.values, 'max-screens', 0) || undefined,
    maxImportDepth: num(parsed.values, 'max-depth', 3),
    routeParams: parseParams(parsed.values),
    ...(platform !== 'auto' ? { platform: platform as 'web' | 'mobile' | 'manual' } : {}),
  });

  if (!result.manifest.screens.length) {
    throw usageError('no screens discovered', 'check --root/--include, or add screens-input/*.png for manual import');
  }

  const layout = ensureSession(sessionDir, { model: DEFAULT_MODEL, resolution: DEFAULT_RESOLUTION });
  saveManifest(layout.manifestFile, result.manifest);

  const briefPath = layout.briefFile;
  const briefExamplePath = join(layout.session, 'brief.example.json');
  if (!existsSync(briefPath)) {
    const template = briefFromManifest(result.manifest);
    writeTextAtomic(briefExamplePath, briefToJson(template));
    writeTextAtomic(briefPath, briefToJson(template));
    logger.info(`brief scaffolded at ${briefPath} (placeholder intent — refine it before generating)`);
  }
  const brief = readJsonIfExists<unknown>(briefPath);
  const briefCheck = brief ? validateBrief(brief) : { ok: false, errors: ['missing'] };

  const estimate = estimateBatchCost({
    screens: result.manifest.screens.length,
    variantsPerScreen: 3,
    resolution: DEFAULT_RESOLUTION,
  });
  const lines = describeDiscovery(result);
  for (const line of lines) logger.info(line);
  if (result.manifest.warnings.length) for (const warning of result.manifest.warnings) logger.warn(warning);
  logger.info(`manifest: ${layout.manifestFile}`);
  logger.info(
    `estimated generation cost: $${estimate.total.toFixed(3)} for ${estimate.images} images at ${estimate.resolution} (~$${estimate.perScreen.toFixed(3)}/screen)`,
  );
  if (!briefCheck.ok) logger.warn(`brief is not ready: ${briefCheck.errors.join('; ')}`);

  logger.result({
    ok: true,
    manifestPath: layout.manifestFile,
    sessionDir: layout.session,
    briefPath,
    framework: result.manifest.framework,
    language: result.manifest.language,
    platform: result.manifest.platform,
    screens: result.manifest.screens.map((screen) => ({
      id: screen.id,
      name: screen.name,
      route: screen.route,
      entryFile: screen.entryFile,
      componentFiles: screen.componentFiles,
      styleFiles: screen.styleFiles,
      captureUrl: screen.capture.url,
    })),
    designTokens: {
      colors: Object.keys(result.designSystem.tokens.colors).length,
      fonts: Object.keys(result.designSystem.tokens.fonts).length,
      radii: Object.keys(result.designSystem.tokens.radii).length,
    },
    warnings: result.manifest.warnings,
    estimate,
    elapsedMs: Date.now() - started,
  });
  return 0;
});
