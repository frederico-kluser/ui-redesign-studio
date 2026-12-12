/**
 * Deterministic prompt compiler: turns a human intent + design brief + screen
 * context into three structurally different, Nano Banana 3 friendly prompts.
 *
 * The five-block recipe mirrors Google's prompting guidance:
 *   1. edit directive & target      4. content & language anchor
 *   2. intent translation           5. preservation clause & anchor role
 *   3. variant axis delta
 */

import { StudioError, usageError } from './cli.ts';
import type { DesignTokens, Manifest, ScreenRecord } from './manifest.ts';

export const VARIANTS = ['A', 'B', 'C'] as const;
export type VariantId = (typeof VARIANTS)[number];

export const VARIANT_LABELS: Record<VariantId, { name: string; axis: string; effort: string }> = {
  A: { name: 'Conservative evolution', axis: 'Low blast radius — re-skin only', effort: 'low' },
  B: { name: 'Balanced redesign', axis: 'Target intent — reorganize within the page', effort: 'medium' },
  C: { name: 'Bold exploration', axis: 'High impact — new spatial composition', effort: 'high' },
};

export type ThemeMode = 'dark' | 'light' | 'mixed';
export type Density = 'compact' | 'comfortable' | 'airy';

export interface DesignBriefPalette {
  background: string;
  surface: string;
  surfaceElevated?: string;
  text: string;
  textMuted?: string;
  accent: string;
  accentContrast?: string;
  border?: string;
  success?: string;
  warning?: string;
  danger?: string;
}

export interface DesignBrief {
  intent: string;
  theme: ThemeMode;
  palette: DesignBriefPalette;
  typography: { display?: string; body: string; mono?: string; weights?: string };
  surfaces: { radius: string; elevation: string; density: Density; borders?: string; texture?: string };
  language: string;
  constraints?: string[];
  notes?: string[];
  /** Optional extra art direction appended to specific screen/variant calls. */
  overrides?: Record<string, Partial<Record<VariantId, string>>>;
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function validateBrief(input: unknown): { ok: boolean; errors: string[]; brief?: DesignBrief } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['brief must be a JSON object'] };
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.intent !== 'string' || raw.intent.trim().length < 4) {
    errors.push('brief.intent must describe the desired redesign (>= 4 characters)');
  }
  const theme = raw.theme;
  if (theme !== 'dark' && theme !== 'light' && theme !== 'mixed') {
    errors.push('brief.theme must be "dark", "light" or "mixed"');
  }
  const palette = raw.palette as Record<string, unknown> | undefined;
  if (!palette || typeof palette !== 'object') {
    errors.push('brief.palette must be an object with hex colors');
  } else {
    for (const key of ['background', 'surface', 'text', 'accent'] as const) {
      const value = palette[key];
      if (typeof value !== 'string' || !HEX.test(value)) errors.push(`brief.palette.${key} must be a hex color`);
    }
    for (const key of ['surfaceElevated', 'textMuted', 'accentContrast', 'border', 'success', 'warning', 'danger'] as const) {
      const value = palette[key];
      if (value !== undefined && (typeof value !== 'string' || !HEX.test(value))) {
        errors.push(`brief.palette.${key} must be a hex color when present`);
      }
    }
  }
  const typography = raw.typography as Record<string, unknown> | undefined;
  if (!typography || typeof typography.body !== 'string' || !typography.body.trim()) {
    errors.push('brief.typography.body must name the UI font family');
  }
  const surfaces = raw.surfaces as Record<string, unknown> | undefined;
  if (!surfaces || typeof surfaces.radius !== 'string' || typeof surfaces.elevation !== 'string') {
    errors.push('brief.surfaces.radius and brief.surfaces.elevation are required strings');
  }
  if (surfaces && surfaces.density !== undefined && !['compact', 'comfortable', 'airy'].includes(String(surfaces.density))) {
    errors.push('brief.surfaces.density must be compact, comfortable or airy');
  }
  if (typeof raw.language !== 'string' || !raw.language.trim()) {
    errors.push('brief.language must be a language tag such as "pt-BR"');
  }
  if (errors.length) return { ok: false, errors };

  const p = palette as Record<string, string>;
  const surfacesRaw = surfaces as Record<string, unknown>;
  const typographyRaw = typography as Record<string, unknown>;
  const brief: DesignBrief = {
    intent: String(raw.intent).trim(),
    theme: theme as ThemeMode,
    palette: {
      background: p.background as string,
      surface: p.surface as string,
      text: p.text as string,
      accent: p.accent as string,
      ...(p.surfaceElevated ? { surfaceElevated: p.surfaceElevated } : {}),
      ...(p.textMuted ? { textMuted: p.textMuted } : {}),
      ...(p.accentContrast ? { accentContrast: p.accentContrast } : {}),
      ...(p.border ? { border: p.border } : {}),
      ...(p.success ? { success: p.success } : {}),
      ...(p.warning ? { warning: p.warning } : {}),
      ...(p.danger ? { danger: p.danger } : {}),
    },
    typography: {
      body: String(typographyRaw.body),
      ...(typeof typographyRaw.display === 'string' ? { display: typographyRaw.display } : {}),
      ...(typeof typographyRaw.mono === 'string' ? { mono: typographyRaw.mono } : {}),
      ...(typeof typographyRaw.weights === 'string' ? { weights: typographyRaw.weights } : {}),
    },
    surfaces: {
      radius: String(surfacesRaw.radius),
      elevation: String(surfacesRaw.elevation),
      density: (surfacesRaw.density as Density) ?? 'comfortable',
      ...(typeof surfacesRaw.borders === 'string' ? { borders: surfacesRaw.borders } : {}),
      ...(typeof surfacesRaw.texture === 'string' ? { texture: surfacesRaw.texture } : {}),
    },
    language: String(raw.language),
    ...(Array.isArray(raw.constraints) ? { constraints: raw.constraints.filter((v): v is string => typeof v === 'string') } : {}),
    ...(Array.isArray(raw.notes) ? { notes: raw.notes.filter((v): v is string => typeof v === 'string') } : {}),
    ...(raw.overrides && typeof raw.overrides === 'object' ? { overrides: raw.overrides as DesignBrief['overrides'] } : {}),
  };
  return { ok: true, errors: [], brief };
}

