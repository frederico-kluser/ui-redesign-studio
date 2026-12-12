/**
 * Session layout, safe path resolution and atomic JSON/JSONL persistence.
 *
 * Every durable artifact lives under `<project>/.redesign-session/` so the whole
 * pipeline is resumable: a crashed generation, a closed browser tab or a new
 * agent session can pick up exactly where the previous one stopped.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { StudioError, usageError } from './cli.ts';

export const SESSION_DIRNAME = '.redesign-session';
export const HANDOFF_DIRNAME = 'redesign-handoff';
export const SESSION_SCHEMA_VERSION = 1;

export interface SessionLayout {
  root: string;
  session: string;
  sessionFile: string;
  manifestFile: string;
  briefFile: string;
  promptsDir: string;
  screensDir: string;
  variantsDir: string;
  decisionsFile: string;
  requestsFile: string;
  logsDir: string;
  progressLog: string;
  serverFile: string;
  staticReviewFile: string;
  handoffDir: string;
  inputDir: string;
}

export function resolveFromCwd(pathish: string): string {
  return isAbsolute(pathish) ? normalize(pathish) : resolve(process.cwd(), pathish);
}

export function defaultSessionDir(root: string): string {
  return join(root, SESSION_DIRNAME);
}

export function sessionLayout(sessionDir: string): SessionLayout {
  const session = resolveFromCwd(sessionDir);
  const root = dirname(session);
  return {
    root,
    session,
    sessionFile: join(session, 'session.json'),
    manifestFile: join(session, 'manifest.json'),
    briefFile: join(session, 'brief.json'),
    promptsDir: join(session, 'prompts'),
    screensDir: join(session, 'screens'),
    variantsDir: join(session, 'variants'),
    decisionsFile: join(session, 'decisions.json'),
    requestsFile: join(session, 'regenerate-requests.json'),
    logsDir: join(session, 'logs'),
    progressLog: join(session, 'logs', 'progress.jsonl'),
    serverFile: join(session, 'server.json'),
    staticReviewFile: join(session, 'review.html'),
    handoffDir: join(root, HANDOFF_DIRNAME),
    inputDir: join(root, 'screens-input'),
  };
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface SessionMetadata {
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
  projectRoot: string;
  sessionDir: string;
  status: 'created' | 'discovered' | 'captured' | 'generating' | 'review' | 'completed' | 'handoff';
  model: string;
  resolution: string;
  intent?: string;
  stats?: Record<string, unknown>;
}

export function ensureSession(sessionDir: string, defaults: Partial<SessionMetadata> = {}): SessionLayout {
  const layout = sessionLayout(sessionDir);
  for (const dir of [
    layout.session,
    layout.promptsDir,
    layout.screensDir,
    layout.variantsDir,
    layout.logsDir,
  ]) {
    ensureDir(dir);
  }
  if (!existsSync(layout.sessionFile)) {
    const now = new Date().toISOString();
    const metadata: SessionMetadata = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      createdAt: now,
      updatedAt: now,
      projectRoot: layout.root,
      sessionDir: layout.session,
      status: 'created',
      model: defaults.model ?? 'google/gemini-nano-banana-3',
      resolution: defaults.resolution ?? '2K',
      ...(defaults.intent ? { intent: defaults.intent } : {}),
    };
    writeJsonAtomic(layout.sessionFile, metadata);
  }
  return layout;
}

export function readSession(sessionDir: string): SessionMetadata {
  const layout = sessionLayout(sessionDir);
  const meta = readJson<SessionMetadata>(layout.sessionFile);
  if (!meta) throw usageError(`no session at ${layout.session}`, `run "node scripts/discover-screens.ts --root ." first`);
  return meta;
}

export function updateSession(sessionDir: string, patch: Partial<SessionMetadata>): SessionMetadata {
  const layout = sessionLayout(sessionDir);
  const current = readSession(sessionDir);
  const next: SessionMetadata = { ...current, ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(layout.sessionFile, next);
  return next;
}

export function readJson<T>(file: string, fallback?: T): T {
  if (!existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw usageError(`file not found: ${file}`);
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (error) {
    throw new StudioError(`invalid JSON in ${file}: ${(error as Error).message}`, {
      hint: 'fix the file or delete it to regenerate the stage',
    });
  }
}

export function readJsonIfExists<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  return readJson<T>(file);
}

/** Write via tmp file + rename so readers never observe a half-written JSON. */
export function writeJsonAtomic(file: string, data: unknown): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

export function writeTextAtomic(file: string, text: string): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

export function appendJsonl(file: string, record: Record<string, unknown>): void {
  ensureDir(dirname(file));
  writeFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' });
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // ignore partially written trailing line
    }
  }
  return out;
}

export function toPosix(path: string): string {
  return path.split(sep).join('/');
}

export function relPosix(root: string, target: string): string {
  return toPosix(relative(root, target));
}

export function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'screen';
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Resolve `candidate` under `root`, refusing anything that escapes the root.
 * Used by the review server for image routes and by the handoff builder.
 */
export function safeResolve(root: string, candidate: string): string {
  const normalizedRoot = resolve(root);
  const decoded = decodeURIComponent(candidate);
  const resolved = resolve(normalizedRoot, decoded.replace(/^[/\\]+/, ''));
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  if (resolved !== normalizedRoot && !resolved.startsWith(prefix)) {
    throw new StudioError(`path escapes the session root: ${candidate}`, { code: 2 });
  }
  return resolved;
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function removeFile(path: string): void {
  if (existsSync(path)) rmSync(path, { force: true });
}
