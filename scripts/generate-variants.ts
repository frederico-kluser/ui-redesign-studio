#!/usr/bin/env node
/**
 * Phase 2 — generate three visually distinct variants per screen with
 * google/gemini-nano-banana-3 (OpenRouter Images API).
 *
 * Safety rails: cost estimate + explicit --yes, --max-budget-usd, per-image
 * checkpoint (resumable), magic-byte format detection, 402/403/429/5xx
 * classification, style-anchor wave 2 and a full offline --mock mode.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  arr,
  bool,
  createLogger,
  needsHuman,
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
import { ensureDir, ensureSession, readJsonIfExists, updateSession, writeJsonAtomic, appendJsonl } from './lib/paths.ts';
import { loadBrief } from './lib/brief-io.ts';
import {
  VARIANTS,
  compileScreenPrompts,
  type CompiledPrompt,
  type DesignBrief,
  type VariantId,
} from './lib/prompt.ts';
import {
  BudgetTracker,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  DEFAULT_RESOLUTION,
  OpenRouterError,
  apiKeyFromEnv,
  estimateBatchCost,
  generateImage,
  getImageEndpoints,
  getKeyInfo,
  type EndpointsInfo,
  type OpenRouterOptions,
} from './lib/openrouter.ts';
import {
  cropPadding,
  encodePng,
  extensionForFormat,
  makePlaceholder,
  paletteDrift,
  prepareReference,
  probeImage,
  samplePalette,
  sniffImageFormat,
  type ModelAspectRatio,
} from './lib/image.ts';
import { runPool } from './lib/pool.ts';
import { variantFile, listVariantRecords, type VariantMeta } from './lib/variants.ts';

const META: CliMeta = {
  name: 'generate-variants',
  summary: 'generate 3 redesign variants per screen with Nano Banana 3',
  usage: 'node scripts/generate-variants.ts [--session <dir>] [--mock|--yes] [options]',
  description:
    'Compiles a deterministic prompt per screen/variant from brief.json + the accessibility snapshot, then calls POST /api/v1/images with the screenshot as input reference. Writes one image per variant plus meta (cost, provider, palette drift) and is fully resumable: existing files are skipped unless --force.',
  examples: [
    'node scripts/generate-variants.ts --estimate-only',
    'node scripts/generate-variants.ts --mock --force',
    'node scripts/generate-variants.ts --yes --res 2K --max-budget-usd 3',
    'node scripts/generate-variants.ts --yes --only home --concurrency 3',
    'node scripts/generate-variants.ts --yes --use-anchor --anchor home --anchor-variant B',
  ],
};

const SPEC: CliSpec = {
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory (default ./.redesign-session)' },
  brief: { type: 'string', placeholder: '<file>', desc: 'design brief JSON (default <session>/brief.json)' },
  model: { type: 'string', default: DEFAULT_MODEL, placeholder: '<slug>', desc: 'image model slug' },
  'fallback-model': { type: 'string', default: DEFAULT_FALLBACK_MODEL, placeholder: '<slug>', desc: 'used when the primary slug is unavailable' },
  res: { type: 'string', default: DEFAULT_RESOLUTION, choices: ['1K', '2K', '4K', '8K'], desc: 'output resolution tier' },
  variants: { type: 'array', default: ['A', 'B', 'C'], placeholder: '<A,B,C>', desc: 'which variants to generate' },
  only: { type: 'array', placeholder: '<id,id>', desc: 'restrict to these screen ids/routes' },
  concurrency: { type: 'number', default: 5, placeholder: '<n>', desc: 'parallel API calls (1-8)' },
  'max-budget-usd': { type: 'number', placeholder: '<usd>', desc: 'hard budget guard for this run' },
  yes: { type: 'boolean', alias: 'y', desc: 'confirm the estimated spend and call the API' },
  mock: { type: 'boolean', desc: 'generate deterministic offline placeholders (no credits)' },
  'estimate-only': { type: 'boolean', desc: 'print the cost estimate and exit' },
  'dry-run': { type: 'boolean', desc: 'compile prompts and list the plan without writing images' },
  force: { type: 'boolean', desc: 'regenerate variants that already exist' },
  'use-anchor': { type: 'boolean', desc: 'wave 2: pass an approved variant as style anchor (Image 2)' },
  anchor: { type: 'string', placeholder: '<screenId>', desc: 'screen whose approved variant is the style anchor' },
  'anchor-variant': { type: 'string', default: 'B', choices: ['A', 'B', 'C'], desc: 'which variant of the anchor screen to use' },
  'from-requests': { type: 'boolean', desc: 'process regenerate-requests.json written by the gallery' },
  'output-format': { type: 'string', default: 'png', choices: ['png', 'jpeg', 'webp'], desc: 'requested output format when supported' },
  aspect: { type: 'string', default: 'auto', choices: ['auto', '16:9', '9:16', '4:3', '3:4', '1:1', '21:9', '3:2', '2:3', '5:4', '4:5', '4:1', '1:4', '8:1', '1:8'], desc: 'force an aspect preset (auto = nearest preset to the screenshot)' },
  fit: { type: 'string', default: 'pad', choices: ['pad', 'crop'], desc: 'how to reach the aspect preset (pad keeps zero distortion)' },
  'max-edge': { type: 'number', default: 2048, placeholder: '<px>', desc: 'longest edge of the reference sent to the model' },
  quality: { type: 'number', default: 90, placeholder: '<1-100>', desc: 'WebP quality of the reference' },
  timeout: { type: 'number', default: 240_000, placeholder: '<ms>', desc: 'per-call timeout' },
  retries: { type: 'number', default: 4, placeholder: '<n>', desc: 'attempts per image (429/502/network)' },
  'no-qa': { type: 'boolean', desc: 'skip palette drift analysis of generated images' },
  'crop-back': { type: 'boolean', default: true, desc: 'remove padding added to the reference before generation' },
  'base-url': { type: 'string', desc: 'override the OpenRouter base URL (testing only)' },
};

interface Task {
  screen: ScreenRecord;
  variant: VariantId;
  prompt: CompiledPrompt;
  hasAnchor: boolean;
  extraPrompt?: string;
}

interface TaskOutcome {
  screenId: string;
  variant: VariantId;
  status: 'generated' | 'skipped' | 'failed' | 'mock';
  file?: string;
  cost?: number;
  error?: string;
}

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const sessionArg = str(parsed.values, 'session') || join(process.cwd(), '.redesign-session');
  const layout = ensureSession(sessionArg);
  const manifest = loadManifest(layout.manifestFile);
  const briefFile = str(parsed.values, 'brief') || layout.briefFile;
  const brief = loadBrief(briefFile, manifest);
  const model = str(parsed.values, 'model', DEFAULT_MODEL);
  const resolution = str(parsed.values, 'res', DEFAULT_RESOLUTION);
  const requestedVariants = arr(parsed.values, 'variants').filter((value): value is VariantId => VARIANTS.includes(value as VariantId));
  if (!requestedVariants.length) throw usageError('--variants must contain A, B and/or C');
  const only = new Set(arr(parsed.values, 'only'));
  const screens = manifest.screens.filter((screen) => !only.size || only.has(screen.id) || only.has(screen.route));
  if (!screens.length) throw usageError('no screens matched --only');
  const mock = bool(parsed.values, 'mock');
  const force = bool(parsed.values, 'force');
  const useAnchor = bool(parsed.values, 'use-anchor');
  const anchorScreenId = str(parsed.values, 'anchor') || screens.find((screen) => screen.route === '/')?.id || screens[0]?.id;
  const anchorVariant = str(parsed.values, 'anchor-variant', 'B') as VariantId;
  const anchorPath = anchorScreenId ? variantFile(layout.session, anchorScreenId, anchorVariant) : undefined;
  if (useAnchor && !anchorPath) {
    logger.warn(
      `style anchor not found for ${anchorScreenId} variant ${anchorVariant} — generating without a style anchor`,
    );
  }
  const canAnchor = Boolean(useAnchor && anchorPath);
  const aspect = str(parsed.values, 'aspect', 'auto') as ModelAspectRatio | 'auto';
  const fit = str(parsed.values, 'fit', 'pad') as 'pad' | 'crop';
  const maxEdge = num(parsed.values, 'max-edge', 2048);
  const quality = num(parsed.values, 'quality', 90);
  const retries = Math.max(1, num(parsed.values, 'retries', 4));
  const concurrency = Math.min(8, Math.max(1, num(parsed.values, 'concurrency', 5)));
  const timeout = num(parsed.values, 'timeout', resolution === '4K' || resolution === '8K' ? 300_000 : 240_000);
  const cropBack = parsed.values['crop-back'] !== false;
  const qa = !bool(parsed.values, 'no-qa');

  // Regenerate requests coming from the gallery: override prompt for those pairs.
  const requests = bool(parsed.values, 'from-requests')
    ? readJsonIfExists<{ requests?: { screenId: string; variant: VariantId; promptPatch?: string; processedAt?: string }[] }>(
        layout.requestsFile,
      )?.requests ?? []
    : [];
  const pendingRequests = requests.filter((request) => !request.processedAt);
  const requestMap = new Map<string, string | undefined>();
  for (const request of pendingRequests) requestMap.set(`${request.screenId}:${request.variant}`, request.promptPatch);

  const tasks: Task[] = [];
  for (const screen of screens) {
    const prompts = compileScreenPrompts(screen, brief, canAnchor && screen.id !== anchorScreenId);
    writeJsonAtomic(join(layout.promptsDir, `${screen.id}.json`), {
      screenId: screen.id,
      hasAnchor: canAnchor && screen.id !== anchorScreenId,
      anchor: canAnchor ? { screenId: anchorScreenId, variant: anchorVariant } : null,
      variants: prompts,
    });
    for (const variant of requestedVariants) {
      const prompt = prompts.find((entry) => entry.variant === variant);
      if (!prompt) continue;
      const key = `${screen.id}:${variant}`;
      if (pendingRequests.length && !requestMap.has(key)) continue;
      tasks.push({
        screen,
        variant,
        prompt,
        hasAnchor: canAnchor && screen.id !== anchorScreenId,
        ...(requestMap.get(key) ? { extraPrompt: requestMap.get(key) } : {}),
      });
    }
  }
  if (!tasks.length) throw usageError('no generation tasks (everything filtered out)');

  const estimate = estimateBatchCost({
    screens: screens.length,
    variantsPerScreen: tasks.length / screens.length,
    resolution,
    anchor: canAnchor,
  });
  writeJsonAtomic(join(layout.session, 'estimate.json'), { estimate, tasks: tasks.length, generatedAt: new Date().toISOString() });

  logger.info(`model ${model} · ${resolution} · ${tasks.length} images · concurrency ${concurrency}`);
  logger.info(
    `estimated cost $${estimate.totalMin.toFixed(3)}–$${estimate.totalMax.toFixed(3)} (midpoint $${estimate.total.toFixed(3)}, ~$${estimate.perScreen.toFixed(3)}/screen)`,
  );
  if (canAnchor) logger.info(`style anchor: ${anchorScreenId}/${anchorVariant} (${anchorPath})`);

  if (bool(parsed.values, 'estimate-only')) {
    logger.result({ ok: true, estimate, tasks: tasks.length, mock, model, resolution });
    return 0;
  }
  if (bool(parsed.values, 'dry-run')) {
    for (const task of tasks) {
      logger.info(`${task.screen.id}/${task.variant} ${task.prompt.estimatedInputTokens} input tok · ${task.prompt.prompt.slice(0, 110)}…`);
    }
    logger.result({
      ok: true,
      dryRun: true,
      estimate,
      tasks: tasks.map((task) => ({ screenId: task.screen.id, variant: task.variant, promptFile: join(layout.promptsDir, `${task.screen.id}.json`) })),
    });
    return 0;
  }
  if (!mock && !bool(parsed.values, 'yes')) {
    throw needsHuman(
      `spend confirmation required: ~$${estimate.total.toFixed(3)} for ${tasks.length} images`,
      `review ${join(layout.session, 'estimate.json')}, then re-run with --yes (or use --mock for a free dry run)`,
    );
  }

  const outcomes: TaskOutcome[] = [];
  if (mock) {
    outcomes.push(...(await runMock(tasks, layout.session, brief, logger, force, qa)));
  } else {
    outcomes.push(
      ...(await runReal({
        tasks,
        manifest,
        layoutSession: layout.session,
        model,
        fallbackModel: str(parsed.values, 'fallback-model', DEFAULT_FALLBACK_MODEL),
        resolution,
        aspect,
        fit,
        maxEdge,
        quality,
        retries,
        timeout,
        concurrency,
        force,
        qa,
        cropBack,
        outputFormat: str(parsed.values, 'output-format', 'png') as 'png' | 'jpeg' | 'webp',
        maxBudgetUsd: parsed.values['max-budget-usd'] as number | undefined,
        anchor: canAnchor ? { screenId: anchorScreenId as string, variant: anchorVariant, file: anchorPath as string } : undefined,
        brief,
        logger,
        baseUrl: str(parsed.values, 'base-url') || undefined,
      })),
    );
    saveManifest(layout.manifestFile, manifest);
  }

  // Mark processed regenerate requests.
  if (pendingRequests.length) {
    const processed = requests.map((request) =>
      request.processedAt ? request : { ...request, processedAt: new Date().toISOString() },
    );
    writeJsonAtomic(layout.requestsFile, { requests: processed });
  }

  const generated = outcomes.filter((outcome) => outcome.status === 'generated' || outcome.status === 'mock');
  const failed = outcomes.filter((outcome) => outcome.status === 'failed');
  const spent = Math.round(outcomes.reduce((sum, outcome) => sum + (outcome.cost ?? 0), 0) * 10_000) / 10_000;
  updateSession(layout.session, { status: failed.length ? 'generating' : 'review' });
  logger.info(`${generated.length} generated · ${failed.length} failed · spent $${spent}`);
  logger.info(
    failed.length
      ? 're-run the same command to resume only the missing images'
      : `next: node scripts/review-server.ts --session ${layout.session}`,
  );
  logger.result({
    ok: failed.length === 0,
    mock,
    generated: generated.length,
    failed: failed.map((outcome) => ({ screenId: outcome.screenId, variant: outcome.variant, error: outcome.error })),
    spentUsd: spent,
    estimate,
    outcomes,
  });
  if (failed.length) {
    throw new StudioError(`${failed.length} image(s) failed`, {
      hint: 'the successful images are checkpointed; re-run to resume the rest',
    });
  }
  return 0;
});

interface RealArgs {
  tasks: Task[];
  manifest: Manifest;
  layoutSession: string;
  model: string;
  fallbackModel: string;
  resolution: string;
  aspect: ModelAspectRatio | 'auto';
  fit: 'pad' | 'crop';
  maxEdge: number;
  quality: number;
  retries: number;
  timeout: number;
  concurrency: number;
  force: boolean;
  qa: boolean;
  cropBack: boolean;
  brief: DesignBrief;
  outputFormat: 'png' | 'jpeg' | 'webp';
  maxBudgetUsd?: number;
  anchor?: { screenId: string; variant: VariantId; file: string };
  logger: ReturnType<typeof createLogger>;
  baseUrl?: string;
}

async function runMock(
  tasks: Task[],
  sessionDir: string,
  brief: DesignBrief,
  logger: ReturnType<typeof createLogger>,
  force: boolean,
  qa: boolean,
): Promise<TaskOutcome[]> {
  const outcomes: TaskOutcome[] = [];
  const palette = {
    background: brief.palette.background,
    surface: brief.palette.surface,
    accent: brief.palette.accent,
    text: brief.palette.text,
  };
  for (const [index, task] of tasks.entries()) {
    const dir = join(sessionDir, 'variants', task.screen.id);
    ensureDir(dir);
    const target = join(dir, `${task.variant}.png`);
    if (existsSync(target) && !force) {
      outcomes.push({ screenId: task.screen.id, variant: task.variant, status: 'skipped', file: target });
      continue;
    }
    const viewport = task.screen.imageSize ?? task.screen.capture.viewport ?? { width: 1440, height: 810 };
    const buffer = await makePlaceholder({
      width: viewport.width,
      height: viewport.height,
      screenName: task.screen.name,
      variant: task.variant,
      palette,
      index: task.screen.order + 1,
      total: 6,
    });
    const png = await encodePng(buffer);
    clearStaleVariantFiles(dir, task.variant, 'png');
    writeFileSync(target, png);
    const observed = qa ? await samplePalette(png, 6) : [];
    const drift = qa
      ? paletteDrift([palette.background, palette.surface, palette.accent, palette.text], observed)
      : undefined;
    const meta: VariantMeta = {
      screenId: task.screen.id,
      variant: task.variant,
      model: 'mock/offline',
      resolution: 'n/a',
      file: `${task.variant}.png`,
      mime: 'image/png',
      width: viewport.width,
      height: viewport.height,
      bytes: png.byteLength,
      mock: true,
      generatedAt: new Date().toISOString(),
      promptHash: task.prompt.prompt.length.toString(36),
      ...(drift ? { palette: { observed, drift } } : {}),
    };
    writeJsonAtomic(join(dir, `${task.variant}.meta.json`), meta);
    appendJsonl(join(sessionDir, 'logs', 'progress.jsonl'), {
      at: meta.generatedAt,
      screenId: task.screen.id,
      variant: task.variant,
      status: 'mock',
      file: target,
    });
    outcomes.push({ screenId: task.screen.id, variant: task.variant, status: 'mock', file: target, cost: 0 });
    logger.info(`[${index + 1}/${tasks.length}] ${task.screen.id}/${task.variant} placeholder`);
  }
  return outcomes;
}

async function runReal(args: RealArgs): Promise<TaskOutcome[]> {
  const { logger, tasks } = args;
  const apiKey = apiKeyFromEnv();
  const cfg: OpenRouterOptions = {
    apiKey,
    timeoutMs: args.timeout,
    ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
  };

  const keyInfo = await getKeyInfo(cfg).catch((error: unknown) => {
    logger.warn(`could not read key info: ${(error as Error).message}`);
    return undefined;
  });
  if (keyInfo) {
    logger.info(
      `key ${keyInfo.label ?? '(unnamed)'} · usage $${(keyInfo.usage ?? 0).toFixed(3)} · key cap ${
        keyInfo.limitRemaining ?? keyInfo.limit ?? 'unlimited'
      }`,
    );
  }

  let model = args.model;
  let endpoints: EndpointsInfo | undefined;
  try {
    endpoints = await getImageEndpoints(cfg, model);
    logger.info(`model ${model}: ${endpoints.endpoints.length} provider(s)`);
  } catch (error) {
    const fallback = args.fallbackModel;
    if (fallback && fallback !== model) {
      logger.warn(`discovery failed for ${model} (${(error as Error).message}); falling back to ${fallback}`);
      model = fallback;
      endpoints = await getImageEndpoints(cfg, model);
    } else {
      logger.warn(`endpoint discovery failed (${(error as Error).message}); continuing with documented defaults`);
    }
  }
  const supported = new Set(endpoints?.endpoints.flatMap((endpoint) => endpoint.supportedParameters) ?? []);
  const hasParam = (name: string): boolean => (supported.size ? supported.has(name) : true);
  const resolutionParam: 'resolution' | 'size' | undefined = hasParam('resolution')
    ? 'resolution'
    : hasParam('size')
      ? 'size'
      : undefined;
  if (!resolutionParam) logger.warn('model advertises neither resolution nor size; sending resolution anyway');
  if (!hasParam('input_references')) logger.warn('model does not advertise input_references — image editing may fail');
  const outputFormat = hasParam('output_format') ? args.outputFormat : undefined;
  const aspectSupported = hasParam('aspect_ratio');

  const unit = estimateBatchCost({ screens: 1, variantsPerScreen: 1, resolution: args.resolution, anchor: Boolean(args.anchor) });
  const unitMid = unit.total;
  const unitMax = unit.totalMax;
  const budget = new BudgetTracker(args.maxBudgetUsd);
  logger.info(`unit cost estimate: $${unitMid.toFixed(3)}–$${unitMax.toFixed(3)} per image`);

  const results = await runPool(
    tasks,
    async (task) => {
      const dir = join(args.layoutSession, 'variants', task.screen.id);
      ensureDir(dir);
      const existing = variantFile(args.layoutSession, task.screen.id, task.variant);
      if (existing && !args.force) {
        return { screenId: task.screen.id, variant: task.variant, status: 'skipped' as const, file: existing };
      }
      const beforePath = join(args.layoutSession, task.screen.beforeFile ?? `screens/${task.screen.id}/before.png`);
      if (!existsSync(beforePath)) {
        throw new StudioError(`missing screenshot for ${task.screen.id}`, {
          hint: 'run capture-web.ts first (or --mock to test the pipeline)',
        });
      }
      const beforeBuffer = readFileSync(beforePath);
      const reference = await prepareReference(beforeBuffer, {
        maxEdge: args.maxEdge,
        quality: args.quality,
        fit: args.fit,
        aspectRatio: args.aspect,
      });
      const anchorReference =
        args.anchor && task.screen.id !== args.anchor.screenId
          ? await prepareReference(readFileSync(args.anchor.file), { maxEdge: args.maxEdge, quality: args.quality, fit: 'pad' })
          : undefined;

      budget.reserve(unitMax);
      const started = Date.now();
      try {
        const result = await generateImage(cfg, {
          model,
          prompt: task.extraPrompt ? `${task.prompt.prompt}\n\nAdditional art direction: ${task.extraPrompt}` : task.prompt.prompt,
          ...(resolutionParam === 'resolution'
            ? { resolution: args.resolution }
            : resolutionParam === 'size'
              ? { size: args.resolution }
              : {}),
          ...(aspectSupported ? { aspectRatio: reference.aspectRatio } : {}),
          ...(outputFormat ? { outputFormat } : {}),
          inputReferences: [reference.dataUrl, ...(anchorReference ? [anchorReference.dataUrl] : [])],
          maxAttempts: args.retries,
          timeoutMs: args.timeout,
          onRetry: (info) =>
            logger.warn(`retry ${info.attempt} for ${task.screen.id}/${task.variant} in ${info.delayMs}ms (${info.status} ${info.reason})`),
        });
        budget.settle(result.usage.cost, unitMax);

        let buffer = result.image.buffer;
        if (args.cropBack && reference.padding && (reference.padding.left || reference.padding.top)) {
          buffer = await cropPadding(buffer, reference.padding);
        }
        const sniffed = sniffImageFormat(buffer);
        const extension = extensionForFormat(sniffed.format === 'unknown' ? result.image.format : sniffed.format);
        const fileName = `${task.variant}.${extension}`;
        clearStaleVariantFiles(dir, task.variant, extension);
        writeFileSync(join(dir, fileName), buffer);
        const info = await probeImage(buffer);
        const observedAll = args.qa ? await samplePalette(buffer, 24) : [];
        const observed = observedAll.slice(0, 8);
        const drift = args.qa
          ? paletteDrift(
              [
                args.brief.palette.background,
                args.brief.palette.surface,
                args.brief.palette.accent,
              ],
              observedAll,
            )
          : undefined;
        const meta: VariantMeta = {
          screenId: task.screen.id,
          variant: task.variant,
          model: result.model,
          resolution: args.resolution,
          ...(result.provider ? { provider: result.provider } : {}),
          attempts: result.attempts,
          latencyMs: Date.now() - started,
          ...(result.usage ? { usage: result.usage } : {}),
          file: fileName,
          mime: result.image.mime,
          width: info.width,
          height: info.height,
          bytes: buffer.byteLength,
          generatedAt: new Date().toISOString(),
          padding: reference.padding,
          ...(args.anchor && task.screen.id !== args.anchor.screenId
            ? { anchor: { screenId: args.anchor.screenId, variant: args.anchor.variant } }
            : {}),
          ...(observed.length ? { palette: { observed, ...(drift ? { drift } : {}) } } : {}),
        };
        writeJsonAtomic(join(dir, `${task.variant}.meta.json`), meta);
        appendJsonl(join(args.layoutSession, 'logs', 'progress.jsonl'), {
          at: meta.generatedAt,
          screenId: task.screen.id,
          variant: task.variant,
          status: 'generated',
          cost: result.usage.cost ?? null,
          latencyMs: meta.latencyMs,
          provider: result.provider ?? null,
          file: fileName,
        });
        const driftWarning = drift?.filter((entry) => !entry.withinTolerance);
        if (driftWarning?.length) {
          logger.warn(
            `palette drift on ${task.screen.id}/${task.variant}: ${driftWarning.map((entry) => `${entry.expected}→${entry.observed}`).join(', ')}`,
          );
        }
        logger.info(
          `${task.screen.id}/${task.variant} ✓ ${info.width}×${info.height} $${(result.usage.cost ?? 0).toFixed(4)} ${Math.round((meta.latencyMs ?? 0) / 100) / 10}s`,
        );
        return {
          screenId: task.screen.id,
          variant: task.variant,
          status: 'generated' as const,
          file: join(dir, fileName),
          cost: result.usage.cost ?? unitMid,
        };
      } catch (error) {
        budget.settle(0, unitMax);
        appendJsonl(join(args.layoutSession, 'logs', 'progress.jsonl'), {
          at: new Date().toISOString(),
          screenId: task.screen.id,
          variant: task.variant,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    {
      concurrency: args.concurrency,
      onStart: (index) => logger.step(`[${index + 1}/${tasks.length}] ${tasks[index]?.screen.id}/${tasks[index]?.variant}`),
      shouldAbort: (reason) => reason instanceof OpenRouterError && reason.code === EXIT.BUDGET,
    },
  );

  return results.map((result, index) => {
    const task = tasks[index] as Task;
    if (result.status === 'fulfilled') return result.value as TaskOutcome;
    const reason = result.reason;
    return {
      screenId: task.screen.id,
      variant: task.variant,
      status: 'failed' as const,
      error: reason instanceof Error ? reason.message : String(reason),
    };
  });
}

/** Remove previous files for this variant when the format changes (latex-free). */
function clearStaleVariantFiles(dir: string, variant: VariantId, keepExtension: string): void {
  for (const extension of ['png', 'jpg', 'jpeg', 'webp']) {
    if (extension === keepExtension) continue;
    const file = join(dir, `${variant}.${extension}`);
    if (existsSync(file)) rmSync(file, { force: true });
  }
}
