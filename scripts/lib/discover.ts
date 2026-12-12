/**
 * Static discovery of screens, routes, component/style files and design tokens.
 *
 * This is deliberately zero-dependency: framework conventions plus a tolerant
 * import graph are enough to answer the two questions the handoff must answer —
 * "how do I reach this screen?" and "which files do I edit?". No compiler API,
 * no network, deterministic output.
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { globToRegExp, readTextSafe, walkFiles, type WalkedFile } from './glob.ts';
import {
  MANIFEST_SCHEMA_VERSION,
  emptyTokens,
  type A11ySnapshot,
  type CaptureStep,
  type DesignSystemRecord,
  type DesignTokens,
  type Manifest,
  type Platform,
  type ScreenRecord,
} from './manifest.ts';
import { relPosix, slugify, toPosix } from './paths.ts';

const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro', '.dart']);
const STYLE_EXT = new Set(['.css', '.scss', '.sass', '.less', '.styl', '.pcss']);
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.css', '.scss', '.module.css', '.dart'];

export interface DiscoverOptions {
  root: string;
  baseUrl?: string;
  include?: string[];
  exclude?: string[];
  maxScreens?: number;
  maxImportDepth?: number;
  platform?: 'auto' | 'web' | 'mobile' | 'manual';
  routeParams?: Record<string, string>;
}

export interface DiscoveredScreen extends ScreenRecord {
  discoveryKind: string;
}

export interface DiscoverResult {
  manifest: Manifest;
  screens: DiscoveredScreen[];
  designSystem: DesignSystemRecord;
  suggestedBaseUrl?: string;
  devCommand?: string;
}

interface RouteCandidate {
  route: string;
  title?: string;
  entryFile: string;
  routerFile?: string;
  elementFile?: string;
  kind: string;
  layoutFiles?: string[];
  platform: Platform;
  steps?: CaptureStep[];
  a11y?: A11ySnapshot;
  notes?: string;
}

interface PackageInfo {
  name?: string;
  scripts?: Record<string, string>;
  dependencies: Record<string, string>;
}

function humanize(segment: string): string {
  return segment
    .replace(/[:*[\]]/g, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function routeToId(route: string): string {
  if (route === '/' || route === '') return 'home';
  const cleaned = route
    .replace(/\[\[?\.\.\.?[^\]]*\]\]?/g, '')
    .replace(/:[A-Za-z0-9_]+/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/[^A-Za-z0-9/]+/g, '-');
  const id = slugify(cleaned.replace(/\//g, '-'));
  return id || 'home';
}

function routeName(route: string, title?: string): string {
  if (title && title.trim()) return title.trim().slice(0, 60);
  if (route === '/' || route === '') return 'Home';
  const last = route.split('/').filter(Boolean).pop() ?? route;
  return humanize(last.replace(/\[|\]|:/g, '')) || 'Screen';
}

function stripExt(file: string): string {
  return file.replace(/\.[A-Za-z0-9]+$/, '');
}

function nextRouteFromPage(rel: string): string {
  const withoutPrefix = rel.replace(/^src\//, '').replace(/^app\//, '').replace(/\/(page|route)\.(t|j)sx?$/, '');
  const segments = withoutPrefix
    .split('/')
    .filter(Boolean)
    .filter((segment) => !/^\(.*\)$/.test(segment))
    .filter((segment) => !segment.startsWith('@'))
    .map((segment) => {
      if (segment.startsWith('[[...') || segment.startsWith('[...')) return `:${segment.replace(/[\[\].]/g, '')}*`;
      if (segment.startsWith('[')) return `:${segment.replace(/[\[\]]/g, '')}`;
      return segment;
    });
  return segments.length ? `/${segments.join('/')}` : '/';
}

function pagesRouteFromFile(rel: string): string {
  const withoutPrefix = rel.replace(/^src\//, '').replace(/^pages\//, '').replace(/\.[A-Za-z0-9]+$/, '');
  const segments = withoutPrefix
    .split('/')
    .filter(Boolean)
    .filter((segment) => segment !== 'index')
    .map((segment) => {
      if (segment.startsWith('[[...') || segment.startsWith('[...')) return `:${segment.replace(/[\[\].]/g, '')}*`;
      if (segment.startsWith('[')) return `:${segment.replace(/[\[\]]/g, '')}`;
      return segment;
    });
  return segments.length ? `/${segments.join('/')}` : '/';
}

function remixRouteFromFile(rel: string): string {
  const name = rel.replace(/^app\/routes\//, '').replace(/\.[A-Za-z0-9]+$/, '');
  if (name === '_index' || name === 'index') return '/';
  const segments = name
    .split('.')
    .filter((segment) => segment && segment !== '_index' && segment !== 'layout')
    .map((segment) => (segment.startsWith('$') ? `:${segment.slice(1)}` : segment));
  return segments.length ? `/${segments.join('/')}` : '/';
}

function nuxtRouteFromFile(rel: string): string {
  const withoutPrefix = rel.replace(/^pages\//, '').replace(/\.vue$/, '');
  const segments = withoutPrefix
    .split('/')
    .filter(Boolean)
    .filter((segment) => segment !== 'index')
    .map((segment) => (segment.startsWith('_') ? `:${segment.slice(1)}` : segment));
  return segments.length ? `/${segments.join('/')}` : '/';
}

function svelteKitRoute(rel: string): string {
  const withoutPrefix = rel.replace(/^src\/routes/, '').replace(/\/?\+page\.svelte$/, '');
  const segments = withoutPrefix.split('/').filter(Boolean);
  return segments.length ? `/${segments.join('/')}` : '/';
}

function astroRoute(rel: string): string {
  const withoutPrefix = rel.replace(/^src\/pages\//, '').replace(/\.astro$/, '');
  const segments = withoutPrefix.split('/').filter(Boolean).filter((s) => s !== 'index');
  return segments.length ? `/${segments.join('/')}` : '/';
}

function expoRoute(rel: string): string {
  const withoutPrefix = rel.replace(/^src\//, '').replace(/^app\//, '').replace(/\.[A-Za-z0-9]+$/, '');
  const segments = withoutPrefix
    .split('/')
    .filter(Boolean)
    .filter((segment) => !/^\(.*\)$/.test(segment))
    .map((segment) => (segment.startsWith('[') ? `:${segment.replace(/[\[\]]/g, '')}` : segment));
  return segments.length ? `/${segments.join('/')}` : '/';
}

function htmlSemantics(html: string): { title?: string; a11y: A11ySnapshot } {
  const text = (value: string): string =>
    value
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  const pickAll = (regex: RegExp, limit: number): string[] => {
    const out: string[] = [];
    for (const match of html.matchAll(regex)) {
      const value = text(match[1] ?? '');
      if (value && value.length <= 120 && !out.includes(value)) out.push(value);
      if (out.length >= limit) break;
    }
    return out;
  };
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const titleText = titleMatch ? text(titleMatch[1] ?? '') : h1 ? text(h1[1] ?? '') : undefined;
  const navBlock = /<nav[^>]*>([\s\S]*?)<\/nav>/i.exec(html);
  return {
    title: titleText ? titleText.split(/\s*[·|—–]\s*/)[0]?.trim() : undefined,
    a11y: {
      headings: [...pickAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi, 8)],
      navItems: navBlock ? pickAllFrom(navBlock[1] ?? '', /<a\b[^>]*>([\s\S]*?)<\/a>/gi, 10) : [],
      ctas: pickAll(/<button[^>]*>([\s\S]*?)<\/button>/gi, 8),
      labels: [
        ...pickAll(/<label[^>]*>([\s\S]*?)<\/label>/gi, 8),
        ...pickAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, 8),
      ],
    },
  };
}

