#!/usr/bin/env node
/**
 * Phase 1b — deterministic web screenshots + accessibility snapshots.
 *
 * Invariants: real readiness (fonts, skeleton disappearance), animations off,
 * PII masked fail-closed, long pages sliced below Chromium's texture limit and
 * never a silent failure — every screen is accounted for in the manifest.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  arr,
  bool,
  createLogger,
  num,
  parseArgs,
  printHelpAndExit,
  runCli,
  str,
  usageError,
  StudioError,
  EXIT,
  type CliMeta,
  type CliSpec,
} from './lib/cli.ts';
import { loadManifest, saveManifest, type Manifest, type ScreenRecord } from './lib/manifest.ts';
import { ensureDir, ensureSession, readJsonIfExists, updateSession, writeJsonAtomic, writeTextAtomic } from './lib/paths.ts';
import { encodePng, probeImage } from './lib/image.ts';
import {
  DEFAULT_MASK_SELECTORS,
  FREEZE_CSS,
  UNSTICK_CSS,
  isWebScreen,
  parseAriaSnapshot,
  planSlices,
  redactionScript,
  summarizeMaskAudit,
  type MaskAudit,
} from './lib/capture.ts';

const META: CliMeta = {
  name: 'capture-web',
  summary: 'photograph every web screen with Playwright (masked, deterministic)',
  usage: 'node scripts/capture-web.ts [--session <dir>] [--base-url <url>] [options]',
  description:
    'Reads manifest.json, opens each web route with Chromium, waits for real readiness, masks PII, freezes animations, captures before.png and stores a compact accessibility snapshot used later to preserve the exact UI strings.',
  examples: [
    'node scripts/capture-web.ts --base-url http://localhost:3000',
    'node scripts/capture-web.ts --only home,accounts --full-page',
    'node scripts/capture-web.ts --storage-state .auth/state.json --mask ".pii,[data-pii]"',
  ],
};

const SPEC: CliSpec = {
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory (default <root>/.redesign-session)' },
  manifest: { type: 'string', placeholder: '<file>', desc: 'explicit manifest path' },
  'base-url': { type: 'string', placeholder: '<url>', desc: 'override the base URL for every screen' },
  only: { type: 'array', placeholder: '<id,id>', desc: 'capture only these screen ids/routes' },
  'skip-existing': { type: 'boolean', desc: 'do not re-capture screens that already have before.png' },
  'full-page': { type: 'boolean', desc: 'capture the whole scrollable page (sliced when very long)' },
  'mask': { type: 'array', placeholder: '<css,css>', desc: 'extra PII selectors to mask' },
  'no-redact': { type: 'boolean', desc: 'disable text-level redaction (email/CPF/card/phone)' },
  'storage-state': { type: 'string', placeholder: '<file>', desc: 'Playwright storageState JSON for authenticated screens' },
  headers: { type: 'string', placeholder: '<json>', desc: 'extra HTTP headers as a JSON object' },
  locale: { type: 'string', placeholder: '<xx-YY>', desc: 'override the browser locale' },
  'device-scale': { type: 'number', default: 1, placeholder: '<n>', desc: 'deviceScaleFactor (1 yields aligned 16:9 pixels)' },
  'color-scheme': { type: 'string', choices: ['light', 'dark', 'no-preference'], desc: 'emulate prefers-color-scheme (default: browser default)' },
  'require-mask': { type: 'array', placeholder: '<css>', desc: 'abort the screen if this selector matches nothing (fail-closed)' },
  timeout: { type: 'number', default: 30_000, placeholder: '<ms>', desc: 'per-navigation timeout' },
  'settle-ms': { type: 'number', default: 400, placeholder: '<ms>', desc: 'extra settle time after readiness' },
  'skeleton-selector': { type: 'string', placeholder: '<css>', desc: 'extra selector that must disappear before the shot' },
  viewport: { type: 'string', placeholder: '<WxH>', desc: 'force viewport, e.g. 1440x810' },
  'no-a11y': { type: 'boolean', desc: 'skip the accessibility snapshot' },
  'dry-run': { type: 'boolean', desc: 'list what would be captured without launching a browser' },
};

interface CaptureOutcome {
  screenId: string;
  ok: boolean;
  files: string[];
  bytes: number;
  masked: MaskAudit[];
  redacted: number;
  a11yHeadings: number;
  error?: string;
}

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const sessionArg = str(parsed.values, 'session');
  const manifestArg = str(parsed.values, 'manifest');
  if (!sessionArg && !manifestArg) {
    throw usageError('missing --session (or --manifest)', 'run discover-screens.ts first; it creates .redesign-session/');
  }
  const layout = ensureSession(sessionArg || join(process.cwd(), '.redesign-session'));
  const manifestPath = manifestArg || layout.manifestFile;
  const manifest = loadManifest(manifestPath);
  const baseOverride = str(parsed.values, 'base-url');
  const only = new Set(arr(parsed.values, 'only'));
  const viewportOverride = str(parsed.values, 'viewport');

  let viewportFromFlag: { width: number; height: number } | undefined;
  if (viewportOverride) {
    const match = /^(\d+)x(\d+)$/.exec(viewportOverride);
    if (!match) throw usageError(`--viewport must look like 1440x810, got "${viewportOverride}"`);
    viewportFromFlag = { width: Number(match[1]), height: Number(match[2]) };
  }

  const candidates = manifest.screens.filter((screen) => isWebScreen(screen.platform) && (!only.size || only.has(screen.id) || only.has(screen.route)));
  if (!candidates.length) throw usageError('no web screens matched', 'check --only and manifest.platform');

  if (bool(parsed.values, 'dry-run')) {
    for (const screen of candidates) logger.info(`${screen.id} ${screen.capture.url ?? '(no url)'}`);
    logger.result({ ok: true, dryRun: true, screens: candidates.map((s) => ({ id: s.id, url: s.capture.url })) });
    return 0;
  }

  let playwright: typeof import('playwright');
  try {
    playwright = await import('playwright');
  } catch {
    throw new StudioError('Playwright is not installed', {
      code: EXIT.USAGE,
      hint: 'run "npm install" in the skill folder (playwright is an optional dependency)',
    });
  }

  const maskSelectors = [...DEFAULT_MASK_SELECTORS, ...arr(parsed.values, 'mask')];
  const timeout = num(parsed.values, 'timeout', 30_000);
  const settleMs = num(parsed.values, 'settle-ms', 400);
  const fullPage = bool(parsed.values, 'full-page');
  const redact = !bool(parsed.values, 'no-redact');
  const wantA11y = !bool(parsed.values, 'no-a11y');
  const skipExisting = bool(parsed.values, 'skip-existing');
  const deviceScale = num(parsed.values, 'device-scale', 1);
  const storageState = str(parsed.values, 'storage-state');
  const locale = str(parsed.values, 'locale');
  const skeletonSelector = str(parsed.values, 'skeleton-selector');
  const colorScheme = str(parsed.values, 'color-scheme');
  const requiredMasks = arr(parsed.values, 'require-mask');
  const headers = str(parsed.values, 'headers');
  let extraHeaders: Record<string, string> = {};
  if (headers) {
    try {
      extraHeaders = JSON.parse(headers) as Record<string, string>;
    } catch {
      throw usageError('--headers must be valid JSON');
    }
  }

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    throw new StudioError(`could not launch Chromium: ${(error as Error).message}`, {
      code: EXIT.USAGE,
      hint: 'run "npx playwright install chromium" (the version must match the installed playwright package)',
    });
  }

  const outcomes: CaptureOutcome[] = [];
  try {
    for (const [index, screen] of candidates.entries()) {
      const screenDir = ensureDir(join(layout.screensDir, screen.id));
      const beforePath = join(screenDir, 'before.png');
      if (skipExisting && existsSync(beforePath)) {
        logger.info(`[${index + 1}/${candidates.length}] ${screen.id} — already captured, skipped`);
        continue;
      }
      const viewport = viewportFromFlag ?? screen.capture.viewport ?? { width: 1440, height: 810 };
      const url = resolveUrl(screen, baseOverride);
      logger.step(`[${index + 1}/${candidates.length}] ${screen.id} → ${url}`);

      const context = await browser.newContext({
        viewport,
        deviceScaleFactor: deviceScale,
        ...(storageState ? { storageState } : {}),
        ...(locale ? { locale } : {}),
        ...(Object.keys(extraHeaders).length ? { extraHTTPHeaders: extraHeaders } : {}),
        reducedMotion: 'reduce',
        ...(colorScheme && colorScheme !== 'no-preference' ? { colorScheme: colorScheme as 'light' | 'dark' } : {}),
      });
      const page = await context.newPage();
      const outcome: CaptureOutcome = {
        screenId: screen.id,
        ok: false,
        files: [],
        bytes: 0,
        masked: [],
        redacted: 0,
        a11yHeadings: 0,
      };
      try {
        await navigateWithFallback(page, screen, url, baseOverride, timeout);
        await page.addStyleTag({ content: FREEZE_CSS });
        if (fullPage) await page.addStyleTag({ content: UNSTICK_CSS });
        await waitForReadiness(page, screen, { timeout, settleMs, skeletonSelector });

        if (wantA11y) {
          const a11y = await collectA11y(page);
          screen.a11y = a11y.snapshot;
          outcome.a11yHeadings = a11y.snapshot.headings.length;
          writeJsonAtomic(join(screenDir, 'a11y.json'), { snapshot: a11y.snapshot, roles: a11y.roles, raw: a11y.raw });
          logger.info(`a11y: ${a11y.snapshot.headings.length} headings, ${a11y.snapshot.navItems.length} nav items, ${a11y.snapshot.ctas.length} actions`);
        }

        const audit: MaskAudit[] = [];
        for (const selector of maskSelectors) {
          const count = await page.locator(selector).count().catch(() => 0);
          audit.push({ selector, matches: count });
        }
        for (const required of requiredMasks) {
          const count = await page.locator(required).count().catch(() => 0);
          if (count === 0) {
            throw new StudioError(`required PII mask "${required}" matched nothing on ${screen.id}`, {
              hint: 'the page layout changed or the screen is unauthenticated — refusing to capture unmasked data',
            });
          }
        }
        outcome.masked = audit;
        logger.info(`mask: ${summarizeMaskAudit(audit)}`);

        if (redact) {
          outcome.redacted = await page.evaluate(redactionScript());
          if (outcome.redacted) logger.info(`redacted ${outcome.redacted} sensitive text node(s)`);
        }

        if (fullPage) await preScroll(page);

        const metric = await page.evaluate(() => ({
          height: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
          width: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
          background: getComputedStyle(document.body).backgroundColor,
        }));
        const maskLocators = maskSelectors.map((selector) => page.locator(selector));
        const slices = planSlices(metric.height, viewport.height, { fullPage });
        for (const slice of slices) {
          await page.evaluate((y) => window.scrollTo(0, y), slice.y);
          await page.waitForTimeout(120);
          const shot = await page.screenshot({
            animations: 'disabled',
            caret: 'hide',
            fullPage: slice.fullPage,
            type: 'png',
            mask: maskLocators,
            maskColor: metric.background && metric.background !== 'rgba(0, 0, 0, 0)' ? metric.background : '#0B0E13',
          });
          const encoded = await encodePng(shot);
          const file = slices.length === 1 ? beforePath : join(screenDir, `before-${slice.index + 1}.png`);
          writeFileSync(file, encoded);
          outcome.files.push(file);
          outcome.bytes += encoded.byteLength;
        }
        await page.evaluate(() => window.scrollTo(0, 0));

        const info = await probeImage(readFileSync(outcome.files[0] as string));
        screen.beforeFile = `screens/${screen.id}/${outcome.files[0]?.split(/[\\/]/).pop()}`;
        screen.capturedWith = 'playwright';
        screen.capturedAt = new Date().toISOString();
        screen.imageSize = { width: info.width, height: info.height };
        if (slices.length > 1) {
          screen.notes = `${screen.notes ? `${screen.notes} · ` : ''}page sliced into ${slices.length} images; before.png is slice 1`;
        }
        outcome.ok = true;
        logger.info(`captured ${info.width}×${info.height} (${Math.round(outcome.bytes / 1024)} KB)`);
      } catch (error) {
        outcome.error = error instanceof Error ? error.message : String(error);
        logger.error(`${screen.id}: ${outcome.error}`);
      } finally {
        await context.close().catch(() => undefined);
      }
      outcomes.push(outcome);
      writeJsonAtomic(join(screenDir, 'recipe.json'), { screen: screen.id, url, capture: screen.capture, capturedAt: new Date().toISOString() });
      saveManifest(manifestPath, manifest);
    }
  } finally {
    await browser.close().catch(() => undefined);
  }

  const ok = outcomes.filter((outcome) => outcome.ok).length;
  const failed = outcomes.filter((outcome) => !outcome.ok);
  const manifestScreens = candidates.length;
  updateSession(layout.session, {
    status: failed.length ? 'discovered' : 'captured',
    stats: { ...(readJsonIfExists<{ stats?: Record<string, unknown> }>(layout.sessionFile)?.stats ?? {}), captured: ok },
  });
  logger.result({
    ok: failed.length === 0,
    captured: ok,
    failed: failed.map((outcome) => ({ screenId: outcome.screenId, error: outcome.error })),
    screens: manifestScreens,
    manifestPath,
  });
  if (failed.length) {
    throw new StudioError(`${failed.length} screen(s) failed to capture`, {
      hint: failed.map((outcome) => `${outcome.screenId}: ${outcome.error}`).join(' | '),
    });
  }
  return 0;
});

function resolveUrl(screen: ScreenRecord, baseOverride: string): string {
  if (baseOverride) {
    const base = baseOverride.replace(/\/+$/, '');
    return `${base}${screen.route === '/' ? '/' : screen.route}`;
  }
  const url = screen.capture.url;
  if (!url) {
    throw new StudioError(`screen "${screen.id}" has no capture URL`, {
      code: EXIT.USAGE,
      hint: 'pass --base-url http://localhost:PORT',
    });
  }
  return url;
}

async function navigateWithFallback(
  page: import('playwright').Page,
  screen: ScreenRecord,
  url: string,
  baseOverride: string,
  timeout: number,
): Promise<void> {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  const status = response?.status() ?? 0;
  const fallback =
    screen.capture.fallbackUrl ??
    (baseOverride ? `${baseOverride.replace(/\/+$/, '')}/${screen.entryFile ?? ''}` : undefined);
  if (status >= 400 && fallback) {
    await page.goto(fallback, { waitUntil: 'domcontentloaded', timeout });
    return;
  }
  if (status >= 400) {
    throw new StudioError(`HTTP ${status} opening ${url}`, {
      hint: 'start the app server and pass --base-url; check that the route exists',
    });
  }
}

async function waitForReadiness(
  page: import('playwright').Page,
  screen: ScreenRecord,
  options: { timeout: number; settleMs: number; skeletonSelector: string },
): Promise<void> {
  await page.evaluate(() => (document as Document & { fonts?: FontFaceSet }).fonts?.ready).catch(() => undefined);
  if (screen.capture.waitForSelector) {
    await page.locator(screen.capture.waitForSelector).first().waitFor({ state: 'visible', timeout: options.timeout });
  }
  const skeletonSelectors = [
    options.skeletonSelector,
    '.skeleton',
    '[data-skeleton]',
    '[aria-busy="true"]',
    '[data-testid="skeleton"]',
  ].filter(Boolean);
  for (const selector of skeletonSelectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count().catch(() => 0)) > 0) {
      await locator.waitFor({ state: 'hidden', timeout: Math.min(options.timeout, 15_000) }).catch(() => undefined);
    }
  }
  await page.waitForLoadState('networkidle', { timeout: Math.min(options.timeout, 10_000) }).catch(() => undefined);
  await page.waitForTimeout(options.settleMs);
}

async function preScroll(page: import('playwright').Page): Promise<void> {
  await page.evaluate(async () => {
    const step = Math.max(240, window.innerHeight * 0.8);
    const height = document.documentElement.scrollHeight;
    for (let y = 0; y < height; y += step) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    window.scrollTo(0, 0);
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
}

interface CollectedA11y {
  snapshot: import('./lib/manifest.ts').A11ySnapshot;
  roles: Record<string, string[]>;
  raw: string;
}

async function collectA11y(page: import('playwright').Page): Promise<CollectedA11y> {
  let raw = '';
  try {
    const body = page.locator('body');
    const ariaSnapshot = (body as unknown as { ariaSnapshot?: () => Promise<string> }).ariaSnapshot;
    if (typeof ariaSnapshot === 'function') {
      raw = await ariaSnapshot.call(body);
    }
  } catch {
    raw = '';
  }
  if (!raw.trim()) {
    raw = await page.evaluate(() => {
      const lines: string[] = [];
      const push = (role: string, name: string): void => {
        if (name) lines.push(`- ${role} "${name.replace(/"/g, '\\"')}"`);
      };
      for (const element of Array.from(document.querySelectorAll('h1,h2,h3'))) push('heading', element.textContent?.trim() ?? '');
      for (const element of Array.from(document.querySelectorAll('a'))) push('link', element.textContent?.trim() ?? '');
      for (const element of Array.from(document.querySelectorAll('button'))) push('button', element.textContent?.trim() ?? '');
      for (const element of Array.from(document.querySelectorAll('label'))) push('textbox', element.textContent?.trim() ?? '');
      return lines.join('\n');
    });
  }
  const parsed = parseAriaSnapshot(raw);
  if (!parsed.snapshot.headings.length && !parsed.snapshot.navItems.length) {
    const fallback = await page.evaluate(() => {
      const text = (selector: string): string[] =>
        Array.from(document.querySelectorAll(selector))
          .map((element) => (element.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter((value) => value.length > 0 && value.length <= 100);
      return {
        headings: text('h1,h2,h3').slice(0, 10),
        navItems: text('nav a').slice(0, 14),
        ctas: text('button').slice(0, 10),
        labels: text('label').slice(0, 12),
      };
    });
    return { snapshot: fallback, roles: parsed.roles, raw };
  }
  return { snapshot: parsed.snapshot, roles: parsed.roles, raw };
}