const COLOR_ROLE_HINTS: [keyof DesignBriefPalette, RegExp][] = [
  ['background', /^(bg|background|canvas|base|app[-_]?bg)/i],
  ['surface', /^(card|surface|panel|sheet|elevation[-_]?1)/i],
  ['text', /^(fg|text|foreground|ink|on[-_]?bg)/i],
  ['accent', /^(primary|accent|brand|action|cta|link)/i],
  ['border', /^(border|stroke|divider|outline)/i],
];

function pickColor(colors: Record<string, string>, hints: RegExp): string | undefined {
  for (const [name, value] of Object.entries(colors)) {
    if (hints.test(name) && HEX.test(value)) return value.toUpperCase();
  }
  return undefined;
}

/** Build a starting brief from the tokens discovered in the repository. */
export function briefFromManifest(manifest: Manifest, intent = ''): DesignBrief {
  const colors = manifest.designSystem.tokens.colors ?? {};
  const fonts = manifest.designSystem.tokens.fonts ?? {};
  const radii = manifest.designSystem.tokens.radii ?? {};
  const pick = (hints: RegExp): string | undefined => pickColor(colors, hints);
  const background = pick(/^(bg|background|canvas|base)/i) ?? '#0F1115';
  const surface = pick(/^(card|surface|panel)/i) ?? '#181C22';
  const text = pick(/^(fg|text|foreground|ink)/i) ?? '#F4F5F7';
  const accent = pick(/^(primary|accent|brand|action|cta)/i) ?? '#3B82F6';
  const border = pick(/^(border|stroke|divider)/i) ?? '#252B36';
  const radius = Object.values(radii).find((v) => /px|rem/.test(v)) ?? '16px';
  const fontEntry = Object.entries(fonts)[0];
  return {
    intent: intent || 'Modernize the visual system while preserving every feature, label and navigation path.',
    theme: 'dark',
    palette: {
      background,
      surface,
      surfaceElevated: surface,
      text,
      textMuted: '#9CA3AF',
      accent,
      accentContrast: '#0B1020',
      border,
    },
    typography: { body: fontEntry?.[1] ?? 'Inter', display: fontEntry?.[1] ?? 'Inter' },
    surfaces: {
      radius,
      elevation: 'subtle 1px border plus a soft ambient shadow; no heavy drop shadows',
      density: 'comfortable',
      borders: `1px solid ${border}`,
    },
    language: 'pt-BR',
    constraints: [
      'Preserve the product name, logo mark and brand accent.',
      'Never change numbers, currency values, dates or identifiers.',
      'Keep the interface in its original language.',
    ],
  };
}