function pickAllFrom(html: string, regex: RegExp, limit: number): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(regex)) {
    const value = (match[1] ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    if (value && value.length <= 120 && !out.includes(value)) out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

function readPackage(root: string): PackageInfo {
  const file = join(root, 'package.json');
  if (!existsSync(file)) return { dependencies: {} };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return {
      ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
      ...(raw.scripts && typeof raw.scripts === 'object' ? { scripts: raw.scripts as Record<string, string> } : {}),
      dependencies: { ...(raw.dependencies as Record<string, string>), ...(raw.devDependencies as Record<string, string>) },
    };
  } catch {
    return { dependencies: {} };
  }
}

export function detectFrameworks(root: string, files: WalkedFile[], pkg: PackageInfo): string[] {
  const deps = pkg.dependencies;
  const found: string[] = [];
  const has = (name: string): boolean => Boolean(deps[name]);
  if (has('next')) found.push('next');
  if (has('@remix-run/react') || has('@remix-run/node')) found.push('remix');
  if (has('react-router') || has('react-router-dom') || has('@react-router/dev')) found.push('react-router');
  if (has('nuxt') || has('nuxt3')) found.push('nuxt');
  if (has('@sveltejs/kit')) found.push('sveltekit');
  else if (has('svelte')) found.push('svelte');
  if (has('astro')) found.push('astro');
  if (has('expo')) found.push('expo');
  else if (has('react-native')) found.push('react-native');
  if (has('@angular/core')) found.push('angular');
  if (has('vue') && has('vue-router')) found.push('vue-router');
  if (existsSync(join(root, 'pubspec.yaml'))) found.push('flutter');
  if (!found.length) {
    if (files.some((file) => /^src\/routes\/.*\+page\.svelte$/.test(file.rel))) found.push('sveltekit');
    else if (files.some((file) => /^src\/app\/.*page\.(t|j)sx?$/.test(file.rel) || /^app\/.*page\.(t|j)sx?$/.test(file.rel))) found.push('next');
    else if (files.some((file) => file.rel.endsWith('.html'))) found.push('static-html');
  }
  return found;
}

export function detectLanguage(frameworks: string[], files: WalkedFile[]): Manifest['language'] {
  if (frameworks.includes('flutter')) return 'dart';
  const ts = files.filter((file) => /\.(ts|tsx|vue|svelte|astro)$/.test(file.rel)).length;
  const js = files.filter((file) => /\.(js|jsx|mjs|cjs)$/.test(file.rel)).length;
  if (ts && js) return 'mixed';
  if (ts) return 'ts';
  if (js) return 'js';
  return 'unknown';
}

interface AliasRule {
  prefix: string;
  targets: string[];
}

function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const char = input[i] as string;
    const next = input[i + 1];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        i += 1;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += char;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function loadAliases(root: string): { baseUrl: string; rules: AliasRule[] } {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(file, 'utf8'))) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      const baseUrl = resolve(root, parsed.compilerOptions?.baseUrl ?? '.');
      const rules: AliasRule[] = [];
      for (const [prefix, targets] of Object.entries(parsed.compilerOptions?.paths ?? {})) {
        rules.push({ prefix: prefix.replace(/\*$/, ''), targets: targets.map((t) => resolve(baseUrl, t.replace(/\*$/, ''))) });
      }
      return { baseUrl, rules };
    } catch {
      // ignore malformed tsconfig
    }
  }
  return { baseUrl: root, rules: [] };
}

function tryResolveFile(candidate: string): string | undefined {
  if (existsSync(candidate)) {
    if (!extname(candidate)) {
      for (const ext of RESOLVE_EXTENSIONS) if (existsSync(candidate + ext)) return candidate + ext;
    }
    return candidate;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (existsSync(candidate + ext)) return candidate + ext;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const indexFile = join(candidate, `index${ext}`);
    if (existsSync(indexFile)) return indexFile;
  }
  return undefined;
}

