/** Reading the on-disk variant checkpoint (used by gallery, server and handoff). */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { VARIANTS, type VariantId } from './prompt.ts';
import { readJsonIfExists } from './paths.ts';

export interface VariantMeta {
  screenId: string;
  variant: VariantId;
  model: string;
  resolution: string;
  provider?: string;
  attempts?: number;
  latencyMs?: number;
  usage?: { cost?: number; promptTokens?: number; imageTokens?: number };
  file: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  mock?: boolean;
  generatedAt: string;
  promptHash?: string;
  anchor?: { screenId: string; variant: VariantId };
  palette?: {
    observed: string[];
    drift?: { expected: string; observed: string; distance: number; withinTolerance: boolean }[];
  };
  padding?: { left: number; top: number; right: number; bottom: number };
}

export interface VariantRecord {
  variant: VariantId;
  file: string;
  relative: string;
  bytes: number;
  meta?: VariantMeta;
}

const FILE_RE = /^(A|B|C)\.(png|jpg|jpeg|webp)$/i;

export function listVariantRecords(sessionDir: string, screenId: string): VariantRecord[] {
  const dir = join(sessionDir, 'variants', screenId);
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir);
  const records: VariantRecord[] = [];
  for (const variant of VARIANTS) {
    const meta = readJsonIfExists<VariantMeta>(join(dir, `${variant}.meta.json`));
    // Prefer the file recorded in the meta: a regenerated variant may switch
    // format (jpeg vs png) and the previous one can still be on disk.
    let file: string | undefined;
    if (meta?.file && existsSync(join(dir, meta.file))) file = meta.file;
    if (!file) {
      const candidates = entries
        .filter((entry) => FILE_RE.test(entry) && entry[0]?.toUpperCase() === variant)
        .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      file = candidates[0]?.name;
    }
    if (!file) continue;
    const abs = join(dir, file);
    records.push({
      variant,
      file: abs,
      relative: `variants/${screenId}/${file}`,
      bytes: statSync(abs).size,
      ...(meta ? { meta } : {}),
    });
  }
  return records;
}

export function variantFile(sessionDir: string, screenId: string, variant: VariantId): string | undefined {
  return listVariantRecords(sessionDir, screenId).find((record) => record.variant === variant)?.file;
}

export function totalGeneratedCost(sessionDir: string, screenIds: string[]): number {
  let total = 0;
  for (const screenId of screenIds) {
    for (const record of listVariantRecords(sessionDir, screenId)) {
      if (record.meta?.usage?.cost) total += record.meta.usage.cost;
    }
  }
  return Math.round(total * 10_000) / 10_000;
}
