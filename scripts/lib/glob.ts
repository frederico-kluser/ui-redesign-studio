/** Minimal glob matching and filesystem walking (no external dependencies). */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { toPosix } from './paths.ts';

export function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      out += '[^/]';
      continue;
    }
    if ('/.+()|^$[]{}\\'.includes(char)) {
      out += `\\${char}`;
      continue;
    }
    out += char;
  }
  return new RegExp(`${out}$`);
}

export function matchesAny(relPath: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(relPath));
}

export const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'coverage',
  '.redesign-session',
  'redesign-handoff',
  'screens-input',
  '.venv',
  'venv',
  '__pycache__',
  'Pods',
  'DerivedData',
  '.gradle',
  '.idea',
  '.vscode',
  '.expo',
  '.dart_tool',
  'vendor',
  'target',
  'tmp',
  'temp',
]);

export interface WalkedFile {
  abs: string;
  rel: string;
  size: number;
}

export interface WalkOptions {
  ignoredDirs?: Set<string>;
  maxFiles?: number;
  maxDepth?: number;
  maxFileSize?: number;
}

export function walkFiles(root: string, options: WalkOptions = {}): WalkedFile[] {
  const ignored = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const maxFiles = options.maxFiles ?? 60_000;
  const maxDepth = options.maxDepth ?? 24;
  const maxFileSize = options.maxFileSize ?? 2_000_000;
  const out: WalkedFile[] = [];

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (ignored.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.well-known') continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      let size = 0;
      try {
        size = statSync(abs).size;
      } catch {
        continue;
      }
      if (size > maxFileSize) continue;
      out.push({ abs, rel: toPosix(relative(root, abs)), size });
    }
  }

  walk(root, 0);
  return out;
}

export function readTextSafe(file: string, limit = 1_500_000): string {
  try {
    return readFileSync(file, 'utf8').slice(0, limit);
  } catch {
    return '';
  }
}
