/**
 * Image engineering with sharp: deterministic normalization for the model,
 * zero-distortion aspect alignment (pad + crop-back) and palette sampling used
 * by the handoff's design-system delta.
 */

import sharp from 'sharp';
import { StudioError } from './cli.ts';

export const MODEL_ASPECT_RATIOS = [
  '1:1',
  '1:4',
  '1:8',
  '2:3',
  '3:2',
  '3:4',
  '4:1',
  '4:3',
  '4:5',
  '5:4',
  '8:1',
  '9:16',
  '16:9',
  '21:9',
] as const;

export type ModelAspectRatio = (typeof MODEL_ASPECT_RATIOS)[number] | 'auto';

export interface ImageInfo {
  width: number;
  height: number;
  format: string;
  bytes: number;
  hasAlpha: boolean;
  mime: string;
}

export interface PaddingFractions {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  tiff: 'image/tiff',
};

/** Binary format detection is authoritative — OpenRouter may omit media_type. */
export function sniffImageFormat(buffer: Buffer): { format: 'png' | 'jpeg' | 'webp' | 'gif' | 'unknown'; mime: string } {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { format: 'png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { format: 'jpeg', mime: 'image/jpeg' };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { format: 'webp', mime: 'image/webp' };
  }
  if (buffer.length >= 6 && buffer.toString('ascii', 0, 3) === 'GIF') {
    return { format: 'gif', mime: 'image/gif' };
  }
  return { format: 'unknown', mime: 'application/octet-stream' };
}

export function extensionForFormat(format: string): string {
  if (format === 'jpeg' || format === 'jpg') return 'jpg';
  if (format === 'webp') return 'webp';
  if (format === 'gif') return 'gif';
  return 'png';
}

export async function probeImage(buffer: Buffer): Promise<ImageInfo> {
  const meta = await sharp(buffer).metadata();
  const sniffed = sniffImageFormat(buffer);
  const format = (meta.format ?? sniffed.format) as string;
  return {
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    format,
    bytes: buffer.length,
    hasAlpha: Boolean(meta.hasAlpha),
    mime: MIME[format] ?? sniffed.mime,
  };
}

export function ratioValue(ratio: ModelAspectRatio): number | null {
  if (ratio === 'auto') return null;
  const [w, h] = ratio.split(':').map(Number);
  if (!w || !h) return null;
  return w / h;
}

/** Nearest preset (log distance) — always returns a valid model ratio. */
export function nearestAspectRatio(width: number, height: number): ModelAspectRatio {
  const target = Math.log(width / height);
  let best: ModelAspectRatio = '16:9';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const ratio of MODEL_ASPECT_RATIOS) {
    const value = ratioValue(ratio);
    if (!value) continue;
    const distance = Math.abs(Math.log(value) - target);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = ratio;
    }
  }
  return best;
}

export async function dominantColor(buffer: Buffer): Promise<{ r: number; g: number; b: number }> {
  try {
    const stats = await sharp(buffer).stats();
    const dominant = (stats as unknown as { dominant?: { r: number; g: number; b: number } }).dominant;
    if (dominant) return { r: dominant.r, g: dominant.g, b: dominant.b };
  } catch {
    // fall through to a neutral background
  }
  return { r: 15, g: 17, b: 21 };
}

export interface PreparedReference {
  buffer: Buffer;
  info: ImageInfo;
  mime: string;
  dataUrl: string;
  /** padding introduced to match the model aspect ratio, as fractions of the output */
  padding: PaddingFractions;
  sourceAspect: number;
  targetAspect: number;
  aspectRatio: ModelAspectRatio;
}

export interface PrepareOptions {
  maxEdge?: number;
  quality?: number;
  /** pad (default, zero distortion) or crop to the target aspect */
  fit?: 'pad' | 'crop';
  aspectRatio?: ModelAspectRatio;
}

/**
 * Normalize a screenshot for Nano Banana 3: EXIF-rotate, pad/crop to a supported
 * aspect ratio, cap the longest edge and encode WebP q90 (keeps payloads small
 * and clear of the 413 limit).
 */