function resolveSpecifier(fromAbs: string, spec: string, aliases: { baseUrl: string; rules: AliasRule[] }, root: string): string | undefined {
  if (!spec || /^(https?:|data:|node:|\/)/.test(spec)) return undefined;
  if (spec.startsWith('.')) {
    return tryResolveFile(resolve(dirname(fromAbs), spec));
  }
  for (const rule of aliases.rules) {
    if (spec === rule.prefix.replace(/\*$/, '') || spec.startsWith(rule.prefix)) {
      const rest = spec.slice(rule.prefix.length).replace(/^\//, '');
      for (const target of rule.targets) {
        const resolved = tryResolveFile(join(target, rest));
        if (resolved) return resolved;
        if (!rest) {
          const indexResolved = tryResolveFile(target);
          if (indexResolved) return indexResolved;
        }
      }
    }
  }
  for (const base of [root, join(root, 'src'), join(root, 'app')]) {
    const resolved = tryResolveFile(join(base, spec));
    if (resolved) return resolved;
  }
  return undefined;
}

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;

export function parseImports(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec && !out.includes(spec)) out.push(spec);
  }
  return out;
}

export interface FileGraph {
  componentFiles: string[];
  styleFiles: string[];
  layoutFiles: string[];
}

export function mapFileGraph(
  root: string,
  entryAbs: string,
  options: { maxDepth?: number; maxFiles?: number; aliases?: { baseUrl: string; rules: AliasRule[] } } = {},
): FileGraph {
  const aliases = options.aliases ?? loadAliases(root);
  const maxDepth = options.maxDepth ?? 3;
  const maxFiles = options.maxFiles ?? 80;
  const componentFiles: string[] = [];
  const styleFiles: string[] = [];
  const layoutFiles: string[] = [];
  const visited = new Set<string>([entryAbs]);
  const queue: { abs: string; depth: number }[] = [{ abs: entryAbs, depth: 0 }];
  while (queue.length) {
    const current = queue.shift() as { abs: string; depth: number };
    if (current.depth >= maxDepth) continue;
    const text = readTextSafe(current.abs);
    if (!text) continue;
    for (const spec of parseImports(text)) {
      const resolved = resolveSpecifier(current.abs, spec, aliases, root);
      if (!resolved || visited.has(resolved)) continue;
      const rel = relPosix(root, resolved);
      const ext = extname(resolved).toLowerCase();
      if (STYLE_EXT.has(ext)) {
        if (!styleFiles.includes(rel)) styleFiles.push(rel);
        visited.add(resolved);
        continue;
      }
      if (!CODE_EXT.has(ext)) continue;
      visited.add(resolved);
      if (componentFiles.length + styleFiles.length + layoutFiles.length >= maxFiles) break;
      if (/[/\\](layout|app-?shell|shell|frame|root-?layout)\.(t|j)sx?$|[/\\]layouts?[/\\]/.test(resolved)) {
        if (!layoutFiles.includes(rel)) layoutFiles.push(rel);
      } else if (!componentFiles.includes(rel)) {
        componentFiles.push(rel);
      }
      queue.push({ abs: resolved, depth: current.depth + 1 });
    }
  }
  return {
    componentFiles: componentFiles.sort(),
    styleFiles: styleFiles.sort(),
    layoutFiles: layoutFiles.sort(),
  };
}

function parseJsxRouteAttributes(attrs: string): { path?: string; index?: boolean } {
  const pathMatch = /\bpath\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*["'`]([^"'`]*)["'`]\s*\})/.exec(attrs);
  const index = /\bindex\b(?:\s*=\s*\{?\s*true\s*\}?)?/.test(attrs);
  return {
    ...(pathMatch ? { path: pathMatch[1] ?? pathMatch[2] ?? pathMatch[3] ?? '' } : {}),
    ...(index ? { index: true } : {}),
  };
}

function joinRoutePaths(parent: string, child: string): string {
  if (!child) return parent || '/';
  if (child.startsWith('/')) return child;
  const base = parent === '/' ? '' : parent.replace(/\/$/, '');
  return `${base}/${child}`.replace(/\/{2,}/g, '/');
}

export function extractJsxRoutes(text: string): string[] {
  return extractJsxRouteEntries(text).map((entry) => entry.path);
}

export interface JsxRouteEntry {
  path: string;
  componentName?: string;
}

interface RouteTag {
  kind: 'open' | 'close';
  attrs: string;
  selfClosing: boolean;
}

/** Scan JSX tags while ignoring `>` inside braces/strings (e.g. element={<X />}). */
function tokenizeRouteTags(text: string): RouteTag[] {
  const tags: RouteTag[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('</Route', i)) {
      tags.push({ kind: 'close', attrs: '', selfClosing: false });
      i += 8;
      continue;
    }
    if (text.startsWith('<Route', i)) {
      const boundary = text[i + 6] ?? '';
      if (!/[\s/>]/.test(boundary)) {
        i += 1;
        continue;
      }
      let j = i + 6;
      let depth = 0;
      let quote: string | null = null;
      while (j < text.length) {
        const char = text[j] as string;
        if (quote) {
          if (char === '\\') j += 1;
          else if (char === quote) quote = null;
        } else if (char === '"' || char === "'" || char === '`') {
          quote = char;
        } else if (char === '{') {
          depth += 1;
        } else if (char === '}') {
          depth = Math.max(0, depth - 1);
        } else if (char === '>' && depth === 0) {
          break;
        }
        j += 1;
      }
      const tagText = text.slice(i, j + 1);
      tags.push({ kind: 'open', attrs: text.slice(i + 6, j), selfClosing: /\/\s*>$/.test(tagText) });
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return tags;
}

