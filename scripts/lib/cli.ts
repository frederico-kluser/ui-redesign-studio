/**
 * Tiny dependency-free CLI toolkit shared by every ui-redesign-studio script.
 *
 * Design rules:
 *  - every script is runnable with plain `node scripts/<name>.ts` (Node >= 24
 *    strips the types natively, no build step);
 *  - `--help` always works and never touches the network or the filesystem;
 *  - machine readable output via `--json` so an agent can parse results;
 *  - failures carry an actionable hint (`Solução:` line) and a stable exit code.
 */

export const EXIT = {
  OK: 0,
  FAIL: 1,
  USAGE: 2,
  NEEDS_HUMAN: 3,
  BUDGET: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class StudioError extends Error {
  readonly code: ExitCode;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(message: string, opts: { code?: ExitCode; hint?: string; details?: unknown } = {}) {
    super(message);
    this.name = 'StudioError';
    this.code = opts.code ?? EXIT.FAIL;
    this.hint = opts.hint;
    this.details = opts.details;
  }
}

export function usageError(message: string, hint?: string): StudioError {
  return new StudioError(message, { code: EXIT.USAGE, hint });
}

/** Raised when the pipeline legitimately needs a human decision (approval, budget). */
export function needsHuman(message: string, hint?: string): StudioError {
  return new StudioError(message, { code: EXIT.NEEDS_HUMAN, hint });
}

export type OptionType = 'string' | 'number' | 'boolean' | 'array';

export interface OptionSpec {
  type: OptionType;
  alias?: string;
  default?: string | number | boolean | string[];
  /** value placeholder shown in --help, e.g. `<dir>` */
  placeholder?: string;
  desc?: string;
  choices?: readonly string[];
}

export type CliSpec = Record<string, OptionSpec>;

export interface CliMeta {
  name: string;
  summary: string;
  usage: string;
  description?: string;
  examples?: string[];
  positionals?: { name: string; required?: boolean; variadic?: boolean; desc?: string };
}

export interface ParsedArgs {
  values: Record<string, string | number | boolean | string[] | undefined>;
  positionals: string[];
  help: boolean;
}

function optionLabel(name: string, spec: OptionSpec): string {
  const alias = spec.alias ? `-${spec.alias}, ` : '    ';
  const value = spec.type === 'boolean' ? '' : ` ${spec.placeholder ?? `<${spec.type === 'array' ? 'a,b' : spec.type}>`}`;
  return `${alias}--${name}${value}`;
}

export function formatHelp(meta: CliMeta, spec: CliSpec): string {
  const lines: string[] = [];
  lines.push(`${meta.name} — ${meta.summary}`);
  lines.push('');
  lines.push(`Usage: ${meta.usage}`);
  if (meta.description) {
    lines.push('');
    lines.push(meta.description.trim());
  }
  lines.push('');
  lines.push('Options:');
  const rows = Object.entries(spec).map(([name, s]) => ({
    label: optionLabel(name, s),
    desc: [
      s.desc ?? '',
      s.default !== undefined ? `[default: ${Array.isArray(s.default) ? s.default.join(',') : String(s.default)}]` : '',
      s.choices ? `[choices: ${s.choices.join('|')}]` : '',
    ]
      .filter(Boolean)
      .join(' '),
  }));
  rows.push({ label: '    -h, --help', desc: 'show this help and exit' });
  rows.push({ label: '    --json', desc: 'emit a single JSON document on stdout' });
  rows.push({ label: '    --quiet', desc: 'suppress progress output on stderr' });
  const width = Math.max(...rows.map((r) => r.label.length)) + 2;
  for (const row of rows) {
    lines.push(`  ${row.label.padEnd(width)}${row.desc}`);
  }
  if (meta.positionals) {
    lines.push('');
    lines.push('Positional arguments:');
    lines.push(`  ${meta.positionals.name.padEnd(width)}${meta.positionals.desc ?? ''}`);
  }
  if (meta.examples?.length) {
    lines.push('');
    lines.push('Examples:');
    for (const example of meta.examples) lines.push(`  ${example}`);
  }
  return lines.join('\n');
}

function coerce(name: string, spec: OptionSpec, raw: string | true): string | number | boolean | string[] {
  if (spec.type === 'boolean') {
    if (raw === true) return true;
    if (/^(1|true|yes|on)$/i.test(raw)) return true;
    if (/^(0|false|no|off)$/i.test(raw)) return false;
    throw usageError(`--${name} expects a boolean, got "${raw}"`);
  }
  if (raw === true) throw usageError(`--${name} requires a value`);
  if (spec.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw usageError(`--${name} expects a number, got "${raw}"`);
    return n;
  }
  if (spec.choices && !spec.choices.includes(raw)) {
    throw usageError(`--${name} must be one of: ${spec.choices.join(', ')} (got "${raw}")`);
  }
  return raw;
}

export function parseArgs(argv: string[], spec: CliSpec, meta: CliMeta): ParsedArgs {
  const values: ParsedArgs['values'] = {};
  const positionals: string[] = [];
  let help = false;

  const byAlias = new Map<string, string>();
  const arraySeen = new Set<string>();
  for (const [name, s] of Object.entries(spec)) if (s.alias) byAlias.set(s.alias, name);
  for (const [name, s] of Object.entries(spec)) if (s.default !== undefined) values[name] = s.default;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (token === '--json') {
      values.json = true;
      continue;
    }
    if (token === '--quiet') {
      values.quiet = true;
      continue;
    }
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const s = spec[name];
      if (!s) throw usageError(`unknown option --${name}`, `run with --help to list the supported options`);
      let raw: string | true = eq === -1 ? true : token.slice(eq + 1);
      if (raw === true && s.type !== 'boolean') {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) throw usageError(`--${name} requires a value`);
        raw = next;
        i += 1;
      }
      if (s.type === 'array') {
        if (raw === true) throw usageError(`--${name} requires a value`);
        // The first user-provided value replaces the default list instead of
        // appending to it (otherwise `--variants A` would keep A,B,C).
        const current = arraySeen.has(name) && Array.isArray(values[name]) ? (values[name] as string[]) : [];
        arraySeen.add(name);
        values[name] = [...current, ...raw.split(',').map((v) => v.trim()).filter(Boolean)];
      } else {
        values[name] = coerce(name, s, raw);
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const alias = token.slice(1);
      const name = byAlias.get(alias);
      if (!name) throw usageError(`unknown option -${alias}`, `run with --help to list the supported options`);
      const s = spec[name] as OptionSpec;
      let raw: string | true = true;
      if (s.type !== 'boolean') {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) throw usageError(`-${alias} requires a value`);
        raw = next;
        i += 1;
      }
      values[name] = coerce(name, s, raw);
      continue;
    }
    positionals.push(token);
  }
  return { values, positionals, help };
}

