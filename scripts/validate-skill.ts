#!/usr/bin/env node
/**
 * Validate the skill package itself.
 *
 * Checks the open Agent Skills contract, the host extensions, the files the
 * SKILL.md promises, the gallery template contract and the trigger eval set.
 * With `--projection` it also writes a spec-pure copy of SKILL.md that the
 * official `skills-ref validate` accepts (it rejects host extension fields).
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, parseArgs, printHelpAndExit, runCli, bool, type CliMeta, type CliSpec } from './lib/cli.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SKILL_NAME = 'ui-redesign-studio';

const META: CliMeta = {
  name: 'validate-skill',
  summary: 'validate the skill package (frontmatter, files, evals, gallery)',
  usage: 'node scripts/validate-skill.ts [--projection] [--json]',
  description:
    'Checks SKILL.md frontmatter against the open standard and host limits, verifies every script/reference the skill promises, the gallery placeholders, the trigger eval set and that no secret leaked into the package.',
  examples: ['node scripts/validate-skill.ts', 'node scripts/validate-skill.ts --projection'],
};

const SPEC: CliSpec = {
  projection: { type: 'boolean', desc: 'write .ci/skills/<name>/SKILL.md without host extension fields' },
  strict: { type: 'boolean', desc: 'treat warnings as errors' },
};

interface Finding {
  level: 'error' | 'warn' | 'info';
  code: string;
  message: string;
}

const REQUIRED_SCRIPTS = [
  'check-env.ts',
  'discover-screens.ts',
  'capture-web.ts',
  'capture-mobile.ts',
  'generate-variants.ts',
  'review-server.ts',
  'build-handoff.ts',
  'validate-skill.ts',
  'cli.ts',
];

const REQUIRED_REFERENCES = ['OPENROUTER-API.md', 'PROMPTING-NB3.md', 'HANDOFF-SCHEMA.md'];
const EXTENSION_KEYS = new Set(['disable-model-invocation', 'argument-hint']);
const SPEC_KEYS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface Frontmatter {
  data: Record<string, string | Record<string, string>>;
  body: string;
  endLine: number;
}

export function parseFrontmatter(text: string): Frontmatter {
  const lines = text.split(/\r?\n/);
  if ((lines[0] ?? '').trim() !== '---') throw new Error('SKILL.md must start with a YAML frontmatter block (---)');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? '').trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) throw new Error('unterminated frontmatter');
  const data: Record<string, string | Record<string, string>> = {};
  let currentKey: string | undefined;
  for (let i = 1; i < end; i++) {
    const line = lines[i] ?? '';
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s+/.test(line) && currentKey) {
      const nested = /^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
      if (nested) {
        const existing = data[currentKey];
        const map = typeof existing === 'object' ? existing : {};
        map[nested[1] as string] = unquote(nested[2] ?? '');
        data[currentKey] = map;
      }
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    currentKey = match[1] as string;
    data[currentKey] = unquote(match[2] ?? '');
  }
  return { data, body: lines.slice(end + 1).join('\n'), endLine: end + 1 };
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return;
  }
  const logger = createLogger(parsed.values);
  const findings: Finding[] = [];
  const add = (level: Finding['level'], code: string, message: string): void => {
    findings.push({ level, code, message });
  };

  const skillFile = join(ROOT, 'SKILL.md');
  if (!existsSync(skillFile)) {
    add('error', 'skill-missing', 'SKILL.md not found at the repository root');
    report(findings, logger, parsed.values, ROOT);
    return;
  }
  const skillText = readFileSync(skillFile, 'utf8');
  let frontmatter: Frontmatter;
  try {
    frontmatter = parseFrontmatter(skillText);
  } catch (error) {
    add('error', 'frontmatter', (error as Error).message);
    report(findings, logger, parsed.values, ROOT);
    return;
  }
  const data = frontmatter.data;
  const body = frontmatter.body;
  const lineCount = skillText.split(/\r?\n/).length;

  const name = typeof data.name === 'string' ? data.name : '';
  const description = typeof data.description === 'string' ? data.description : '';
  if (!name) add('error', 'name-missing', 'frontmatter.name is required');
  else {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) add('error', 'name-charset', `name must be ASCII kebab-case, got "${name}"`);
    if (name.length > 64) add('error', 'name-length', `name is ${name.length} chars (max 64)`);
    if (name !== SKILL_NAME) add('error', 'name-canonical', `name must be "${SKILL_NAME}" for the published folder, got "${name}"`);
    const pkgName = existsSync(join(ROOT, 'package.json'))
      ? (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name?: string }).name
      : undefined;
    if (pkgName && pkgName !== name) add('error', 'name-package', `package.json name "${pkgName}" differs from skill name "${name}"`);
    if (basename(ROOT) !== name) {
      add('warn', 'name-folder', `repository folder is "${basename(ROOT)}"; install it as "${name}" so hosts that require folder==name work`);
    }
  }
  if (!description) add('error', 'description-missing', 'frontmatter.description is required');
  else {
    if (description.length > 1024) add('error', 'description-length', `description is ${description.length} chars (spec max 1024)`);
    else if (description.length > 500) add('warn', 'description-clamp', `description is ${description.length} chars; DSH clamps the catalog to 500`);
    if (description.includes(': ')) add('error', 'description-yaml', 'description contains ": " which breaks plain YAML scalars in strict parsers');
    if (description.includes(' #')) add('error', 'description-yaml', 'description contains " #" which starts a YAML comment');
  }
  if (data.license !== 'Apache-2.0') add('warn', 'license', 'license should be Apache-2.0 to match the LICENSE file');
  const compatibility = typeof data.compatibility === 'string' ? data.compatibility : '';
  if (!compatibility) add('warn', 'compatibility-missing', 'compatibility helps hosts decide whether the skill can run');
  else if (compatibility.length > 500) add('error', 'compatibility-length', `compatibility is ${compatibility.length} chars (max 500)`);

  const metadata = data.metadata;
  if (metadata && typeof metadata === 'object') {
    for (const [key, value] of Object.entries(metadata)) {
      if (typeof value !== 'string') add('error', 'metadata-type', `metadata.${key} must be a string`);
    }
    if (!('version' in metadata)) add('warn', 'metadata-version', 'metadata.version is recommended');
  }
  for (const key of Object.keys(data)) {
    if (!SPEC_KEYS.has(key) && !EXTENSION_KEYS.has(key)) add('warn', 'unknown-key', `unknown frontmatter key "${key}" (hosts may reject it)`);
  }
  if (lineCount > 600) add('error', 'skill-length', `SKILL.md has ${lineCount} lines (keep it under 500)`);
  else if (lineCount > 500) add('warn', 'skill-length', `SKILL.md has ${lineCount} lines; progressive disclosure recommends < 500`);

  for (const script of REQUIRED_SCRIPTS) {
    if (!existsSync(join(ROOT, 'scripts', script))) add('error', 'script-missing', `scripts/${script} is referenced by the workflow but missing`);
  }
  for (const reference of REQUIRED_REFERENCES) {
    const file = join(ROOT, 'references', reference);
    if (!existsSync(file)) add('error', 'reference-missing', `references/${reference} is missing`);
    else if (!body.includes(`references/${reference}`)) add('warn', 'reference-unlinked', `references/${reference} exists but SKILL.md does not link it`);
  }
  const gallery = join(ROOT, 'assets', 'gallery.html');
  if (!existsSync(gallery)) add('error', 'gallery-missing', 'assets/gallery.html is missing');
  else {
    const html = readFileSync(gallery, 'utf8');
    for (const placeholder of ['__URS_NONCE__', '__URS_MODE__', '__URS_DATA__']) {
      if (!html.includes(placeholder)) add('error', 'gallery-contract', `assets/gallery.html misses the ${placeholder} placeholder`);
    }
    const external = [...html.matchAll(/https?:\/\/[^"')\s]+/g)]
      .map((match) => match[0])
      .filter((url) => !/127\.0\.0\.1|localhost|www\.w3\.org/.test(url));
    if (external.length) add('warn', 'gallery-cdn', `gallery references external URLs (must stay offline): ${[...new Set(external)].slice(0, 3).join(', ')}`);
  }

  for (const match of body.matchAll(/`((?:scripts|references|assets|agents)\/[^`\s]+)`/g)) {
    const relative = match[1] as string;
    if (relative.includes('<') || relative.includes('*')) continue;
    if (!existsSync(join(ROOT, relative))) add('warn', 'promised-file', `SKILL.md mentions ${relative} but it does not exist`);
  }

  const evalsFile = join(ROOT, 'evals', 'trigger-cases.json');
  if (!existsSync(evalsFile)) add('warn', 'evals-missing', 'evals/trigger-cases.json is missing');
  else {
    try {
      const evals = JSON.parse(readFileSync(evalsFile, 'utf8')) as {
        positive?: { id?: string }[];
        negative?: { id?: string; why?: string }[];
      };
      const positive = evals.positive ?? [];
      const negative = evals.negative ?? [];
      if (positive.length < 10) add('warn', 'evals-positive', `only ${positive.length} positive trigger cases (target 10)`);
      if (negative.length < 10) add('warn', 'evals-negative', `only ${negative.length} near-miss cases (target 10)`);
      if (negative.some((entry) => !entry.why)) add('warn', 'evals-why', 'every near-miss case should explain why it must not trigger');
      const ids = [...positive, ...negative].map((entry) => entry.id);
      if (new Set(ids).size !== ids.length) add('error', 'evals-ids', 'duplicate id in trigger cases');
    } catch (error) {
      add('error', 'evals-json', `trigger-cases.json is invalid JSON: ${(error as Error).message}`);
    }
  }

  const scanDirs = ['scripts', 'references', 'assets', 'evals', 'agents', 'tests', 'examples'];
  const offenders: string[] = [];
  const scanFile = (file: string): void => {
    if (/\.(png|jpe?g|webp|ico|zip)$/i.test(file)) return;
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return;
    }
    if (/sk-or-v1-[A-Za-z0-9]{16,}/.test(text) || /tvly-[a-z0-9-]{16,}/i.test(text) || /AKIA[0-9A-Z]{16}/.test(text)) {
      offenders.push(file.replace(ROOT, ''));
    }
  };
  scanFile(skillFile);
  if (existsSync(join(ROOT, 'README.md'))) scanFile(join(ROOT, 'README.md'));
  for (const dir of scanDirs) {
    const absolute = join(ROOT, dir);
    if (!existsSync(absolute)) continue;
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isFile()) scanFile(join(absolute, entry.name));
      else if (entry.isDirectory()) {
        for (const nested of readdirSync(join(absolute, entry.name), { withFileTypes: true })) {
          if (nested.isFile()) scanFile(join(absolute, entry.name, nested.name));
        }
      }
    }
  }
  if (offenders.length) add('error', 'secret-leak', `possible API key in: ${offenders.join(', ')}`);

  if (bool(parsed.values, 'projection')) {
    const projectionDir = join(ROOT, '.ci', 'skills', SKILL_NAME);
    mkdirSync(projectionDir, { recursive: true });
    const closingIndex = skillText.indexOf('\n---', 4);
    const frontmatterText = skillText.slice(0, closingIndex === -1 ? 0 : closingIndex + 5);
    const lines = frontmatterText.split(/\r?\n/).filter((line) => !/^(disable-model-invocation|argument-hint):/.test(line));
    const projection = `${lines.join('\n')}\n${body}`;
    writeFileSync(join(projectionDir, 'SKILL.md'), projection, 'utf8');
    add('info', 'projection', `spec-pure projection written to ${join('.ci', 'skills', SKILL_NAME, 'SKILL.md')}`);
  }

  report(findings, logger, parsed.values, ROOT);
}

function report(
  findings: Finding[],
  logger: ReturnType<typeof createLogger>,
  values: Record<string, unknown>,
  root: string,
): void {
  const errors = findings.filter((finding) => finding.level === 'error');
  const warnings = findings.filter((finding) => finding.level === 'warn');
  const infos = findings.filter((finding) => finding.level === 'info');
  for (const finding of infos) logger.info(finding.message);
  for (const finding of warnings) logger.warn(finding.message);
  for (const finding of errors) logger.error(finding.message);
  logger.result({ ok: errors.length === 0, root, errors: errors.length, warnings: warnings.length, findings });
  process.exitCode = errors.length || (values.strict === true && warnings.length) ? 1 : 0;
}

runCli(async () => {
  main();
  return 0;
});
