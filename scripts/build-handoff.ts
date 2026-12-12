#!/usr/bin/env node
/**
 * Phase 4 — compile the approved variants into redesign-handoff/.
 *
 * Deterministic and offline: it never invents a file path, it only references
 * what manifest.json actually mapped. Run it from the gallery button or by hand.
 */

import { join } from 'node:path';
import {
  bool,
  createLogger,
  num,
  parseArgs,
  printHelpAndExit,
  runCli,
  str,
  usageError,
  type CliMeta,
  type CliSpec,
} from './lib/cli.ts';
import { loadManifest } from './lib/manifest.ts';
import { ensureSession, readJsonIfExists, updateSession } from './lib/paths.ts';
import { loadDecisions, summarizeDecisions } from './lib/decisions.ts';
import { loadBrief } from './lib/brief-io.ts';
import { buildHandoff } from './lib/handoff.ts';

const META: CliMeta = {
  name: 'build-handoff',
  summary: 'export the approved redesign as an executable handoff folder',
  usage: 'node scripts/build-handoff.ts --session <dir> [--out <dir>] [options]',
  description:
    'Reads decisions.json, copies the approved reference image and the original screenshot, and writes INDEX.md, DESIGN_DELTA.md, manifest.approved.json plus per-screen INSTRUCTIONS.md, code-changes.json and navigation.spec.ts (or a Maestro flow for mobile). Only approved screens are exported.',
  examples: [
    'node scripts/build-handoff.ts --session .redesign-session',
    'node scripts/build-handoff.ts --session .redesign-session --out ../redesign-handoff --json',
    'node scripts/build-handoff.ts --session .redesign-session --allow-incomplete',
  ],
};

const SPEC: CliSpec = {
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory' },
  manifest: { type: 'string', placeholder: '<file>', desc: 'explicit manifest path' },
  brief: { type: 'string', placeholder: '<file>', desc: 'design brief (default <session>/brief.json)' },
  out: { type: 'string', placeholder: '<dir>', desc: 'output folder (default <root>/redesign-handoff)' },
  'allow-incomplete': { type: 'boolean', desc: 'export even if not every screen was reviewed' },
  'require-complete': { type: 'boolean', desc: 'fail unless decisions.json is marked completed' },
  'min-approved': { type: 'number', default: 1, placeholder: '<n>', desc: 'fail when fewer screens were approved' },
  open: { type: 'boolean', desc: 'print the absolute path of INDEX.md at the end' },
};

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const sessionArg = str(parsed.values, 'session');
  if (!sessionArg) throw usageError('missing --session', 'example: --session .redesign-session');
  const layout = ensureSession(sessionArg);
  const manifest = loadManifest(str(parsed.values, 'manifest') || layout.manifestFile);
  const brief = loadBrief(str(parsed.values, 'brief') || layout.briefFile, manifest);
  const decisions = loadDecisions(layout.decisionsFile);
  const summary = summarizeDecisions(manifest, decisions);
  const outDir = str(parsed.values, 'out') || layout.handoffDir;

  if (bool(parsed.values, 'require-complete') && decisions.status !== 'completed') {
    throw usageError('review is not complete', 'finish the review in the gallery (or pass --allow-incomplete)');
  }
  if (!summary.approved) {
    throw usageError('no approved screens yet', 'open the gallery, approve at least one variant, then export again');
  }
  if (summary.approved < num(parsed.values, 'min-approved', 1)) {
    throw usageError(`only ${summary.approved} approved screen(s); --min-approved is ${parsed.values['min-approved']}`);
  }
  if (summary.pending && !bool(parsed.values, 'allow-incomplete')) {
    logger.warn(`${summary.pending} screen(s) still pending — exporting only the approved ones`);
  }

  const sessionMeta = readJsonIfExists<{ model?: string; resolution?: string; intent?: string }>(layout.sessionFile);
  const result = await buildHandoff({
    sessionDir: layout.session,
    outDir,
    manifest,
    decisions,
    brief,
    model: sessionMeta?.model ?? 'google/gemini-nano-banana-3',
    resolution: sessionMeta?.resolution ?? '2K',
    ...(sessionMeta?.intent ? { intent: sessionMeta.intent } : {}),
  });
  updateSession(layout.session, { status: 'handoff' });

  logger.step(`handoff → ${result.outDir}`);
  logger.info(`approved screens: ${result.approved} · cancelled: ${result.skipped} · cost $${result.totalCost.toFixed(3)}`);
  logger.info(`index: ${result.indexPath}`);
  logger.info(`design system: ${result.designDeltaPath}`);
  for (const screen of result.screens) logger.info(`  ${screen.screenId} → ${screen.dir} (variant ${screen.variant})`);
  for (const warning of result.warnings) logger.warn(warning);
  if (bool(parsed.values, 'open')) process.stdout.write(`${result.indexPath}\n`);

  logger.result({
    ok: result.ok,
    outDir: result.outDir,
    indexPath: result.indexPath,
    designDeltaPath: result.designDeltaPath,
    approved: result.approved,
    cancelled: result.skipped,
    totalCost: result.totalCost,
    screens: result.screens,
    warnings: result.warnings,
  });
  return result.ok ? 0 : 1;
});
