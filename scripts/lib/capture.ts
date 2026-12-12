/** Pure helpers for the capture stage (testable without a browser). */

import type { A11ySnapshot } from './manifest.ts';

export interface A11yParseResult {
  snapshot: A11ySnapshot;
  roles: Record<string, string[]>;
}

/**
 * Parse Playwright's `ariaSnapshot()` YAML-ish text into the compact structure
 * the prompt compiler consumes. It is intentionally forgiving: unknown roles
 * are collected but do not break anything.
 */
export function parseAriaSnapshot(text: string): A11yParseResult {
  const roles: Record<string, string[]> = {};
  const add = (role: string, name: string): void => {
    if (!name) return;
    const clean = name.replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 140) return;
    const list = roles[role] ?? [];
    if (!list.includes(clean)) list.push(clean);
    roles[role] = list;
  };
  for (const line of text.split('\n')) {
    // Accept both `- role "Name"` (Playwright's YAML style) and `- role:`.
    const match = /^\s*-\s+([A-Za-z][A-Za-z0-9_-]*)\s*:?\s*(.*)$/.exec(line);
    if (!match) continue;
    const role = (match[1] as string).toLowerCase();
    const rest = (match[2] ?? '').trim();
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (quoted) add(role, (quoted[1] as string).replace(/\\"/g, '"'));
  }
  const unique = (items: string[] | undefined, limit: number): string[] => [...new Set(items ?? [])].slice(0, limit);
  const links = unique(roles.link, 14);
  const snapshot: A11ySnapshot = {
    headings: unique(roles.heading, 10),
    navItems: links,
    ctas: unique(roles.button, 10),
    labels: [
      ...unique(roles.textbox, 8),
      ...unique(roles.combobox, 8),
      ...unique(roles.checkbox, 6),
      ...unique(roles.switch, 6),
      ...unique(roles.tab, 8),
    ].slice(0, 16),
  };
  return { snapshot, roles };
}

export interface SlicePlan {
  index: number;
  y: number;
  height: number;
  fullPage: boolean;
}

export const CHROMIUM_TEXTURE_LIMIT = 16_384;
export const SAFE_FULL_PAGE_HEIGHT = 8_000;

/**
 * Plan how to photograph a page. Long pages are sliced into viewport bands well
 * below Chromium's 16,384px software-raster limit (fullPage silently repeats or
 * truncates above it).
 */
export function planSlices(
  documentHeight: number,
  viewportHeight: number,
  options: { fullPage?: boolean; safeHeight?: number; maxSlices?: number } = {},
): SlicePlan[] {
  const safeHeight = options.safeHeight ?? SAFE_FULL_PAGE_HEIGHT;
  const maxSlices = options.maxSlices ?? 8;
  const height = Math.max(1, Math.round(documentHeight));
  if (!options.fullPage || height <= safeHeight) {
    return [{ index: 0, y: 0, height: Math.min(height, safeHeight), fullPage: Boolean(options.fullPage) }];
  }
  const sliceHeight = Math.max(320, Math.round(viewportHeight));
  const count = Math.min(maxSlices, Math.ceil(height / sliceHeight));
  return Array.from({ length: count }, (_value, index) => ({
    index,
    y: index * sliceHeight,
    height: sliceHeight,
    fullPage: false,
  }));
}

/** Default PII selectors; every one that matches something is masked. */
export const DEFAULT_MASK_SELECTORS = [
  '.pii',
  '[data-pii]',
  '[data-sensitive]',
  '[data-testid="pii"]',
  'input[type="password"]',
];

export interface MaskAudit {
  selector: string;
  matches: number;
}

export function summarizeMaskAudit(audit: MaskAudit[]): string {
  const matched = audit.filter((entry) => entry.matches > 0);
  if (!matched.length) return 'no PII selectors matched on this page';
  return matched.map((entry) => `${entry.selector} (${entry.matches})`).join(', ');
}

/**
 * Text-level redaction runs after the a11y snapshot (so prompts keep the real
 * labels) but before the pixels are captured.
 */
export const REDACTION_PATTERNS: { name: string; source: string; replacement: string }[] = [
  { name: 'email', source: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', replacement: '••••@••••' },
  { name: 'cpf', source: '\\b\\d{3}\\.\\d{3}\\.\\d{3}-\\d{2}\\b', replacement: '•••.•••.•••-••' },
  { name: 'cnpj', source: '\\b\\d{2}\\.\\d{3}\\.\\d{3}/\\d{4}-\\d{2}\\b', replacement: '••.•••.•••/••••-••' },
  { name: 'card', source: '\\b(?:\\d[ -]?){13,19}\\b', replacement: '•••• •••• •••• ••••' },
  { name: 'phone', source: '\\+?\\d{2,3}[\\s-]?\\(?\\d{2,3}\\)?[\\s-]?\\d{4,5}[-\\s]?\\d{4}', replacement: '+•• (••) •••••-••••' },
];

export function redactionScript(patterns = REDACTION_PATTERNS): string {
  const spec = patterns.map((pattern) => ({
    re: new RegExp(pattern.source, 'g'),
    replacement: pattern.replacement,
    name: pattern.name,
  }));
  return `(() => {
    const specs = ${JSON.stringify(spec.map((p) => ({ source: p.re.source, replacement: p.replacement, name: p.name })))}.map((s) => ({ re: new RegExp(s.source, 'g'), replacement: s.replacement, name: s.name }));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let count = 0;
    for (const node of nodes) {
      let text = node.nodeValue || '';
      let changed = false;
      for (const spec of specs) {
        if (spec.re.test(text)) {
          text = text.replace(spec.re, spec.replacement);
          changed = true;
          count += 1;
        }
        spec.re.lastIndex = 0;
      }
      if (changed) node.nodeValue = text;
    }
    return count;
  })()`;
}

/** CSS injected before the shot: no animation, no caret, deterministic images. */
export const FREEZE_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  caret-color: transparent !important;
  scroll-behavior: auto !important;
}
html { scroll-behavior: auto !important; }
`;

/** Only used for full-page shots where sticky/fixed layers duplicate. */
export const UNSTICK_CSS = `
*[style*="position: fixed"], *[style*="position:fixed"],
*[style*="position: sticky"], *[style*="position:sticky"] {
  position: static !important;
}
`;

export function isWebScreen(platform: string): boolean {
  return platform === 'web' || platform === 'desktop';
}

export function normalizeHttpUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `http://${url.replace(/^\/+/, '')}`;
}

export function joinUrl(base: string, route: string): string {
  const cleanBase = base.replace(/\/+$/, '');
  const cleanRoute = route.startsWith('/') ? route : `/${route}`;
  return `${cleanBase}${cleanRoute}`;
}
