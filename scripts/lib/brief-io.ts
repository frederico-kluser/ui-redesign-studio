/** Brief loading/scaffolding shared by the generator and the wallet CLI. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { usageError } from './cli.ts';
import type { Manifest } from './manifest.ts';
import { briefFromManifest, briefToJson, validateBrief, type DesignBrief } from './prompt.ts';
import { readJsonIfExists, writeTextAtomic } from './paths.ts';

export function loadBrief(file: string, manifest?: Manifest, createIfMissing = true): DesignBrief {
  const existing = readJsonIfExists<unknown>(file);
  if (existing) {
    const result = validateBrief(existing);
    if (!result.ok || !result.brief) {
      throw usageError(`invalid design brief (${file}): ${result.errors.join('; ')}`, 'fix the fields listed above');
    }
    return result.brief;
  }
  if (!createIfMissing || !manifest) {
    throw usageError(`design brief not found: ${file}`, 'run discover-screens.ts to scaffold one');
  }
  const template = briefFromManifest(manifest);
  writeTextAtomic(file, briefToJson(template));
  writeTextAtomic(join(file, '..', 'brief.example.json'), briefToJson(template));
  return template;
}

export function briefExists(file: string): boolean {
  return existsSync(file);
}