export async function prepareReference(buffer: Buffer, options: PrepareOptions = {}): Promise<PreparedReference> {
  const maxEdge = options.maxEdge ?? 2048;
  const quality = options.quality ?? 90;
  const fit = options.fit ?? 'pad';
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new StudioError('image has no dimensions (corrupt file?)', { code: 2 });

  const sourceAspect = width / height;
  const aspectRatio = options.aspectRatio ?? nearestAspectRatio(width, height);
  const target = ratioValue(aspectRatio) ?? sourceAspect;
  const padding: PaddingFractions = { left: 0, top: 0, right: 0, bottom: 0 };
  let pipeline = sharp(buffer).rotate();

  const equal = Math.abs(Math.log(sourceAspect) - Math.log(target)) < 0.002;
  if (fit === 'crop') {
    if (!equal) {
      const cropWidth = sourceAspect > target ? Math.round(height * target) : width;
      const cropHeight = sourceAspect > target ? height : Math.round(width / target);
      pipeline = pipeline.extract({
        left: Math.max(0, Math.floor((width - cropWidth) / 2)),
        top: Math.max(0, Math.floor((height - cropHeight) / 2)),
        width: Math.min(width, cropWidth),
        height: Math.min(height, cropHeight),
      });
    }
    pipeline = pipeline.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
  } else {
    // A single resize is mandatory: sharp coalesces consecutive resize() calls,
    // so a first padding canvas followed by a second resize would be discarded.
    let canvasWidth = width;
    let canvasHeight = height;
    if (!equal) {
      canvasWidth = sourceAspect > target ? width : Math.round(height * target);
      canvasHeight = sourceAspect > target ? Math.round(width / target) : height;
    }
    const scale = Math.min(1, maxEdge / Math.max(canvasWidth, canvasHeight));
    const finalWidth = Math.max(16, Math.round(canvasWidth * scale));
    const finalHeight = Math.max(16, Math.round(canvasHeight * scale));
    const containScale = Math.min(finalWidth / width, finalHeight / height);
    const contentWidth = width * containScale;
    const contentHeight = height * containScale;
    padding.left = (finalWidth - contentWidth) / 2 / finalWidth;
    padding.right = padding.left;
    padding.top = (finalHeight - contentHeight) / 2 / finalHeight;
    padding.bottom = padding.top;
    const background = equal ? undefined : await dominantColor(buffer);
    pipeline = pipeline.resize({
      width: finalWidth,
      height: finalHeight,
      fit: 'contain',
      position: 'center',
      ...(background ? { background: { ...background, alpha: 1 } } : {}),
    });
  }

  const out = await pipeline.webp({ quality, effort: 4 }).toBuffer({ resolveWithObject: true });
  const info: ImageInfo = {
    width: out.info.width,
    height: out.info.height,
    format: 'webp',
    bytes: out.data.length,
    hasAlpha: out.info.channels === 4,
    mime: 'image/webp',
  };
  return {
    buffer: out.data,
    info,
    mime: 'image/webp',
    dataUrl: `data:image/webp;base64,${out.data.toString('base64')}`,
    padding,
    sourceAspect,
    targetAspect: target,
    aspectRatio,
  };
}

/** Remove the padding added before generation (mirrors prepareReference). */
export async function cropPadding(buffer: Buffer, padding: PaddingFractions): Promise<Buffer> {
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const left = Math.round(width * padding.left);
  const top = Math.round(height * padding.top);
  const right = Math.round(width * padding.right);
  const bottom = Math.round(height * padding.bottom);
  const cropWidth = width - left - right;
  const cropHeight = height - top - bottom;
  if (cropWidth < 16 || cropHeight < 16) return buffer;
  return sharp(buffer)
    .extract({ left, top, width: cropWidth, height: cropHeight })
    .png()
    .toBuffer();
}

export async function encodePng(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer).png({ compressionLevel: 9 }).toBuffer();
}

