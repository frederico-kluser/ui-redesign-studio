/**
 * The screen/code graph — the single source of truth that ties every stage
 * together: discovery writes it, capture annotates it, generation reads it for
 * prompt context, the handoff builder uses it to point at real files.
 */

import { existsSync } from 'node:fs';
import { StudioError, usageError } from './cli.ts';
import { pad2, readJson, relPosix, slugify, writeJsonAtomic } from './paths.ts';

export const MANIFEST_SCHEMA_VERSION = 1;

export type Platform = 'web' | 'mobile' | 'desktop' | 'manual';

export interface CaptureStep {
  action: 'goto' | 'click' | 'fill' | 'press' | 'wait' | 'openLink' | 'tapOn' | 'assertVisible';
  selector?: string;
  value?: string;
  timeoutMs?: number;
  description?: string;
}

export interface CaptureRecipe {
  url?: string;
  /** tried when `url` returns 404/blank (e.g. static file servers without clean URLs) */
  fallbackUrl?: string;
  steps: CaptureStep[];
  viewport?: { width: number; height: number };
  waitForSelector?: string;
  fullPage?: boolean;
  /** optional per-screen auth profile name understood by the capture adapter */
  authProfile?: string;
}

export interface A11ySnapshot {
  headings: string[];
  navItems: string[];
  ctas: string[];
  labels: string[];
  textSample?: string;
}

export interface ScreenRecord {
  id: string;
  name: string;
  route: string;
  platform: Platform;
  entryFile?: string;
  /** router/config file that registers the route (React Router, Angular, …) */
  routerFile?: string;
  layoutFiles: string[];
  componentFiles: string[];
  styleFiles: string[];
  capture: CaptureRecipe;
  title?: string;
  notes?: string;
  order: number;
  a11y?: A11ySnapshot;
  /** relative path (posix) to the deterministic screenshot, filled by capture */
  beforeFile?: string;
  /** how the screenshot was produced: playwright | maestro | flutter | manual | mock */
  capturedWith?: string;
  capturedAt?: string;
  imageSize?: { width: number; height: number };
}

export interface DesignTokens {
  colors: Record<string, string>;
  fonts: Record<string, string>;
  radii: Record<string, string>;
  spacing: Record<string, string>;
  shadows: Record<string, string>;
}

export interface DesignSystemRecord {
  sources: { file: string; kind: 'tailwind-config' | 'tailwind-theme' | 'css-vars' | 'design-md' | 'flutter-theme' | 'package-manifest' }[];
  tokens: DesignTokens;
}

export interface Manifest {
  schemaVersion: number;
  generatedAt: string;
  projectRoot: string;
  framework: string[];
  language: 'ts' | 'js' | 'dart' | 'mixed' | 'unknown';
  platform: Platform;
  devCommand?: string;
  baseUrl?: string;
  designSystem: DesignSystemRecord;
  screens: ScreenRecord[];
  stats: {
    screens: number;
    filesScanned: number;
    filesMapped: number;
    durationMs: number;
  };
  warnings: string[];
}