export interface PromptContext {
  screen: ScreenRecord;
  brief: DesignBrief;
  variant: VariantId;
  hasAnchor: boolean;
  totalScreens?: number;
}

export interface CompiledBlock {
  name: string;
  content: string;
}

export interface CompiledPrompt {
  screenId: string;
  screenName: string;
  variant: VariantId;
  variantName: string;
  prompt: string;
  blocks: CompiledBlock[];
  estimatedInputTokens: number;
  hasAnchor: boolean;
}

function quoteList(items: string[], limit = 14): string {
  const unique = [...new Set(items.map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 120))].slice(0, limit);
  return unique.map((item) => `"${item.replace(/"/g, '\\"')}"`).join(', ');
}

function platformLabel(screen: ScreenRecord): string {
  return screen.platform === 'mobile' ? 'mobile app screen' : screen.platform === 'desktop' ? 'desktop app screen' : 'web app screen';
}

function variantDirective(variant: VariantId): string {
  if (variant === 'A') {
    return [
      'Variation A — conservative evolution (low blast radius).',
      'Apply only a token-level restyle. Keep the exact grid and column structure, element order, alignment, stacking order, the position of every button, the navigation hierarchy and every wireframe block exactly where it is.',
      'Move nothing, merge nothing, add nothing, remove nothing. Change only the visual tokens: background and surface colors, typography family/weights/sizes, corner radii, separators, borders, elevation and the internal padding rhythm of existing containers.',
    ].join(' ');
  }
  if (variant === 'B') {
    return [
      'Variation B — balanced redesign (target intent).',
      'Keep the same information architecture, regions and reading order, but re-proportion the layout: adjust column widths, spacing rhythm, card padding, the type scale and the visual hierarchy of the primary call to action.',
      'Keep the same page architecture and every functional element; do not remove or rename features, fields, routes or navigation destinations.',
    ].join(' ');
  }
  return [
    'Variation C — bold exploration (high impact).',
    'Propose a new spatial composition for this screen: for example a compact side rail instead of the top bar, a bento-style grouping of the key metrics, or a restructured content hierarchy.',
    'Recompose within the same frame and content: promote the primary balance to a hero band, group the table into a denser card, or collapse the rail. Keep the business purpose of the screen, the critical user actions and the primary copy; every string must still appear verbatim and exactly once.',
  ].join(' ');
}

function variantKeepList(variant: VariantId): string {
  if (variant === 'A') {
    return 'the exact layout grid, the number and order of blocks, the position of buttons, the navigation bar and every visible text string';
  }
  if (variant === 'B') {
    return 'all functionality, form fields, table columns, routes, navigation destinations and every domain label listed above';
  }
  return 'the purpose of the screen, the critical actions the user must be able to perform and the primary copy';
}

