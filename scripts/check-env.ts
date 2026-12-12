#!/usr/bin/env node
/**
 * Phase 0 — preflight: runtime, dependencies, key and model capabilities.
 * Uses only free GET endpoints; never spends credits.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  bool,
  createLogger,
  num,
  parseArgs,
  printHelpAndExit,
  runCli,
  str,
  type CliMeta,
  type CliSpec,
} from './lib/cli.ts';
import { DEFAULT_MODEL, DEFAULT_RESOLUTION, OpenRouterError, apiKeyFromEnv, getImageEndpoints, getKeyInfo } from './lib/openrouter.ts';
import { estimateBatchCost } from './lib/openrouter.ts';
import { ensureSession, readJsonIfExists } from './lib/paths.ts';
import { loadManifest } from './lib/manifest.ts';

const META: CliMeta = {
  name: 'check-env',
  summary: 'preflight the runtime, API key and Nano Banana 3 capabilities',
  usage: 'node scripts/check-env.ts [options]',
  description:
    'Validates Node >= 24, sharp, optional Playwright + Chromium, OPENROUTER_API_KEY, the per-key limit, the model slug and the exact parameters the provider advertises. Free: only GET requests, no image is generated.',
  examples: ['node scripts/check-env.ts', 'node scripts/check-env.ts --session .redesign-session --json', 'node scripts/check-env.ts --no-network'],
};

const SPEC: CliSpec = {
  model: { type: 'string', default: DEFAULT_MODEL, placeholder: '<slug>', desc: 'image model slug to validate' },
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory to inspect' },
  res: { type: 'string', default: DEFAULT_RESOLUTION, choices: ['1K', '2K', '4K', '8K'], desc: 'resolution used for the cost estimate' },
  'no-network': { type: 'boolean', desc: 'skip OpenRouter calls (offline smoke test)' },
  'base-url': { type: 'string', desc: 'override the OpenRouter base URL' },
};

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, required = true): void => {
    checks.push({ name, ok, detail, required });
    logger.info(`${ok ? '✓' : required ? '✖' : '!'} ${name}: ${detail}`);
  };

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 24, `${process.versions.node} (need >= 24 for native TypeScript)`);

  try {
    const sharp = await import('sharp');
    add('sharp', true, `libvips ${sharp.default.versions.vips ?? 'ok'}`);
  } catch {
    add('sharp', false, 'not installed — run npm install');
  }

  try {
    const playwright = await import('playwright');
    let executable = '';
    try {
      executable = playwright.chromium.executablePath();
    } catch {
      executable = '';
    }
    add('playwright', true, executable && existsSync(executable) ? `chromium ${executable}` : 'package present, browsers missing (npx playwright install chromium)', false);
  } catch {
    add('playwright', false, 'optional dependency missing — web capture unavailable (npm install)', false);
  }

  let apiKey: string | undefined;
  try {
    apiKey = apiKeyFromEnv();
    add('OPENROUTER_API_KEY', true, `present (${apiKey.slice(0, 10)}…)`);
  } catch (error) {
    add('OPENROUTER_API_KEY', false, (error as Error).message, false);
  }

  const model = str(parsed.values, 'model', DEFAULT_MODEL);
  let supported: string[] = [];
  let providers: string[] = [];
  if (!bool(parsed.values, 'no-network') && apiKey) {
    const cfg = { apiKey, ...(str(parsed.values, 'base-url') ? { baseUrl: str(parsed.values, 'base-url') } : {}) };
    try {
      const keyInfo = await getKeyInfo(cfg);
      add(
        'key',
        true,
        `label ${keyInfo.label ?? '(unnamed)'} · usage $${(keyInfo.usage ?? 0).toFixed(3)} · cap ${
          keyInfo.limitRemaining ?? keyInfo.limit ?? 'unlimited'
        }${keyInfo.isFreeTier ? ' · FREE TIER' : ''}`,
      );
      logger.info('  note: /key exposes the per-key cap, not account credit — it can be null on an uncapped key');
    } catch (error) {
      add('key', false, error instanceof OpenRouterError ? error.message : String(error));
    }
    try {
      const endpoints = await getImageEndpoints(cfg, model);
      providers = endpoints.endpoints.map((endpoint) => endpoint.tag);
      supported = [...new Set(endpoints.endpoints.flatMap((endpoint) => endpoint.supportedParameters))].sort();
      add('model', providers.length > 0, `${model} served by ${providers.join(', ') || 'no provider'}`);
      const wants = ['resolution', 'size', 'aspect_ratio', 'input_references', 'output_format', 'background', 'n'];
      const present = wants.filter((param) => supported.includes(param));
      add('parameters', present.includes('input_references'), `supported: ${supported.join(', ') || '(unknown)'}`);
      logger.info(`  image-relevant params present: ${present.join(', ')}`);
      if (supported.length && !supported.includes('resolution') && supported.includes('size')) {
        logger.info('  this model advertises "size" instead of "resolution" — generate-variants adapts automatically');
      }
    } catch (error) {
      add('model', false, error instanceof Error ? error.message : String(error));
    }
  } else {
    logger.warn('network checks skipped');
  }

  const sessionArg = str(parsed.values, 'session');
  if (sessionArg) {
    const layout = ensureSession(sessionArg);
    const manifestPath = layout.manifestFile;
    if (existsSync(manifestPath)) {
      const manifest = loadManifest(manifestPath);
      add('session', true, `${manifest.screens.length} screens discovered in ${layout.session}`);
      const captured = manifest.screens.filter((screen) => screen.beforeFile).length;
      const variants = existsSync(layout.variantsDir)
        ? readdirSync(layout.variantsDir).reduce((sum, dir) => sum + (existsSync(join(layout.variantsDir, dir)) ? readdirSync(join(layout.variantsDir, dir)).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).length : 0), 0)
        : 0;
      const estimate = estimateBatchCost({ screens: manifest.screens.length, resolution: str(parsed.values, 'res', DEFAULT_RESOLUTION) });
      logger.info(`  captured ${captured}/${manifest.screens.length} · variants on disk ${variants} · estimate $${estimate.total.toFixed(3)}`);
    } else {
      add('session', false, `no manifest at ${layout.session}`, false);
    }
    const brief = readJsonIfExists<{ intent?: string }>(layout.briefFile);
    if (brief?.intent) logger.info(`  brief intent: ${brief.intent}`);
  }

  const requiredFailed = checks.filter((check) => check.required && !check.ok);
  const optionalFailed = checks.filter((check) => !check.required && !check.ok);
  logger.result({
    ok: requiredFailed.length === 0,
    checks,
    model,
    providers,
    supportedParameters: supported,
    res: str(parsed.values, 'res', DEFAULT_RESOLUTION),
    warnings: optionalFailed.map((check) => `${check.name}: ${check.detail}`),
  });
  return requiredFailed.length ? 1 : 0;
});