export function emptyTokens(): DesignTokens {
  return { colors: {}, fonts: {}, radii: {}, spacing: {}, shadows: {} };
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

function asPlatform(value: unknown): Platform {
  return value === 'mobile' || value === 'desktop' || value === 'manual' ? value : 'web';
}

function normalizeScreen(raw: Record<string, unknown>, index: number, warnings: string[]): ScreenRecord {
  const route = typeof raw.route === 'string' ? raw.route : '/';
  const name = typeof raw.name === 'string' ? raw.name : route;
  const id = typeof raw.id === 'string' && raw.id ? slugify(raw.id) : slugify(name || route);
  const captureRaw = (raw.capture ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(captureRaw.steps) ? (captureRaw.steps as CaptureStep[]) : [];
  const viewportRaw = captureRaw.viewport as { width?: unknown; height?: unknown } | undefined;
  const viewport =
    viewportRaw && typeof viewportRaw.width === 'number' && typeof viewportRaw.height === 'number'
      ? { width: viewportRaw.width, height: viewportRaw.height }
      : undefined;
  if (!raw.capture) warnings.push(`screen "${id}" has no capture recipe — a manual URL will be required`);
  const a11yRaw = raw.a11y && typeof raw.a11y === 'object' ? (raw.a11y as Record<string, unknown>) : undefined;
  const a11y = a11yRaw
    ? {
        headings: asStringArray(a11yRaw.headings),
        navItems: asStringArray(a11yRaw.navItems),
        ctas: asStringArray(a11yRaw.ctas),
        labels: asStringArray(a11yRaw.labels),
        ...(typeof a11yRaw.textSample === 'string' ? { textSample: a11yRaw.textSample } : {}),
      }
    : undefined;
  const imageSizeRaw = raw.imageSize && typeof raw.imageSize === 'object' ? (raw.imageSize as Record<string, unknown>) : undefined;
  const imageSize =
    imageSizeRaw && typeof imageSizeRaw.width === 'number' && typeof imageSizeRaw.height === 'number'
      ? { width: imageSizeRaw.width, height: imageSizeRaw.height }
      : undefined;
  return {
    id,
    name,
    route,
    platform: asPlatform(raw.platform),
    order: typeof raw.order === 'number' ? raw.order : index,
    layoutFiles: asStringArray(raw.layoutFiles),
    componentFiles: asStringArray(raw.componentFiles),
    styleFiles: asStringArray(raw.styleFiles),
    capture: {
      steps,
      ...(typeof captureRaw.url === 'string' ? { url: captureRaw.url } : {}),
      ...(typeof captureRaw.fallbackUrl === 'string' ? { fallbackUrl: captureRaw.fallbackUrl } : {}),
      ...(viewport ? { viewport } : {}),
      ...(typeof captureRaw.waitForSelector === 'string' ? { waitForSelector: captureRaw.waitForSelector } : {}),
      ...(captureRaw.fullPage === true ? { fullPage: true } : {}),
      ...(typeof captureRaw.authProfile === 'string' ? { authProfile: captureRaw.authProfile } : {}),
    },
    ...(typeof raw.entryFile === 'string' ? { entryFile: raw.entryFile } : {}),
    ...(typeof raw.routerFile === 'string' ? { routerFile: raw.routerFile } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
    ...(a11y ? { a11y } : {}),
    ...(typeof raw.beforeFile === 'string' ? { beforeFile: raw.beforeFile } : {}),
    ...(typeof raw.capturedWith === 'string' ? { capturedWith: raw.capturedWith } : {}),
    ...(typeof raw.capturedAt === 'string' ? { capturedAt: raw.capturedAt } : {}),
    ...(imageSize ? { imageSize } : {}),
  };
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest?: Manifest;
}

export function validateManifest(input: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['manifest must be a JSON object'], warnings };
  }
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    errors.push(`unsupported manifest schemaVersion ${String(raw.schemaVersion)} (expected ${MANIFEST_SCHEMA_VERSION})`);
  }
  if (!Array.isArray(raw.screens) || raw.screens.length === 0) {
    errors.push('manifest.screens must be a non-empty array');
    return { ok: false, errors, warnings };
  }
  const screens: ScreenRecord[] = [];
  const seen = new Set<string>();
  (raw.screens as unknown[]).forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      errors.push(`screens[${index}] is not an object`);
      return;
    }
    const screen = normalizeScreen(item as Record<string, unknown>, index, warnings);
    if (seen.has(screen.id)) {
      errors.push(`duplicate screen id "${screen.id}"`);
      return;
    }
    seen.add(screen.id);
    screens.push(screen);
  });
  if (errors.length) return { ok: false, errors, warnings };

  const designRaw = (raw.designSystem ?? {}) as Record<string, unknown>;
  const tokenRaw = (designRaw.tokens ?? {}) as Record<string, unknown>;
  const tokens: DesignTokens = {
    colors: (tokenRaw.colors as Record<string, string>) ?? {},
    fonts: (tokenRaw.fonts as Record<string, string>) ?? {},
    radii: (tokenRaw.radii as Record<string, string>) ?? {},
    spacing: (tokenRaw.spacing as Record<string, string>) ?? {},
    shadows: (tokenRaw.shadows as Record<string, string>) ?? {},
  };
  const statsRaw = (raw.stats ?? {}) as Record<string, unknown>;
  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : new Date().toISOString(),
    projectRoot: typeof raw.projectRoot === 'string' ? raw.projectRoot : process.cwd(),
    framework: asStringArray(raw.framework),
    language: (raw.language as Manifest['language']) ?? 'unknown',
    platform: asPlatform(raw.platform),
    designSystem: {
      sources: Array.isArray(designRaw.sources) ? (designRaw.sources as DesignSystemRecord['sources']) : [],
      tokens,
    },
    screens,
    stats: {
      screens: screens.length,
      filesScanned: typeof statsRaw.filesScanned === 'number' ? statsRaw.filesScanned : 0,
      filesMapped: typeof statsRaw.filesMapped === 'number' ? statsRaw.filesMapped : 0,
      durationMs: typeof statsRaw.durationMs === 'number' ? statsRaw.durationMs : 0,
    },
    warnings: [...asStringArray(raw.warnings), ...warnings],
    ...(typeof raw.devCommand === 'string' ? { devCommand: raw.devCommand } : {}),
    ...(typeof raw.baseUrl === 'string' ? { baseUrl: raw.baseUrl } : {}),
  };
  return { ok: true, errors, warnings, manifest };
}

export function loadManifest(file: string): Manifest {
  if (!existsSync(file)) {
    throw usageError(`manifest not found: ${file}`, 'run "node scripts/discover-screens.ts --root ." first');
  }
  const result = validateManifest(readJson<unknown>(file));
  if (!result.ok || !result.manifest) {
    throw new StudioError(`invalid manifest: ${result.errors.join('; ')}`, {
      hint: 're-run discovery or fix the reported fields',
    });
  }
  return result.manifest;
}

export function saveManifest(file: string, manifest: Manifest): void {
  writeJsonAtomic(file, { ...manifest, stats: { ...manifest.stats, screens: manifest.screens.length } });
}

export function findScreen(manifest: Manifest, idOrRoute: string): ScreenRecord {
  const byId = manifest.screens.find((s) => s.id === idOrRoute);
  if (byId) return byId;
  const byRoute = manifest.screens.find((s) => s.route === idOrRoute);
  if (byRoute) return byRoute;
  throw usageError(`unknown screen "${idOrRoute}"`, `available: ${manifest.screens.map((s) => s.id).join(', ')}`);
}

/** Folder name for the exported handoff: `03-dashboard`. */
export function screenHandoffDir(manifest: Manifest, screen: ScreenRecord): string {
  const index = manifest.screens.findIndex((s) => s.id === screen.id);
  return `${pad2(index + 1)}-${slugify(screen.id)}`;
}

export function screenFileCandidates(screen: ScreenRecord): string[] {
  return [
    ...(screen.entryFile ? [screen.entryFile] : []),
    ...screen.componentFiles,
    ...screen.styleFiles,
    ...screen.layoutFiles,
  ];
}

export function relFile(manifest: Manifest, absolutePath: string): string {
  return relPosix(manifest.projectRoot, absolutePath);
}