export function compilePrompt(context: PromptContext): CompiledPrompt {
  const { screen, brief, variant, hasAnchor } = context;
  const p = brief.palette;
  const overrides = brief.overrides?.[screen.id]?.[variant];
  const a11y = screen.a11y;

  const block1 = [
    `Redesign the app interface shown in Image 1 — the current ${platformLabel(screen)} "${screen.name}"${
      screen.route && screen.route !== '/' ? ` at route ${screen.route}` : ''
    }.`,
    'Image 1 is the source and the sole authority for content, structure, data and function; this prompt is the authority for the new visual style.',
    hasAnchor
      ? 'Image 2 is a visual system reference only: take from it ONLY the palette, the typography voice, the corner radii and the elevation treatment — never its content, layout, imagery or text.'
      : '',
    'Produce a flat, production-ready interface image that fills the entire canvas.',
  ]
    .filter(Boolean)
    .join(' ');

  const themeLine = `Theme: ${brief.theme}.`;
  const paletteLine = [
    `Background ${p.background}`,
    `cards/surfaces ${p.surface}`,
    p.surfaceElevated && p.surfaceElevated !== p.surface ? `elevated surfaces ${p.surfaceElevated}` : '',
    `primary text ${p.text}`,
    p.textMuted ? `muted text ${p.textMuted}` : '',
    `accent / primary action ${p.accent}`,
    p.accentContrast ? `text on accent ${p.accentContrast}` : '',
    p.border ? `borders and dividers ${p.border}` : '',
    p.success ? `positive states ${p.success}` : '',
    p.warning ? `warning states ${p.warning}` : '',
    p.danger ? `danger states ${p.danger}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  const typographyLine = [
    `UI typography: ${brief.typography.body}`,
    brief.typography.display && brief.typography.display !== brief.typography.body
      ? `display headings: ${brief.typography.display}`
      : '',
    brief.typography.mono ? `numeric/monospaced figures: ${brief.typography.mono}` : 'tabular numerals for financial figures',
    brief.typography.weights ? `weights: ${brief.typography.weights}` : 'max two font weights for hierarchy',
  ]
    .filter(Boolean)
    .join('; ');
  const surfacesLine = [
    `corner radius ${brief.surfaces.radius}`,
    `elevation: ${brief.surfaces.elevation}`,
    brief.surfaces.borders ? `borders: ${brief.surfaces.borders}` : '',
    `density: ${brief.surfaces.density}`,
    brief.surfaces.texture ? `surface treatment: ${brief.surfaces.texture}` : '',
    'a consistent 4px spacing grid with generous breathing room around groups',
  ]
    .filter(Boolean)
    .join('; ');
  const block2 = [
    `Apply this design system precisely, using the exact hexadecimal colors and named fonts:`,
    `${themeLine} ${paletteLine}.`,
    `${typographyLine}.`,
    `Geometry and surfaces: ${surfacesLine}.`,
    `User intent to materialize: "${brief.intent}"`,
    ...(brief.constraints?.length ? [`Brand rules that must hold: ${brief.constraints.join(' ')}`] : []),
    ...(overrides ? [`Additional art direction for this screen: ${overrides}`] : []),
  ].join(' ');

  const labelParts: string[] = [];
  if (a11y) {
    if (a11y.navItems.length) labelParts.push(`Navigation items: ${quoteList(a11y.navItems)}.`);
    if (a11y.headings.length) labelParts.push(`Headings: ${quoteList(a11y.headings, 8)}.`);
    if (a11y.ctas.length) labelParts.push(`Primary actions: ${quoteList(a11y.ctas, 8)}.`);
    if (a11y.labels.length) labelParts.push(`Key labels: ${quoteList(a11y.labels, 16)}.`);
  }
  const block3 = labelParts.length
    ? [
        'Reproduce the user-visible content of Image 1 exactly as written, with the same position and role, and with exactly these strings and no others:',
        ...labelParts,
        `Keep the interface language at ${brief.language}.`,
        'Do not translate, reword, abbreviate, truncate, reorder data values or change currency formats, dates and numbers.',
        'Do not invent new copy, metrics, menu items, charts, avatars, badges or placeholder text.',
      ].join(' ')
    : [
        'Preserve every visible string, number, currency value, icon meaning and menu label exactly as it appears in Image 1.',
        `Keep the interface language at ${brief.language}. Do not translate or paraphrase any text and do not invent new copy or data.`,
      ].join(' ');

  const block4 = variantDirective(variant);

  const block5 = [
    `Keep from Image 1: ${variantKeepList(variant)}.`,
    'Keep every element aligned to a consistent grid, with one clear visual hierarchy and coherent optical spacing.',
    `Output only the finished flat application screen filling the entire canvas: no browser chrome, no address bar, no tabs, no device bezel, no phone mockup, no watermark, no caption, no annotation, no surrounding background and no drop shadow outside the canvas.`,
    'Return a single flat image of the interface. Do not write prose, explanations or any text outside the interface. The result must look like a real screenshot of a shipped product, not a concept board.',
  ]
    .filter(Boolean)
    .join(' ');

  const blocks: CompiledBlock[] = [
    { name: 'edit-directive-and-roles', content: block1 },
    { name: 'intent-translation', content: block2 },
    { name: 'content-anchor', content: block3 },
    { name: 'variant-axis', content: block4 },
    { name: 'preservation-and-anchor', content: block5 },
  ];
  const prompt = blocks.map((block) => block.content).join('\n\n');
  return {
    screenId: screen.id,
    screenName: screen.name,
    variant,
    variantName: VARIANT_LABELS[variant].name,
    prompt,
    blocks,
    estimatedInputTokens: Math.ceil(prompt.length / 4),
    hasAnchor,
  };
}

export function compileScreenPrompts(
  screen: ScreenRecord,
  brief: DesignBrief,
  hasAnchor: boolean,
): CompiledPrompt[] {
  return VARIANTS.map((variant) => compilePrompt({ screen, brief, variant, hasAnchor }));
}

export function assertBrief(input: unknown): DesignBrief {
  const result = validateBrief(input);
  if (!result.ok || !result.brief) {
    throw usageError(`invalid design brief: ${result.errors.join('; ')}`, 'start from brief.example.json written by discover-screens.ts');
  }
  return result.brief;
}

export function summarizeTokens(tokens: DesignTokens, limit = 24): string[] {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(tokens.colors).slice(0, limit)) lines.push(`color.${name} = ${value}`);
  for (const [name, value] of Object.entries(tokens.fonts).slice(0, 8)) lines.push(`font.${name} = ${value}`);
  for (const [name, value] of Object.entries(tokens.radii).slice(0, 8)) lines.push(`radius.${name} = ${value}`);
  return lines;
}

export function ensurePromptFiles(
  screens: ScreenRecord[],
  brief: DesignBrief,
  hasAnchor: boolean,
): Map<string, CompiledPrompt[]> {
  const map = new Map<string, CompiledPrompt[]>();
  for (const screen of screens) map.set(screen.id, compileScreenPrompts(screen, brief, hasAnchor));
  return map;
}

export function briefToJson(brief: DesignBrief): string {
  return `${JSON.stringify(brief, null, 2)}\n`;
}

export function describeVariant(variant: VariantId): string {
  const info = VARIANT_LABELS[variant];
  return `${variant} · ${info.name} — ${info.axis} (estimated code effort: ${info.effort})`;
}

export function allVariants(): readonly VariantId[] {
  return VARIANTS;
}

export function promptHash(prompt: string): string {
  let hash = 0;
  for (let i = 0; i < prompt.length; i++) hash = (Math.imul(hash, 31) + prompt.charCodeAt(i)) | 0;
  return Math.abs(hash).toString(36);
}

export function coerceBriefOrThrow(value: unknown): DesignBrief {
  if (!value) throw new StudioError('missing design brief', { code: 2 });
  return assertBrief(value);
}
