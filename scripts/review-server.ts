#!/usr/bin/env node
/**
 * Phase 3 — the local Human-in-the-Loop review gallery.
 *
 * A zero-dependency node:http server bound to 127.0.0.1 on an ephemeral port,
 * hardened against DNS rebinding, CSRF, path traversal and XSS, with a detached
 * lifecycle (never blocked by an agent shell timeout), an offline --static
 * export and a one-click handoff export.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  arr,
  bool,
  createLogger,
  num,
  parseArgs,
  printHelpAndExit,
  runCli,
  str,
  StudioError,
  EXIT,
  type CliMeta,
  type CliSpec,
} from './lib/cli.ts';
import { loadManifest, type Manifest, type ScreenRecord } from './lib/manifest.ts';
import {
  ensureSession,
  readJsonIfExists,
  safeResolve,
  sha256,
  toPosix,
  writeJsonAtomic,
  writeTextAtomic,
} from './lib/paths.ts';
import { buildHandoff, type HandoffResult } from './lib/handoff.ts';
import {
  loadDecisions,
  saveDecisions,
  summarizeDecisions,
  validateDecisionInput,
  type DecisionsFile,
} from './lib/decisions.ts';
import { loadBrief } from './lib/brief-io.ts';
import { VARIANT_LABELS, VARIANTS, type DesignBrief, type VariantId } from './lib/prompt.ts';
import { listVariantRecords, type VariantMeta } from './lib/variants.ts';
import { probeImage } from './lib/image.ts';
import {
  BodyTooLarge,
  MIME_BY_EXT,
  createSessionToken,
  guardRequest,
  readJsonBody,
  securityHeaders,
  sendError,
  sendJson,
  tokenMatches,
} from './lib/security.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(HERE, '..', 'assets');
const GALLERY_FILE = join(ASSETS_DIR, 'gallery.html');

const META: CliMeta = {
  name: 'review-server',
  summary: 'serve the local review gallery (secure, detached, exportable)',
  usage: 'node scripts/review-server.ts --session <dir> [--detach|--static <file>] [options]',
  description:
    'Starts a 127.0.0.1-only HTTP server with the review gallery: one page per screen, four comparison modes, approve/cancel decisions persisted atomically in decisions.json, regenerate requests and a one-click export of the redesign handoff. Detach it so the agent turn is never blocked.',
  examples: [
    'node scripts/review-server.ts --session .redesign-session --detach',
    'node scripts/review-server.ts --session .redesign-session --no-open',
    'node scripts/review-server.ts --session .redesign-session --static review.html',
    'node scripts/review-server.ts --session .redesign-session --url',
  ],
};

const SPEC: CliSpec = {
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory' },
  manifest: { type: 'string', placeholder: '<file>', desc: 'explicit manifest path' },
  out: { type: 'string', placeholder: '<dir>', desc: 'handoff output directory (default <root>/redesign-handoff)' },
  port: { type: 'number', default: 0, placeholder: '<n>', desc: 'port (0 = ephemeral)' },
  detach: { type: 'boolean', desc: 'start a detached daemon, print the authenticated URL and return' },
  static: { type: 'string', placeholder: '<file>', desc: 'write a standalone offline HTML and exit' },
  open: { type: 'boolean', default: true, desc: 'open the gallery in the default browser' },
  'no-open': { type: 'boolean', desc: 'do not open a browser' },
  'idle-timeout': { type: 'number', default: 60, placeholder: '<min>', desc: 'auto-shutdown after inactivity' },
  token: { type: 'string', desc: 'fixed session token (tests only)' },
  url: { type: 'boolean', desc: 'print the URL of a running daemon and exit' },
  stop: { type: 'boolean', desc: 'stop a running daemon and exit' },
};

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const sessionArg = str(parsed.values, 'session');
  if (!sessionArg) throw new StudioError('missing --session', { code: EXIT.USAGE, hint: 'run discover-screens.ts first' });
  const layout = ensureSession(sessionArg);
  const manifest = loadManifest(str(parsed.values, 'manifest') || layout.manifestFile);
  const brief = loadBrief(layout.briefFile, manifest);
  const outDir = str(parsed.values, 'out') || layout.handoffDir;
  const openBrowser = bool(parsed.values, 'no-open') ? false : parsed.values.open !== false;

  if (bool(parsed.values, 'url')) {
    const state = readServerState(layout.sessionFile);
    if (!state) throw new StudioError('no review server is running for this session', { code: EXIT.USAGE, hint: 'start it with --detach' });
    logger.result({ ok: true, url: state.url, pid: state.pid, port: state.port });
    process.stdout.write(`${state.url}\n`);
    return 0;
  }
  if (bool(parsed.values, 'stop')) {
    const state = readServerState(layout.sessionFile);
    if (!state) throw new StudioError('no review server is running for this session', { code: EXIT.USAGE });
    try {
      process.kill(state.pid);
    } catch {
      // already gone
    }
    rmSync(layout.serverFile, { force: true });
    logger.result({ ok: true, stopped: state.pid });
    return 0;
  }

  if (str(parsed.values, 'static')) {
    const target = str(parsed.values, 'static');
    const absolute = target === 'true' ? layout.staticReviewFile : target;
    const resolvedTarget = resolve(absolute);
    if (!resolvedTarget.startsWith(`${layout.session}${sep}`) && resolvedTarget !== layout.staticReviewFile) {
      logger.warn(
        `static gallery written outside the session folder: relative images (./screens, ./variants) will not resolve. Prefer --static ${layout.staticReviewFile}`,
      );
    }
    const data = await buildGalleryData(layout.session, manifest, brief, loadDecisions(layout.decisionsFile), 'static');
    writeStaticGallery(absolute, data);
    logger.info(`static gallery: ${absolute}`);
    logger.result({ ok: true, staticFile: absolute, screens: data.screens.length });
    return 0;
  }

  if (bool(parsed.values, 'detach')) {
    const token = createSessionToken();
    rmSync(layout.serverFile, { force: true });
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        '--session',
        layout.session,
        '--port',
        String(num(parsed.values, 'port', 0)),
        '--no-open',
        ...(str(parsed.values, 'out') ? ['--out', str(parsed.values, 'out')] : []),
        ...(str(parsed.values, 'manifest') ? ['--manifest', str(parsed.values, 'manifest')] : []),
      ],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, URS_SESSION_TOKEN: token, URS_CHILD: '1' },
        cwd: process.cwd(),
      },
    );
    child.unref();
    const state = await waitForServer(layout.serverFile, 15_000);
    if (!state) throw new StudioError('the detached review server did not start', { hint: 'run it in the foreground to see the error' });
    const url = `http://127.0.0.1:${state.port}/#t=${token}`;
    writeJsonAtomic(layout.serverFile, { ...state, token, url, startedAt: new Date().toISOString() });
    if (openBrowser) openInBrowser(url);
    process.stdout.write(`${url}\n`);
    logger.result({ ok: true, url, pid: state.pid, port: state.port, detached: true });
    return 0;
  }

  return await serve({ layout, manifest, brief, outDir, logger, parsed, openBrowser });
});

interface ServerState {
  pid: number;
  port: number;
  startedAt: string;
  token?: string;
  url?: string;
  tokenHash?: string;
}

function readServerState(file: string): (ServerState & { url: string }) | undefined {
  const state = readJsonIfExists<ServerState>(file);
  if (!state || typeof state.port !== 'number' || typeof state.pid !== 'number') return undefined;
  const token = state.token ?? process.env.URS_SESSION_TOKEN;
  if (!token) return undefined;
  return { ...state, url: `http://127.0.0.1:${state.port}/#t=${token}` };
}

async function waitForServer(file: string, timeoutMs: number): Promise<{ pid: number; port: number } | undefined> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = readJsonIfExists<ServerState>(file);
    if (state && typeof state.port === 'number' && typeof state.pid === 'number') {
      return { pid: state.pid, port: state.port };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return undefined;
}

interface ServeArgs {
  layout: ReturnType<typeof ensureSession>;
  manifest: Manifest;
  brief: DesignBrief;
  outDir: string;
  logger: ReturnType<typeof createLogger>;
  parsed: ReturnType<typeof parseArgs>;
  openBrowser: boolean;
}

async function serve(args: ServeArgs): Promise<number> {
  const { layout, manifest, brief, outDir, logger, parsed } = args;
  const token = process.env.URS_SESSION_TOKEN || str(parsed.values, 'token') || createSessionToken();
  const idleMs = Math.max(1, num(parsed.values, 'idle-timeout', 60)) * 60_000;
  const template = readFileSync(GALLERY_FILE, 'utf8');
  let lastActivity = Date.now();
  let closing = false;
  let server: Server | undefined;

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    lastActivity = Date.now();
    const port = (server?.address() as { port?: number } | null)?.port ?? 0;
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    const pathname = decodeURIComponent(url.pathname);
    const method = request.method ?? 'GET';
    const logLine = `${new Date().toISOString()} ${method} ${pathname}${url.search ? '?…' : ''}`;
    try {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        sendError(response, 405, 'method not allowed');
        return;
      }
      const hostCheck = guardRequest(request, { port, token, requireToken: false, requireJson: false });
      if (!hostCheck.ok) {
        logger.warn(`${hostCheck.error} (${pathname})`);
        sendError(response, hostCheck.status ?? 403, hostCheck.error ?? 'forbidden');
        return;
      }
      if (pathname === '/' || pathname === '/index.html') {
        const nonce = createHash('sha256').update(token).update(String(Date.now())).digest('base64').slice(0, 24);
        const inlineData = escapeInlineJson(
          await buildGalleryData(layout.session, manifest, brief, loadDecisions(layout.decisionsFile), 'server', token),
        );
        const html = template
          .replaceAll('__URS_NONCE__', nonce)
          .replace('__URS_MODE__', 'server')
          .replace(
            /(<script[^>]*id="urs-data"[^>]*>)__URS_DATA__(<\/script>)/,
            (_match, open: string, close: string) => `${open}${inlineData}${close}`,
          );
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          ...securityHeaders(nonce),
        });
        response.end(html);
        return;
      }
      if (pathname.startsWith('/img/') || pathname.startsWith('/handoff/')) {
        await serveAsset(request, response, pathname, url, token, layout.session, outDir);
        return;
      }
      if (pathname.startsWith('/api/')) {
        await handleApi(request, response, pathname, { token, port, layout, manifest, brief, outDir, logger, closing, setClosing: () => (closing = true), shutdown: () => scheduleShutdown(server) });
        return;
      }
      sendError(response, 404, 'not found');
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        sendError(response, 413, error.message);
      } else if (error instanceof StudioError) {
        sendError(response, error.code === EXIT.USAGE ? 400 : 500, error.message);
      } else {
        logger.error((error as Error).stack ?? String(error));
        sendError(response, 500, 'internal error');
      }
    } finally {
      writeFileSync(join(layout.logsDir, 'server.log'), `${logLine}\n`, { encoding: 'utf8', flag: 'a' });
    }
  };

  server = createServer((request, response) => {
    void handler(request, response);
  });

  await new Promise<void>((resolve, reject) => {
    server?.once('error', reject);
    server?.listen(num(parsed.values, 'port', 0), '127.0.0.1', () => resolve());
  });
  const address = server.address() as { port: number };
  const state: ServerState = {
    pid: process.pid,
    port: address.port,
    startedAt: new Date().toISOString(),
    token,
    tokenHash: sha256(token),
    url: `http://127.0.0.1:${address.port}/#t=${token}`,
  };
  writeJsonAtomic(layout.serverFile, state);
  process.stdout.write(`http://127.0.0.1:${address.port}/#t=${token}\n`);
  logger.info(`review server on 127.0.0.1:${address.port} (pid ${process.pid}, idle timeout ${Math.round(idleMs / 60000)} min)`);
  if (args.openBrowser && !process.env.URS_CHILD) openInBrowser(`http://127.0.0.1:${address.port}/#t=${token}`);

  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivity > idleMs) {
      logger.info('idle timeout reached — shutting down');
      scheduleShutdown(server);
    }
  }, 30_000);
  idleTimer.unref();

  const cleanup = (): void => {
    rmSync(layout.serverFile, { force: true });
  };
  const graceful = (): void => {
    cleanup();
    server?.close();
    process.exit(0);
  };
  process.once('SIGINT', graceful);
  process.once('SIGTERM', graceful);
  process.once('exit', cleanup);

  await new Promise<void>((resolve) => {
    server?.once('close', () => resolve());
  });
  cleanup();
  return 0;
}

function scheduleShutdown(server: Server | undefined): void {
  setTimeout(() => {
    server?.close();
    setTimeout(() => process.exit(0), 100);
  }, 5000).unref();
}

interface ApiContext {
  token: string;
  port: number;
  layout: ReturnType<typeof ensureSession>;
  manifest: Manifest;
  brief: DesignBrief;
  outDir: string;
  logger: ReturnType<typeof createLogger>;
  closing: boolean;
  setClosing: () => void;
  shutdown: () => void;
}

async function handleApi(request: IncomingMessage, response: ServerResponse, pathname: string, context: ApiContext): Promise<void> {
  const guard = guardRequest(request, { port: context.port, token: context.token, requireToken: true, requireJson: true });
  if (!guard.ok) {
    context.logger.warn(`blocked API request ${pathname}: ${guard.error}`);
    sendError(response, guard.status ?? 403, guard.error ?? 'forbidden');
    return;
  }
  const method = request.method ?? 'GET';
  if (pathname === '/api/session') {
    if (method !== 'GET') return sendError(response, 405, 'GET only');
    const data = await buildGalleryData(context.layout.session, context.manifest, context.brief, loadDecisions(context.layout.decisionsFile), 'server', context.token);
    sendJson(response, 200, { ok: true, data });
    return;
  }
  if (pathname === '/api/decisions') {
    if (method !== 'POST') return sendError(response, 405, 'POST only');
    const body = await readJsonBody(request);
    let input;
    try {
      input = validateDecisionInput(body);
    } catch (error) {
      return sendError(response, 400, (error as Error).message);
    }
    const decisions = loadDecisions(context.layout.decisionsFile);
    const known = context.manifest.screens.some((screen) => screen.id === input.screenId);
    if (!known) return sendError(response, 404, `unknown screen ${input.screenId}`);
    decisions.screens[input.screenId] = {
      decision: input.decision,
      ...(input.variant ? { variant: input.variant } : {}),
      ...(input.note ? { note: input.note } : {}),
      updatedAt: new Date().toISOString(),
    };
    saveDecisions(context.layout.decisionsFile, decisions);
    const summary = summarizeDecisions(context.manifest, decisions);
    sendJson(response, 200, { ok: true, summary, savedAt: decisions.updatedAt });
    return;
  }
  if (pathname === '/api/regenerate') {
    if (method !== 'POST') return sendError(response, 405, 'POST only');
    const body = (await readJsonBody(request)) as Record<string, unknown>;
    const screenId = typeof body.screenId === 'string' ? body.screenId : '';
    const variant = typeof body.variant === 'string' && VARIANTS.includes(body.variant as VariantId) ? (body.variant as VariantId) : undefined;
    if (!context.manifest.screens.some((screen) => screen.id === screenId)) return sendError(response, 404, 'unknown screen');
    if (!variant) return sendError(response, 400, 'variant must be A, B or C');
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 600) : '';
    const current = readJsonIfExists<{ requests?: unknown[] }>(context.layout.requestsFile)?.requests ?? [];
    const requests = Array.isArray(current) ? current : [];
    const entry = { screenId, variant, promptPatch: note, requestedAt: new Date().toISOString(), source: 'gallery' };
    writeJsonAtomic(context.layout.requestsFile, { requests: [...requests, entry] });
    context.logger.info(`regeneration requested: ${screenId}/${variant}`);
    sendJson(response, 200, { ok: true, requestedAt: entry.requestedAt });
    return;
  }
  if (pathname === '/api/export') {
    if (method !== 'POST') return sendError(response, 405, 'POST only');
    await readJsonBody(request);
    const decisions = loadDecisions(context.layout.decisionsFile);
    const result: HandoffResult = await buildHandoff({
      sessionDir: context.layout.session,
      outDir: context.outDir,
      manifest: context.manifest,
      decisions,
      brief: context.brief,
      model: manifestModel(context.layout.session),
      resolution: readJsonIfExists<{ resolution?: string }>(context.layout.sessionFile)?.resolution ?? '2K',
      ...(readJsonIfExists<{ intent?: string }>(context.layout.sessionFile)?.intent
        ? { intent: readJsonIfExists<{ intent?: string }>(context.layout.sessionFile)?.intent }
        : {}),
    });
    sendJson(response, 200, {
      ok: result.ok,
      outDir: result.outDir,
      indexPath: `/handoff/INDEX.md?t=${encodeURIComponent(context.token)}`,
      indexAbsolute: result.indexPath,
      designDeltaPath: result.designDeltaPath,
      approved: result.approved,
      skipped: result.skipped,
      totalCost: result.totalCost,
      warnings: result.warnings,
      screens: result.screens.map((screen) => ({ screenId: screen.screenId, variant: screen.variant, dir: screen.dir })),
    });
    return;
  }
  if (pathname === '/api/finish') {
    if (method !== 'POST') return sendError(response, 405, 'POST only');
    await readJsonBody(request);
    const decisions = loadDecisions(context.layout.decisionsFile);
    decisions.status = 'completed';
    saveDecisions(context.layout.decisionsFile, decisions);
    context.setClosing();
    sendJson(response, 200, { ok: true, closingInMs: 5000 });
    context.shutdown();
    return;
  }
  sendError(response, 404, 'unknown API route');
}

function manifestModel(sessionDir: string): string {
  return readJsonIfExists<{ model?: string }>(join(sessionDir, 'session.json'))?.model ?? 'google/gemini-nano-banana-3';
}

async function serveAsset(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  url: URL,
  token: string,
  sessionDir: string,
  handoffDir: string,
): Promise<void> {
  const provided = url.searchParams.get('t') ?? (typeof request.headers['x-session-token'] === 'string' ? (request.headers['x-session-token'] as string) : undefined);
  if (!tokenMatches(token, provided ?? undefined)) {
    sendError(response, 403, 'invalid asset token');
    return;
  }
  const isHandoff = pathname.startsWith('/handoff/');
  const root = isHandoff ? handoffDir : sessionDir;
  const relative = isHandoff ? pathname.slice('/handoff/'.length) : pathname.slice('/img/'.length);
  let file: string;
  try {
    file = safeResolve(root, relative);
  } catch {
    sendError(response, 403, 'path traversal blocked');
    return;
  }
  const extension = extname(file).toLowerCase();
  const allowed = isHandoff ? ['.md', '.json', '.png', '.jpg', '.jpeg', '.webp', '.txt'] : ['.png', '.jpg', '.jpeg', '.webp'];
  if (!allowed.includes(extension)) {
    sendError(response, 403, 'file type not allowed');
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    sendError(response, 404, 'asset not found');
    return;
  }
  const body = readFileSync(file);
  response.writeHead(200, {
    'content-type': MIME_BY_EXT[extension] ?? 'application/octet-stream',
    'content-length': body.byteLength,
    ...securityHeaders(),
  });
  response.end(body);
}

interface GalleryVariant {
  id: VariantId;
  url: string;
  width: number;
  height: number;
  cost: number | null;
  model: string;
  mock: boolean;
  latencyMs?: number;
  generatedAt: string;
  label: string;
  axis: string;
  palette?: VariantMeta['palette'];
}

interface GalleryScreen {
  id: string;
  name: string;
  route: string;
  title?: string;
  platform: string;
  entryFile?: string;
  componentFiles: string[];
  styleFiles: string[];
  sharedFiles: string[];
  before: { url: string; width: number; height: number };
  variants: GalleryVariant[];
  decision: { decision: 'approved' | 'cancelled'; variant?: VariantId; note?: string; updatedAt: string } | null;
  a11y: { headings: string[]; navItems: string[]; ctas: string[]; labels: string[] };
  regeneration: { requestedAt: string } | null;
}

interface GalleryData {
  mode: 'server' | 'static';
  session: {
    id: string;
    projectName: string;
    model: string;
    resolution: string;
    intent: string;
    status: 'in-review' | 'completed';
    createdAt: string;
    totalCost: number;
    estimatedCost: number;
  };
  brief: {
    theme: string;
    palette: Record<string, string>;
    typography: { body: string; mono?: string };
    surfaces: { radius: string; density: string };
    language: string;
  };
  screens: GalleryScreen[];
}

async function buildGalleryData(
  sessionDir: string,
  manifest: Manifest,
  brief: DesignBrief,
  decisions: DecisionsFile,
  mode: 'server' | 'static',
  token?: string,
): Promise<GalleryData> {
  const query = mode === 'server' && token ? `?t=${encodeURIComponent(token)}` : '';
  const usage = new Map<string, string[]>();
  for (const screen of manifest.screens) {
    for (const file of [
      ...(screen.entryFile ? [screen.entryFile] : []),
      ...screen.layoutFiles,
      ...screen.componentFiles,
      ...screen.styleFiles,
    ]) {
      const list = usage.get(file) ?? [];
      if (!list.includes(screen.id)) list.push(screen.id);
      usage.set(file, list);
    }
  }
  const requests = readJsonIfExists<{ requests?: { screenId: string; variant: VariantId; requestedAt: string; processedAt?: string }[] }>(
    join(sessionDir, 'regenerate-requests.json'),
  )?.requests ?? [];
  const estimate = readJsonIfExists<{ estimate?: { total?: number } }>(join(sessionDir, 'estimate.json'))?.estimate;
  const sessionMeta = readJsonIfExists<{ model?: string; resolution?: string; intent?: string; createdAt?: string; status?: string }>(
    join(sessionDir, 'session.json'),
  );
  const screens: GalleryScreen[] = [];
  let totalCost = 0;

  for (const screen of manifest.screens) {
    const records = listVariantRecords(sessionDir, screen.id);
    const variants: GalleryVariant[] = [];
    for (const record of records) {
      const meta = record.meta;
      totalCost += meta?.usage?.cost ?? 0;
      const url = mode === 'server' ? `/img/${record.relative}${query}` : `./${record.relative}`;
      variants.push({
        id: record.variant,
        url,
        width: meta?.width ?? 0,
        height: meta?.height ?? 0,
        cost: meta?.usage?.cost ?? null,
        model: meta?.model ?? manifestModel(sessionDir),
        mock: Boolean(meta?.mock),
        ...(meta?.latencyMs ? { latencyMs: meta.latencyMs } : {}),
        generatedAt: meta?.generatedAt ?? new Date(0).toISOString(),
        label: VARIANT_LABELS[record.variant].name,
        axis: VARIANT_LABELS[record.variant].axis,
        ...(meta?.palette ? { palette: meta.palette } : {}),
      });
    }
    const beforeRelative = screen.beforeFile ?? `screens/${screen.id}/before.png`;
    let width = screen.imageSize?.width ?? 0;
    let height = screen.imageSize?.height ?? 0;
    if ((!width || !height) && existsSync(join(sessionDir, beforeRelative))) {
      try {
        const info = await probeImage(readFileSync(join(sessionDir, beforeRelative)));
        width = info.width;
        height = info.height;
      } catch {
        // keep zeros
      }
    }
    const a11yFile = readJsonIfExists<{ snapshot?: GalleryScreen['a11y'] }>(join(sessionDir, 'screens', screen.id, 'a11y.json'));
    const a11y = screen.a11y ?? a11yFile?.snapshot ?? { headings: [], navItems: [], ctas: [], labels: [] };
    const decision = decisions.screens[screen.id];
    const regeneration = requests.find((entry) => entry.screenId === screen.id && !entry.processedAt);
    const files = [
      ...(screen.entryFile ? [screen.entryFile] : []),
      ...screen.layoutFiles,
      ...screen.componentFiles,
      ...screen.styleFiles,
    ];
    screens.push({
      id: screen.id,
      name: screen.name,
      route: screen.route,
      ...(screen.title ? { title: screen.title } : {}),
      platform: screen.platform,
      ...(screen.entryFile ? { entryFile: screen.entryFile } : {}),
      componentFiles: screen.componentFiles,
      styleFiles: screen.styleFiles,
      sharedFiles: [...new Set(files)].filter((file) => (usage.get(file)?.length ?? 0) > 1),
      before: {
        url: mode === 'server' ? `/img/${toPosix(beforeRelative)}${query}` : `./${toPosix(beforeRelative)}`,
        width,
        height,
      },
      variants,
      decision: decision
        ? {
            decision: decision.decision === 'cancelled' ? 'cancelled' : 'approved',
            ...(decision.variant ? { variant: decision.variant } : {}),
            ...(decision.note ? { note: decision.note } : {}),
            updatedAt: decision.updatedAt,
          }
        : null,
      a11y,
      regeneration: regeneration ? { requestedAt: regeneration.requestedAt } : null,
    });
  }

  return {
    mode,
    session: {
      id: basename(sessionDir),
      projectName: basename(manifest.projectRoot),
      model: sessionMeta?.model ?? 'google/gemini-nano-banana-3',
      resolution: sessionMeta?.resolution ?? '2K',
      intent: brief.intent,
      status: decisions.status === 'completed' ? 'completed' : 'in-review',
      createdAt: sessionMeta?.createdAt ?? new Date(0).toISOString(),
      totalCost: Math.round(totalCost * 10_000) / 10_000,
      estimatedCost: estimate?.total ?? 0,
    },
    brief: {
      theme: brief.theme,
      palette: { ...brief.palette } as Record<string, string>,
      typography: { body: brief.typography.body, ...(brief.typography.mono ? { mono: brief.typography.mono } : {}) },
      surfaces: { radius: brief.surfaces.radius, density: brief.surfaces.density },
      language: brief.language,
    },
    screens,
  };
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function writeStaticGallery(file: string, data: GalleryData): void {
  if (!existsSync(GALLERY_FILE)) throw new StudioError('assets/gallery.html is missing', { hint: 'reinstall the skill package' });
  const template = readFileSync(GALLERY_FILE, 'utf8');
  const nonce = createHash('sha256').update(`${file}${Date.now()}`).digest('base64').slice(0, 24);
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'none'",
  ].join('; ');
  const html = template
    .replaceAll('__URS_NONCE__', nonce)
    .replace('__URS_MODE__', 'static')
    .replace(
      /(<script[^>]*id="urs-data"[^>]*>)__URS_DATA__(<\/script>)/,
      (_match, open: string, close: string) => `${open}${escapeInlineJson({ ...data, mode: 'static' })}${close}`,
    )
    .replace('<head>', `<head>\n<meta http-equiv="Content-Security-Policy" content="${csp}">`);
  writeTextAtomic(file, html);
}

function openInBrowser(url: string): void {
  const platform = process.platform;
  const [command, args] =
    platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args as string[], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    // browser opening is best-effort
  }
}