export async function savePng(buffer: Buffer, file: string): Promise<ImageInfo> {
  const png = await encodePng(buffer);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(file, png);
  return probeImage(png);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface PlaceholderOptions {
  width: number;
  height: number;
  screenName: string;
  variant: 'A' | 'B' | 'C';
  palette?: { background: string; surface: string; accent: string; text: string };
  index?: number;
  total?: number;
  note?: string;
}

/**
 * Deterministic offline placeholder used by `--mock`. It is a real PNG that
 * looks like a wireframe so the gallery, comparisons and handoff can be tested
 * end-to-end without spending a cent.
 */
export async function makePlaceholder(options: PlaceholderOptions): Promise<Buffer> {
  const { width, height, screenName, variant, index = 1, total = 1 } = options;
  const palette = options.palette ?? { background: '#0F1115', surface: '#181C22', accent: '#3B82F6', text: '#F4F5F7' };
  const scale = width / 1440;
  const pad = Math.round(56 * scale);
  const radius = Math.round(18 * scale);
  const bar = Math.round(64 * scale);
  const cardHeight = Math.round(180 * scale);
  const accentByVariant: Record<string, string> = { A: palette.accent, B: '#22C55E', C: '#F59E0B' };
  const accent = accentByVariant[variant] ?? palette.accent;
  const titleSize = Math.round(34 * scale);
  const labelSize = Math.round(20 * scale);
  const small = Math.round(15 * scale);
  const cards = variant === 'C' ? 7 : variant === 'B' ? 5 : 4;
  let cardsMarkup = '';
  for (let i = 0; i < cards; i++) {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const cardWidth = (width - pad * 2 - Math.round(24 * scale) * 2) / 3;
    const x = pad + col * (cardWidth + Math.round(24 * scale));
    const y = bar + pad + Math.round(120 * scale) + row * (cardHeight + Math.round(24 * scale));
    cardsMarkup += `
      <rect x="${x}" y="${y}" width="${cardWidth}" height="${cardHeight}" rx="${radius}" fill="${palette.surface}" stroke="#2A3140" stroke-width="1"/>
      <rect x="${x + 24 * scale}" y="${y + 28 * scale}" width="${cardWidth * 0.4}" height="${12 * scale}" rx="${6 * scale}" fill="#4B5563"/>
      <rect x="${x + 24 * scale}" y="${y + 60 * scale}" width="${cardWidth * 0.62}" height="${26 * scale}" rx="${8 * scale}" fill="${i === 0 ? accent : palette.text}" opacity="${i === 0 ? 0.9 : 0.75}"/>
      <rect x="${x + 24 * scale}" y="${y + 104 * scale}" width="${cardWidth * 0.5}" height="${10 * scale}" rx="${5 * scale}" fill="#3F4756"/>
    `;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" fill="${palette.background}"/>
    <rect x="0" y="0" width="${width}" height="${bar}" fill="${palette.surface}"/>
    <circle cx="${pad + 10 * scale}" cy="${bar / 2}" r="${12 * scale}" fill="${accent}"/>
    <text x="${pad + 34 * scale}" y="${bar / 2 + 7 * scale}" font-family="Segoe UI, Inter, Arial, sans-serif" font-size="${labelSize}" fill="${palette.text}">${escapeXml(screenName)}</text>
    <text x="${width - pad}" y="${bar / 2 + 7 * scale}" text-anchor="end" font-family="Segoe UI, Inter, Arial, sans-serif" font-size="${small}" fill="#9CA3AF">${escapeXml(`variant ${variant} · mock`)}</text>
    <text x="${pad}" y="${bar + pad + titleSize}" font-family="Segoe UI, Inter, Arial, sans-serif" font-size="${titleSize}" font-weight="600" fill="${palette.text}">${escapeXml(screenName)}</text>
    <text x="${pad}" y="${bar + pad + titleSize + 34 * scale}" font-family="Segoe UI, Inter, Arial, sans-serif" font-size="${small + 2}" fill="#9CA3AF">${escapeXml(`${index}/${total} · offline placeholder generated by ui-redesign-studio`)}</text>
    <rect x="${width - pad - 260 * scale}" y="${bar + pad + 10 * scale}" width="${260 * scale}" height="${56 * scale}" rx="${radius}" fill="${accent}"/>
    <text x="${width - pad - 130 * scale}" y="${bar + pad + 46 * scale}" text-anchor="middle" font-family="Segoe UI, Inter, Arial, sans-serif" font-size="${labelSize}" font-weight="600" fill="#0B1020">${escapeXml('Primary action')}</text>
    ${cardsMarkup}
    <text x="${width - pad}" y="${height - pad / 2}" text-anchor="end" font-family="Segoe UI, Inter, Arial, sans-serif" font-size="${small}" fill="#6B7280">${escapeXml(options.note ?? 'MOCK — no API credits used')}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Deterministic palette extraction (coarse histogram) — no external service. */
export async function samplePalette(buffer: Buffer, count = 5): Promise<string[]> {
  const { data, info } = await sharp(buffer)
    .resize(48, 48, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const buckets = new Map<number, { r: number; g: number; b: number; n: number }>();
  for (let i = 0; i + 2 < data.length; i += 3) {
    const r = data[i] as number;
    const g = data[i + 1] as number;
    const b = data[i + 2] as number;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.r += r;
      bucket.g += g;
      bucket.b += b;
      bucket.n += 1;
    } else {
      buckets.set(key, { r, g, b, n: 1 });
    }
  }
  const pixels = info.width * info.height;
  return [...buckets.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, count)
    .map((bucket) => {
      const hex = (value: number): string => Math.round(value / bucket.n).toString(16).padStart(2, '0');
      return `#${hex(bucket.r)}${hex(bucket.g)}${hex(bucket.b)}`.toUpperCase();
    });
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '');
  const value = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.slice(0, 6);
  const int = Number.parseInt(value, 16);
  return { r: (int >> 16) & 0xff, g: (int >> 8) & 0xff, b: int & 0xff };
}

/** Simple perceptual-ish distance (weighted RGB) between two hex colors. */
export function colorDistance(a: string, b: string): number {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const rMean = (ca.r + cb.r) / 2;
  const dr = ca.r - cb.r;
  const dg = ca.g - cb.g;
  const db = ca.b - cb.b;
  return Math.sqrt((2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db);
}

export interface PaletteDrift {
  expected: string;
  observed: string;
  distance: number;
  withinTolerance: boolean;
}

/**
 * The model honours hex colors only approximately (measured drift of a few
 * units per channel). This gate reports the real drift so the handoff can name
 * the sampled value instead of pretending the requested one survived.
 */
export function paletteDrift(expected: string[], observed: string[], tolerance = 40): PaletteDrift[] {
  return expected.map((expectedHex) => {
    let best = observed[0] ?? expectedHex;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const observedHex of observed) {
      const distance = colorDistance(expectedHex, observedHex);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = observedHex;
      }
    }
    return {
      expected: expectedHex.toUpperCase(),
      observed: best.toUpperCase(),
      distance: Math.round(bestDistance),
      withinTolerance: bestDistance <= tolerance,
    };
  });
}

export async function imageBytes(buffer: Buffer): Promise<number> {
  return buffer.byteLength;
}
