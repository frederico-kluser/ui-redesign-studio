#!/usr/bin/env node
/** Single entry point: `node scripts/cli.ts <command> [args...]` (alias: urs). */

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const COMMANDS: Record<string, { script: string; summary: string }> = {
  doctor: { script: 'check-env.ts', summary: 'preflight runtime, key and model capabilities' },
  discover: { script: 'discover-screens.ts', summary: 'map screens, routes and source files' },
  capture: { script: 'capture-web.ts', summary: 'photograph every web screen with Playwright' },
  mobile: { script: 'capture-mobile.ts', summary: 'capture React Native / Flutter screens' },
  generate: { script: 'generate-variants.ts', summary: 'generate 3 variants per screen' },
  review: { script: 'review-server.ts', summary: 'open the local approval gallery' },
  handoff: { script: 'build-handoff.ts', summary: 'export the approved handoff folder' },
  validate: { script: 'validate-skill.ts', summary: 'validate the skill package itself' },
};

function usage(): string {
  const lines = ['ui-redesign-studio — local visual redesign pipeline', '', 'Usage: node scripts/cli.ts <command> [args...]', '', 'Commands:'];
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length)) + 2;
  for (const [name, command] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(width)}${command.summary}`);
  lines.push('', 'Examples:');
  lines.push('  node scripts/cli.ts doctor');
  lines.push('  node scripts/cli.ts discover --root . --base-url http://localhost:3000');
  lines.push('  node scripts/cli.ts capture --base-url http://localhost:3000');
  lines.push('  node scripts/cli.ts generate --mock');
  lines.push('  node scripts/cli.ts review --detach');
  lines.push('  node scripts/cli.ts handoff');
  return lines.join('\n');
}

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h' || command === 'help') {
  process.stdout.write(`${usage()}\n`);
  process.exit(0);
}
const entry = COMMANDS[command];
if (!entry) {
  process.stderr.write(`unknown command "${command}"\n\n${usage()}\n`);
  process.exit(2);
}
const result = spawnSync(process.execPath, [join(HERE, entry.script), ...rest], { stdio: 'inherit' });
if (result.error) {
  process.stderr.write(`failed to run ${entry.script}: ${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