export interface Logger {
  readonly json: boolean;
  readonly quiet: boolean;
  step(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  result(payload: unknown): void;
}

export function createLogger(values: ParsedArgs['values']): Logger {
  const json = values.json === true;
  const quiet = values.quiet === true || json;
  const write = (line: string): void => {
    if (!quiet) process.stderr.write(`${line}\n`);
  };
  return {
    json,
    quiet,
    step: (m) => write(`▸ ${m}`),
    info: (m) => write(`  ${m}`),
    warn: (m) => write(`! ${m}`),
    error: (m) => process.stderr.write(`✖ ${m}\n`),
    result: (payload) => {
      if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    },
  };
}

export function printHelpAndExit(meta: CliMeta, spec: CliSpec): void {
  process.stdout.write(`${formatHelp(meta, spec)}\n`);
  process.exitCode = EXIT.OK;
}

export function requireValue<T extends string | number>(
  values: ParsedArgs['values'],
  name: string,
  type: 'string' | 'number' = 'string',
): T {
  const value = values[name];
  if (value === undefined || value === '') throw usageError(`missing required option --${name}`);
  if (type === 'number' && typeof value !== 'number') throw usageError(`--${name} must be a number`);
  if (type === 'string' && typeof value !== 'string') throw usageError(`--${name} must be a string`);
  return value as T;
}

export function str(values: ParsedArgs['values'], name: string, fallback = ''): string {
  const v = values[name];
  return typeof v === 'string' ? v : fallback;
}

export function num(values: ParsedArgs['values'], name: string, fallback: number): number {
  const v = values[name];
  return typeof v === 'number' ? v : fallback;
}

export function bool(values: ParsedArgs['values'], name: string): boolean {
  return values[name] === true;
}

export function arr(values: ParsedArgs['values'], name: string): string[] {
  const v = values[name];
  return Array.isArray(v) ? v : [];
}

export function runCli(main: () => Promise<number | void>): void {
  const started = Date.now();
  main()
    .then((code) => {
      process.exitCode = code ?? EXIT.OK;
      if (process.env.URS_TIMING === '1') {
        process.stderr.write(`(elapsed ${Date.now() - started}ms)\n`);
      }
    })
    .catch((error: unknown) => {
      if (error instanceof StudioError) {
        process.stderr.write(`Erro: ${error.message}\n`);
        if (error.hint) process.stderr.write(`Solução: ${error.hint}\n`);
        process.exitCode = error.code;
        return;
      }
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      process.stderr.write(`Erro inesperado: ${message}\n`);
      process.exitCode = EXIT.FAIL;
    });
}