/** JSX routes with the element/Component name when the router declares one. */
export function extractJsxRouteEntries(text: string): JsxRouteEntry[] {
  const routes: string[] = [];
  const entries: JsxRouteEntry[] = [];
  const stack: string[] = [];
  for (const tag of tokenizeRouteTags(text)) {
    if (tag.kind === 'close') {
      stack.pop();
      continue;
    }
    const { path, index } = parseJsxRouteAttributes(tag.attrs);
    const route = path ?? (index ? '' : undefined);
    const parent = stack[stack.length - 1] ?? '';
    if (route !== undefined) {
      const full = joinRoutePaths(parent, route);
      if (!routes.includes(full)) {
        routes.push(full);
        const component =
          /element\s*=\s*\{\s*<\s*([A-Z][A-Za-z0-9_]*)/.exec(tag.attrs)?.[1] ??
          /\bComponent\s*=\s*\{\s*([A-Z][A-Za-z0-9_]*)/.exec(tag.attrs)?.[1] ??
          /\bComponent\s*=\s*\{?\s*([A-Z][A-Za-z0-9_]*)/.exec(tag.attrs)?.[1];
        entries.push({ path: full, ...(component ? { componentName: component } : {}) });
      }
      if (!tag.selfClosing) stack.push(full);
    } else if (!tag.selfClosing) {
      stack.push(parent);
    }
  }
  return entries;
}

export function extractObjectRoutes(text: string): string[] {
  const routes: string[] = [];
  const re = /\bpath\s*:\s*["'`]([^"'`]+)["'`]/g;
  for (const match of text.matchAll(re)) {
    const route = match[1] as string;
    if (route && !routes.includes(route)) routes.push(route);
  }
  return routes;
}

function resolveComponentImport(
  fileAbs: string,
  name: string,
  aliases: { baseUrl: string; rules: AliasRule[] },
  root: string,
): string | undefined {
  const text = readTextSafe(fileAbs);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`import\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s*from\\s*["']([^"']+)["']`),
    new RegExp(`import\\s+${escaped}\\s+from\\s*["']([^"']+)["']`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const resolved = resolveSpecifier(fileAbs, match[1], aliases, root);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

/** Global styles imported by the app entry (theme.css/globals.css live there). */
export function collectGlobalStyles(root: string, files: WalkedFile[]): string[] {
  const aliases = loadAliases(root);
  const entryNames = /^(?:src\/)?(?:main|index|app|_app)\.(?:tsx|ts|jsx|js)$/;
  const styles: string[] = [];
  for (const file of files) {
    if (!entryNames.test(file.rel)) continue;
    for (const spec of parseImports(readTextSafe(file.abs))) {
      const resolved = resolveSpecifier(file.abs, spec, aliases, root);
      if (!resolved) continue;
      const extension = extname(resolved).toLowerCase();
      if (!STYLE_EXT.has(extension)) continue;
      const rel = relPosix(root, resolved);
      if (!styles.includes(rel)) styles.push(rel);
    }
  }
  return styles.sort();
}

function candidate(
  route: string,
  entryRel: string,
  kind: string,
  platform: Platform,
  extra: Partial<RouteCandidate> = {},
): RouteCandidate {
  return { route: route || '/', entryFile: entryRel, kind, platform, ...extra };
}

export function detectRoutes(
  root: string,
  files: WalkedFile[],
  frameworks: string[],
  options: DiscoverOptions,
): RouteCandidate[] {
  const routes: RouteCandidate[] = [];
  const push = (candidateRoute: RouteCandidate): void => {
    if (options.exclude?.length) {
      const patterns = options.exclude.map(globToRegExp);
      if (patterns.some((pattern) => pattern.test(candidateRoute.entryFile) || pattern.test(candidateRoute.route))) return;
    }
    routes.push(candidateRoute);
  };

  if (frameworks.includes('next')) {
    const pagePattern = /^(?:src\/)?app\/(?:.*\/)?(?:page|route)\.(?:tsx|ts|jsx|js|mdx)$/;
    for (const file of files) {
      if (!pagePattern.test(file.rel)) continue;
      const route = nextRouteFromPage(file.rel);
      const layouts = files
        .filter((other) => /^(?:src\/)?app\/.*layout\.(?:tsx|ts|jsx|js)$/.test(other.rel))
        .filter((other) => {
          const otherDir = dirname(other.rel);
          return file.rel.startsWith(`${otherDir}/`) && other.abs !== file.abs;
        })
        .map((other) => other.rel)
        .sort();
      push(candidate(route, file.rel, 'next-app-router', 'web', { layoutFiles: layouts }));
    }
    for (const file of files) {
      const match = /^(?:src\/)?pages\/(.+)\.(?:tsx|ts|jsx|js)$/.exec(file.rel);
      if (!match) continue;
      const inner = match[1] as string;
      if (inner.startsWith('_') || inner.startsWith('api/')) continue;
      push(candidate(pagesRouteFromFile(file.rel), file.rel, 'next-pages-router', 'web'));
    }
  }

  if (frameworks.includes('remix')) {
    for (const file of files) {
      if (!/^app\/routes\/.+\.(?:tsx|ts|jsx|js)$/.test(file.rel)) continue;
      if (/\.test\./.test(file.rel)) continue;
      push(candidate(remixRouteFromFile(file.rel), file.rel, 'remix', 'web'));
    }
  }

  if (frameworks.includes('react-router')) {
    const aliases = loadAliases(root);
    for (const file of files) {
      if (!/\.(?:tsx|ts|jsx|js)$/.test(file.rel)) continue;
      const text = readTextSafe(file.abs);
      if (!/react-router/.test(text)) continue;
      const jsxEntries = extractJsxRouteEntries(text);
      const objectRoutes = jsxEntries.length ? [] : extractObjectRoutes(text);
      for (const entry of jsxEntries) {
        if (entry.path.includes('*') && entry.path !== '*') continue;
        const elementAbs = entry.componentName ? resolveComponentImport(file.abs, entry.componentName, aliases, root) : undefined;
        push(
          candidate(entry.path, elementAbs ? relPosix(root, elementAbs) : file.rel, 'react-router', 'web', {
            routerFile: file.rel,
            ...(elementAbs ? { elementFile: relPosix(root, elementAbs) } : {}),
          }),
        );
      }
      for (const route of objectRoutes) {
        if (route.includes('*') && route !== '*') continue;
        push(candidate(route, file.rel, 'react-router', 'web', { routerFile: file.rel }));
      }
    }
  }

  if (frameworks.includes('vue-router')) {
    for (const file of files) {
      if (!/\.(?:ts|js|mjs)$/.test(file.rel)) continue;
      const text = readTextSafe(file.abs);
      if (!/vue-router/.test(text)) continue;
      for (const route of extractObjectRoutes(text)) push(candidate(route, file.rel, 'vue-router', 'web'));
    }
  }

  if (frameworks.includes('nuxt')) {
    for (const file of files) {
      if (!/^pages\/.+\.vue$/.test(file.rel)) continue;
      push(candidate(nuxtRouteFromFile(file.rel), file.rel, 'nuxt', 'web'));
    }
  }

  if (frameworks.includes('sveltekit')) {
    for (const file of files) {
      if (!/^src\/routes\/(?:.*\/)?\+page\.svelte$/.test(file.rel)) continue;
      push(candidate(svelteKitRoute(file.rel), file.rel, 'sveltekit', 'web'));
    }
  }

  if (frameworks.includes('astro')) {
    for (const file of files) {
      if (!/^src\/pages\/.+\.astro$/.test(file.rel)) continue;
      if (file.rel.includes('/_')) continue;
      push(candidate(astroRoute(file.rel), file.rel, 'astro', 'web'));
    }
  }

  if (frameworks.includes('expo')) {
    for (const file of files) {
      const match = /^(?:src\/)?app\/(.+)\.(?:tsx|ts|jsx|js)$/.exec(file.rel);
      if (!match) continue;
      const inner = match[1] as string;
      if (/^_layout$/.test(inner) || inner.startsWith('+') || inner.includes('/_layout')) continue;
      if (inner.startsWith('api/')) continue;
      push(candidate(expoRoute(file.rel), file.rel, 'expo-router', 'mobile'));
    }
  } else if (frameworks.includes('react-native')) {
    for (const file of files) {
      const match = /^(?:src\/)?(?:screens|app)\/(.+)\.(?:tsx|ts|jsx|js)$/.exec(file.rel);
      if (!match) continue;
      const inner = match[1] as string;
      if (/(^|\/)(index|App|navigation)$/.test(inner)) continue;
      push(candidate(`/${kebab(inner)}`, file.rel, 'react-native-screen', 'mobile'));
    }
  }

  if (frameworks.includes('angular')) {
    for (const file of files) {
      if (!/(routes|routing)(\.module)?\.(?:ts|js)$/.test(file.rel)) continue;
      const text = readTextSafe(file.abs);
      for (const route of extractObjectRoutes(text)) {
        if (route === '**') continue;
        push(candidate(route.startsWith('/') ? route : `/${route}`, file.rel, 'angular', 'web'));
      }
    }
  }

  if (frameworks.includes('flutter')) {
    for (const file of files) {
      if (!file.rel.startsWith('lib/') || !file.rel.endsWith('.dart')) continue;
      const text = readTextSafe(file.abs);
      const patterns = [
        /GoRoute\(\s*path:\s*['"]([^'"]+)['"]/g,
        /['"](\/[A-Za-z0-9_\-/:]+)['"]\s*:\s*\([^)]*\)\s*=>\s*([A-Za-z0-9_]+)/g,
        /MaterialPageRoute\([^)]*builder:\s*\([^)]*\)\s*=>\s*([A-Za-z0-9_]+)/g,
      ];
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) {
          const routeValue = match[1] as string;
          if (pattern === patterns[2]) {
            push(candidate(`/${kebab(routeValue.replace(/Screen$|Page$/g, ''))}`, file.rel, 'flutter-route', 'mobile'));
          } else if (routeValue.startsWith('/')) {
            push(candidate(routeValue, file.rel, 'flutter-route', 'mobile'));
          }
        }
      }
      if (/_screen\.dart$|_page\.dart$/.test(file.rel)) {
        const name = basename(file.rel).replace(/_screen\.dart$|_page\.dart$/, '');
        push(candidate(`/${kebab(name)}`, file.rel, 'flutter-file', 'mobile'));
      }
    }
  }

  if (!routes.length || frameworks.includes('static-html')) {
    const excluded = /(^|\/)(node_modules|dist|build|out|\.next|coverage)\//;
    for (const file of files) {
      if (!file.rel.endsWith('.html') || excluded.test(file.rel)) continue;
      const html = readTextSafe(file.abs);
      const semantics = htmlSemantics(html);
      const base = file.rel.replace(/\.html$/, '');
      const withoutPages = base.replace(/^(?:src\/)?pages\//, '');
      const route =
        withoutPages === 'index'
          ? '/'
          : `/${withoutPages.replace(/\/index$/, '').split('/').filter(Boolean).join('/')}`;
      push(
        candidate(route, file.rel, 'static-html', 'web', {
          ...(semantics.title ? { title: semantics.title } : {}),
          a11y: semantics.a11y,
          notes: `static file: ${file.rel}`,
        }),
      );
    }
  }

  // Manual import fallback: screens-input/<file>.png|jpg|webp
  if (!routes.length) {
    const manual = files.filter((file) => /^screens-input\/.+\.(?:png|jpe?g|webp)$/i.test(file.rel));
    for (const file of manual) {
      const name = basename(file.rel).replace(/\.[A-Za-z0-9]+$/, '');
      push(candidate(`/${kebab(name)}`, file.rel, 'manual-import', 'manual', { notes: 'manual screenshot import' }));
    }
  }

  return routes;
}

function kebab(input: string): string {
  return input
    .replace(/\./g, '/')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .replace(/[^A-Za-z0-9/:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1 ');
}

function camelToKebab(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
}

function readQuoted(text: string, start: number): { value: string; end: number } {
  const quote = text[start] as string;
  let out = '';
  let i = start + 1;
  while (i < text.length) {
    const char = text[i] as string;
    if (char === '\\') {
      out += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (char === quote) return { value: out, end: i + 1 };
    out += char;
    i += 1;
  }
  return { value: out, end: i };
}

function matchBracket(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let i = start;
  let inString = false;
  let quote = '';
  while (i < text.length) {
    const char = text[i] as string;
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === quote) inString = false;
    } else if (char === '"' || char === "'" || char === '`') {
      inString = true;
      quote = char;
    } else if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** Tolerant parser for a JS object literal: `{ a: '#fff', b: { c: '4px' } }`. */
export function parseObjectLiteral(body: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i] as string)) i += 1;
    if (i >= body.length || body[i] === '}') break;
    let key = '';
    if (['"', "'", '`'].includes(body[i] as string)) {
      const quoted = readQuoted(body, i);
      key = quoted.value;
      i = quoted.end;
    } else {
      const start = i;
      while (i < body.length && body[i] !== ':' && body[i] !== '}' && body[i] !== '\n') i += 1;
      key = body.slice(start, i).trim();
    }
    while (i < body.length && /\s/.test(body[i] as string)) i += 1;
    if (body[i] !== ':') {
      while (i < body.length && body[i] !== ',' && body[i] !== '}') i += 1;
      continue;
    }
    i += 1;
    while (i < body.length && /\s/.test(body[i] as string)) i += 1;
    const char = body[i] as string;
    let value = '';
    if (char === '{') {
      const end = matchBracket(body, i, '{', '}');
      if (end === -1) break;
      const nested = parseObjectLiteral(body.slice(i + 1, end), `${prefix}${camelToKebab(key)}.`);
      Object.assign(out, nested);
      i = end + 1;
      continue;
    }
    if (char === '[') {
      const end = matchBracket(body, i, '[', ']');
      if (end === -1) break;
      const items = body
        .slice(i + 1, end)
        .split(',')
        .map((item) => item.trim().replace(/^['"`]|['"`]$/g, ''))
        .filter(Boolean);
      value = items.join(', ');
      i = end + 1;
    } else if (char === '"' || char === "'" || char === '`') {
      const quoted = readQuoted(body, i);
      value = quoted.value;
      i = quoted.end;
    } else {
      const start = i;
      while (i < body.length && body[i] !== ',' && body[i] !== '}') i += 1;
      value = body.slice(start, i).trim();
    }
    if (key && !key.includes('...') && value) out[`${prefix}${camelToKebab(key)}`] = value;
  }
  return out;
}

function findObjectAfterKey(text: string, key: string): Record<string, string> | undefined {
  const re = new RegExp(`\\b${key}\\s*:\\s*\\{`, 'g');
  const match = re.exec(text);
  if (!match) return undefined;
  const start = text.indexOf('{', match.index);
  const end = matchBracket(text, start, '{', '}');
  if (end === -1) return undefined;
  return parseObjectLiteral(text.slice(start + 1, end));
}

function addTokens(target: DesignTokens, source: Record<string, string>, kind: string): void {
  for (const [rawName, value] of Object.entries(source)) {
    const name = rawName.replace(/\./g, '-').replace(/^-+/, '').toLowerCase();
    if (!name || !value || value.length > 120) continue;
    if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value) || /^(rgb|hsl|oklch|color-mix)/i.test(value)) {
      target.colors[name] = value;
      continue;
    }
    if (kind === 'radii' || /radius|rounded/.test(name)) {
      target.radii[name] = value;
      continue;
    }
    if (kind === 'fonts' || /font/.test(name)) {
      target.fonts[name] = value;
      continue;
    }
    if (/shadow|elevation/.test(name)) {
      target.shadows[name] = value;
      continue;
    }
    if (/space|spacing|gap|padding/.test(name)) {
      target.spacing[name] = value;
    }
  }
}

export function extractDesignSystem(root: string, files: WalkedFile[]): DesignSystemRecord {
  const tokens = emptyTokens();
  const sources: DesignSystemRecord['sources'] = [];
  const addSource = (file: string, kind: DesignSystemRecord['sources'][number]['kind']): void => {
    if (!sources.some((source) => source.file === file && source.kind === kind)) sources.push({ file, kind });
  };

  for (const file of files) {
    if (!/tailwind\.config\.(?:js|cjs|mjs|ts)$/.test(file.rel)) continue;
    const text = stripComments(readTextSafe(file.abs));
    for (const key of ['colors', 'borderRadius', 'fontFamily', 'boxShadow', 'spacing']) {
      const block = findObjectAfterKey(text, key);
      if (!block) continue;
      addTokens(tokens, block, key === 'borderRadius' ? 'radii' : key);
    }
    addSource(file.rel, 'tailwind-config');
  }

  let cssFiles = 0;
  for (const file of files) {
    if (!STYLE_EXT.has(extname(file.rel).toLowerCase())) continue;
    if (cssFiles >= 400) break;
    cssFiles += 1;
    const text = stripComments(readTextSafe(file.abs));
    const themeBlocks: string[] = [];
    for (const keyword of ['@theme', ':root', 'html', '[data-theme', '.dark']) {
      let index = text.indexOf(keyword);
      while (index !== -1) {
        const start = text.indexOf('{', index);
        if (start === -1) break;
        const end = matchBracket(text, start, '{', '}');
        if (end === -1) break;
        themeBlocks.push(text.slice(start + 1, end));
        index = text.indexOf(keyword, end);
      }
    }
    const scope = themeBlocks.length ? themeBlocks.join('\n') : text;
    const vars: Record<string, string> = {};
    const varRe = /--([A-Za-z0-9_-]+)\s*:\s*([^;{}]+);/g;
    for (const match of scope.matchAll(varRe)) {
      const name = (match[1] as string).replace(/^color-/, '').replace(/^radius-/, 'radius-').toLowerCase();
      const value = (match[2] as string).trim();
      if (!vars[name]) vars[name] = value;
    }
    if (Object.keys(vars).length) {
      addTokens(tokens, vars, 'css');
      addSource(file.rel, themeBlocks.length ? 'tailwind-theme' : 'css-vars');
    }
  }

  for (const file of files) {
    if (!/(^|\/)DESIGN\.md$/i.test(file.rel)) continue;
    addSource(file.rel, 'design-md');
    const text = readTextSafe(file.abs);
    const frontmatter = /^---\n([\s\S]*?)\n---/m.exec(text);
    if (frontmatter) {
      const flat: Record<string, string> = {};
      for (const line of (frontmatter[1] as string).split('\n')) {
        const match = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(line);
        if (match) flat[(match[1] as string).toLowerCase()] = (match[2] as string).replace(/^["']|["']$/g, '');
      }
      addTokens(tokens, flat, 'css');
    }
  }

  if (files.some((file) => file.rel === 'package.json')) addSource('package.json', 'package-manifest');

  for (const file of files) {
    if (!/^lib\/.*\.dart$/.test(file.rel)) continue;
    const text = readTextSafe(file.abs);
    if (!/ThemeData|Color\(0x/.test(text)) continue;
    const map: Record<string, string> = {};
    const colorRe = /(?:static\s+const\s+)?Color\s+([a-zA-Z0-9_]+)\s*=\s*Color\(0x([0-9A-Fa-f]{8})\)/g;
    for (const match of text.matchAll(colorRe)) {
      map[camelToKebab(match[1] as string)] = `#${(match[2] as string).slice(2)}`;
    }
    if (Object.keys(map).length) {
      addTokens(tokens, map, 'colors');
      addSource(file.rel, 'flutter-theme');
    }
  }

  const cap = (record: Record<string, string>, limit = 80): Record<string, string> =>
    Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit));
  return {
    sources: sources.slice(0, 40),
    tokens: {
      colors: cap(tokens.colors, 120),
      fonts: cap(tokens.fonts, 30),
      radii: cap(tokens.radii, 30),
      spacing: cap(tokens.spacing, 30),
      shadows: cap(tokens.shadows, 30),
    },
  };
}

interface BaseUrlHint {
  baseUrl?: string;
  devCommand?: string;
  port: number;
  tool: string;
}

export function inferDevServer(frameworks: string[], pkg: PackageInfo): BaseUrlHint {
  const scripts = pkg.scripts ?? {};
  const script = scripts.dev ? 'npm run dev' : scripts.start ? 'npm run start' : 'npm run dev';
  if (frameworks.includes('next')) return { port: 3000, tool: 'next', devCommand: script };
  if (frameworks.includes('nuxt')) return { port: 3000, tool: 'nuxt', devCommand: script };
  if (frameworks.includes('astro')) return { port: 4321, tool: 'astro', devCommand: script };
  if (frameworks.includes('angular')) return { port: 4200, tool: 'angular', devCommand: script };
  if (frameworks.includes('expo')) return { port: 8081, tool: 'expo', devCommand: scripts.start ?? 'npx expo start' };
  if (frameworks.includes('sveltekit') || frameworks.includes('react-router') || frameworks.includes('remix')) {
    return { port: 5173, tool: 'vite', devCommand: script };
  }
  if (frameworks.includes('vue-router')) return { port: 5173, tool: 'vite', devCommand: script };
  return { port: 5173, tool: 'web', devCommand: script };
}

export function viewportFor(platform: Platform, route: string): { width: number; height: number } {
  if (platform === 'mobile') return { width: 396, height: 704 };
  return route === '/' ? { width: 1440, height: 810 } : { width: 1440, height: 810 };
}

export function discoverProject(options: DiscoverOptions): DiscoverResult {
  const started = Date.now();
  const root = resolve(options.root);
  if (!existsSync(root)) throw new Error(`project root does not exist: ${root}`);
  const warnings: string[] = [];
  const files = walkFiles(root);
  const pkg = readPackage(root);
  const frameworks = detectFrameworks(root, files, pkg);
  const language = detectLanguage(frameworks, files);
  const platform: Platform = frameworks.some((f) => ['expo', 'react-native', 'flutter'].includes(f))
    ? 'mobile'
    : 'web';
  const aliases = loadAliases(root);
  const sourceCandidates = detectRoutes(root, files, frameworks, options);

  const params = options.routeParams ?? {};
  const applyParams = (route: string): string =>
    route
      .replace(/\[\[?\.\.\.?([^\]]+)\]\]?/g, (_m, name: string) => params[name] ?? params[`*`] ?? '')
      .replace(/\[([^\]]+)\]/g, (_m, name: string) => params[name] ?? params[`*`] ?? '1')
      .replace(/:([A-Za-z0-9_]+)\*?/g, (_m, name: string) => params[name] ?? '1')
      .replace(/\/{2,}/g, '/');

  const includePatterns = options.include?.length ? options.include.map(globToRegExp) : undefined;
  const excludePatterns = options.exclude?.length ? options.exclude.map(globToRegExp) : [];
  const globalStyles = collectGlobalStyles(root, files);
  const elementFiles = new Set(sourceCandidates.map((entry) => entry.elementFile).filter((value): value is string => Boolean(value)));
  const seenRoutes = new Set<string>();
  const screens: DiscoveredScreen[] = [];
  let filesMapped = 0;

  for (const entry of sourceCandidates) {
    const route = entry.route || '/';
    if (includePatterns) {
      const haystack = `${entry.entryFile} ${route}`;
      if (!includePatterns.some((pattern) => pattern.test(entry.entryFile) || pattern.test(route) || pattern.test(haystack))) continue;
    }
    if (excludePatterns.some((pattern) => pattern.test(entry.entryFile) || pattern.test(route))) continue;
    const dedupeKey = `${route}::${entry.entryFile}`;
    if (seenRoutes.has(dedupeKey)) continue;
    seenRoutes.add(dedupeKey);

    const entryAbs = join(root, entry.entryFile);
    const graph = existsSync(entryAbs) && !/\.(png|jpe?g|webp|html)$/i.test(entry.entryFile)
      ? mapFileGraph(root, entryAbs, { maxDepth: options.maxImportDepth ?? 3, aliases })
      : { componentFiles: [], styleFiles: [], layoutFiles: [] };
    let routerGraph: FileGraph | undefined;
    if (entry.routerFile && entry.routerFile !== entry.entryFile) {
      const routerAbs = join(root, entry.routerFile);
      if (existsSync(routerAbs)) routerGraph = mapFileGraph(root, routerAbs, { maxDepth: 2, aliases });
    }
    if (/\.html$/i.test(entry.entryFile)) {
      const html = readTextSafe(entryAbs);
      for (const match of html.matchAll(/<link[^>]+href=["']([^"']+\.css)["']/gi)) {
        const href = (match[1] as string).replace(/^\.?\//, '');
        const candidatePath = join(root, href);
        if (existsSync(candidatePath)) graph.styleFiles.push(relPosix(root, candidatePath));
      }
    }
    const mergedComponents = [...new Set([...(graph.componentFiles ?? []), ...(routerGraph?.componentFiles ?? [])])]
      .filter((file) => file === entry.entryFile || !elementFiles.has(file))
      .sort();
    const mergedStyles = [...new Set([...(graph.styleFiles ?? []), ...(routerGraph?.styleFiles ?? []), ...globalStyles])].sort();
    const mergedLayouts = [...new Set([...(entry.layoutFiles ?? []), ...(graph.layoutFiles ?? []), ...(routerGraph?.layoutFiles ?? [])])].sort();
    filesMapped += new Set([entry.entryFile, ...graph.componentFiles, ...graph.styleFiles, ...graph.layoutFiles]).size;

    const virtualRoute = applyParams(route);
    const base = options.baseUrl?.replace(/\/$/, '');
    const url = base ? `${base}${virtualRoute === '/' ? '/' : virtualRoute}` : undefined;
    const captureSteps: CaptureStep[] = [];
    if (url) captureSteps.push({ action: 'goto', value: url });
    if (entry.steps?.length) captureSteps.push(...entry.steps);

    const id = routeToId(virtualRoute);
    screens.push({
      id,
      name: routeName(route, entry.title),
      route: virtualRoute,
      platform: entry.platform,
      entryFile: entry.entryFile,
      ...(entry.routerFile && entry.routerFile !== entry.entryFile ? { routerFile: entry.routerFile } : {}),
      layoutFiles: mergedLayouts,
      componentFiles: mergedComponents,
      styleFiles: mergedStyles,
      capture: {
        steps: captureSteps,
        ...(url ? { url } : {}),
        ...(base && entry.kind === 'static-html' ? { fallbackUrl: `${base}/${entry.entryFile.replace(/^\/+/, '')}` } : {}),
        viewport: viewportFor(entry.platform, route),
      },
      order: screens.length,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.a11y ? { a11y: entry.a11y } : {}),
      ...(entry.notes ? { notes: entry.notes } : {}),
      discoveryKind: entry.kind,
    });
  }

  // Unique ids (routes like /settings and /settings/profile are fine, duplicates are not).
  const usedIds = new Map<string, number>();
  for (const screen of screens) {
    const count = (usedIds.get(screen.id) ?? 0) + 1;
    usedIds.set(screen.id, count);
    if (count > 1) screen.id = `${screen.id}-${count}`;
  }

  if (!screens.length) {
    warnings.push('no screens were discovered — add --include/--root, or check the framework detection');
  }
  if (screens.some((screen) => /:[A-Za-z0-9_]+|\[/.test(screen.route))) {
    warnings.push('some routes are dynamic; pass --params name=value so capture opens a concrete URL');
  }
  if (!options.baseUrl && platform === 'web') {
    const hint = inferDevServer(frameworks, pkg);
    warnings.push(
      `no --base-url given: start "${hint.devCommand ?? 'your dev server'}" (likely http://localhost:${hint.port}) and re-run with --base-url`,
    );
  }

  screens.sort((a, b) => {
    if (a.route === '/') return -1;
    if (b.route === '/') return 1;
    return a.route.localeCompare(b.route);
  });
  screens.forEach((screen, index) => {
    screen.order = index;
  });
  if (options.maxScreens && screens.length > options.maxScreens) {
    warnings.push(`truncated to --max-screens ${options.maxScreens} (${screens.length - options.maxScreens} more discovered)`);
    screens.length = options.maxScreens;
  }

  const designSystem = extractDesignSystem(root, files);
  const devHint = inferDevServer(frameworks, pkg);
  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    projectRoot: root,
    framework: frameworks,
    language,
    platform,
    designSystem,
    screens,
    stats: {
      screens: screens.length,
      filesScanned: files.length,
      filesMapped,
      durationMs: Date.now() - started,
    },
    warnings,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(devHint.devCommand ? { devCommand: devHint.devCommand } : {}),
  };
  return {
    manifest,
    screens,
    designSystem,
    ...(options.baseUrl ? { suggestedBaseUrl: options.baseUrl } : {}),
    ...(devHint.devCommand ? { devCommand: devHint.devCommand } : {}),
  };
}

export function describeDiscovery(result: DiscoverResult): string[] {
  const lines: string[] = [];
  lines.push(`framework: ${result.manifest.framework.join(', ') || 'unknown'} (${result.manifest.language})`);
  lines.push(`screens: ${result.screens.length} · files scanned: ${result.manifest.stats.filesScanned}`);
  for (const screen of result.screens) {
    const files = screen.componentFiles.length + screen.styleFiles.length + (screen.entryFile ? 1 : 0);
    lines.push(`  ${screen.id.padEnd(24)} ${screen.route.padEnd(28)} ${screen.discoveryKind} · ${files} files`);
  }
  const tokenCount = Object.keys(result.designSystem.tokens.colors).length;
  if (tokenCount) lines.push(`design tokens: ${tokenCount} colors, ${Object.keys(result.designSystem.tokens.fonts).length} fonts`);
  return lines;
}
