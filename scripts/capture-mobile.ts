#!/usr/bin/env node
/**
 * Phase 1b (mobile) — React Native/Expo via Maestro flows, Flutter via an
 * integration_test template, or a manual screenshot import.
 *
 * Mobile capture cannot be driven from a plain headless browser, so this script
 * generates deterministic, review-ready artifacts and imports the resulting
 * screenshots back into the session manifest.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
  bool,
  createLogger,
  parseArgs,
  printHelpAndExit,
  runCli,
  str,
  usageError,
  StudioError,
  EXIT,
  type CliMeta,
  type CliSpec,
} from './lib/cli.ts';
import { loadManifest, saveManifest, type Manifest, type ScreenRecord } from './lib/manifest.ts';
import { ensureDir, ensureSession, readJsonIfExists, updateSession, writeJsonAtomic, writeTextAtomic } from './lib/paths.ts';
import { encodePng, probeImage } from './lib/image.ts';

const META: CliMeta = {
  name: 'capture-mobile',
  summary: 'capture React Native/Expo or Flutter screens (Maestro/Flutter/import)',
  usage: 'node scripts/capture-mobile.ts --session <dir> [--generate|--run|--import <dir>] [options]',
  description:
    'Generates Maestro YAML flows (Expo/React Native) or a Flutter integration_test template, then imports the screenshots into the session as before.png so the same generation and review pipeline works for mobile apps.',
  examples: [
    'node scripts/capture-mobile.ts --session .redesign-session --app-id com.orbit.finance',
    'node scripts/capture-mobile.ts --session .redesign-session --run',
    'node scripts/capture-mobile.ts --session .redesign-session --import ./maestro-artifacts/takeScreenshot',
  ],
};

const SPEC: CliSpec = {
  session: { type: 'string', placeholder: '<dir>', desc: 'session directory' },
  manifest: { type: 'string', placeholder: '<file>', desc: 'explicit manifest path' },
  'app-id': { type: 'string', placeholder: '<bundle.id>', desc: 'mobile application id for launchApp' },
  generate: { type: 'boolean', default: true, desc: 'write Maestro flows / Flutter test template' },
  run: { type: 'boolean', desc: 'run maestro test for every generated flow' },
  import: { type: 'string', placeholder: '<dir>', desc: 'import screenshots from a directory' },
  collect: { type: 'string', placeholder: '<dir>', desc: 'alias of --import (maestro takeScreenshot folder)' },
  platform: { type: 'string', choices: ['auto', 'maestro', 'flutter', 'manual'], desc: 'force the adapter' },
  force: { type: 'boolean', desc: 'overwrite existing before.png files' },
};

function yamlValue(value: string): string {
  return JSON.stringify(value);
}

function appIdFromProject(root: string): string | undefined {
  const appJson = join(root, 'app.json');
  if (existsSync(appJson)) {
    try {
      const parsed = JSON.parse(readFileSyncSafe(appJson)) as { expo?: { android?: { package?: string }; ios?: { bundleIdentifier?: string } } };
      return parsed.expo?.android?.package ?? parsed.expo?.ios?.bundleIdentifier;
    } catch {
      // ignore
    }
  }
  return undefined;
}

function readFileSyncSafe(file: string): string {
  return readFileSync(file, 'utf8');
}

function maestroFlow(screen: ScreenRecord, appId: string): string {
  const lines = [`appId: ${appId}`, '---', '- launchApp:', '    clearState: true', '- waitForAnimationToEnd'];
  for (const step of screen.capture.steps) {
    if (step.action === 'goto') continue;
    if (step.action === 'click' || step.action === 'tapOn') {
      lines.push(`- tapOn: ${yamlValue(step.value ?? step.selector ?? '')}`);
      lines.push('- waitForAnimationToEnd');
    } else if (step.action === 'fill') {
      lines.push(`- tapOn: ${yamlValue(step.selector ?? '')}`, `- inputText: ${yamlValue(step.value ?? '')}`);
    } else if (step.action === 'wait') {
      lines.push(`- extendedWaitUntil:`, `    visible: ${yamlValue(step.selector ?? '')}`, `    timeout: ${step.timeoutMs ?? 5000}`);
    }
  }
  const heading = screen.a11y?.headings[0];
  if (heading) lines.push(`- assertVisible: ${yamlValue(heading)}`);
  lines.push(`- takeScreenshot: ${screen.id}`);
  return `${lines.join('\n')}\n`;
}

function flutterTest(manifest: Manifest): string {
  const packageJson = readJsonIfExists<{ name?: string }>(join(manifest.projectRoot, 'package.json'));
  const appName = packageJson?.name?.replace(/[^a-z0-9_]/gi, '_') ?? 'app';
  const captures = manifest.screens.map((screen) => `    await binding.takeScreenshot('${screen.id}');`).join('\n');
  return `// Gerado por ui-redesign-studio — copie para integration_test/screenshot_test.dart
// Requer: flutter pub add integration_test (dev) e um device/emulador conectado.
// Android: convertFlutterSurfaceToImage() é obrigatório e só existe no Android.
import 'package:integration_test/integration_test.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:${appName}/main.dart' as app;

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  binding.framePolicy = LiveTestWidgetsFlutterBindingFramePolicy.fullyLive;

  testWidgets('captura de telas', (tester) async {
    app.main();
    await tester.pumpAndSettle();
    // Android: descomente para capturar a superfície renderizada.
    // await binding.convertFlutterSurfaceToImage();
${captures}
  });
}
`;
}

runCli(async () => {
  const parsed = parseArgs(process.argv.slice(2), SPEC, META);
  if (parsed.help) {
    printHelpAndExit(META, SPEC);
    return 0;
  }
  const logger = createLogger(parsed.values);
  const sessionArg = str(parsed.values, 'session');
  if (!sessionArg) throw usageError('missing --session');
  const layout = ensureSession(sessionArg);
  const manifest = loadManifest(str(parsed.values, 'manifest') || layout.manifestFile);
  const mobileScreens = manifest.screens.filter((screen) => screen.platform === 'mobile' || screen.platform === 'manual');
  if (!mobileScreens.length) throw usageError('no mobile screens in this manifest', 'run discovery on a React Native/Expo/Flutter project first');

  const platformFlag = str(parsed.values, 'platform', 'auto');
  const adapter =
    platformFlag !== 'auto'
      ? platformFlag
      : manifest.framework.includes('flutter')
        ? 'flutter'
        : manifest.framework.includes('expo') || manifest.framework.includes('react-native')
          ? 'maestro'
          : 'manual';
  const appId = str(parsed.values, 'app-id') || appIdFromProject(manifest.projectRoot) || 'com.example.app';
  const importDir = str(parsed.values, 'import') || str(parsed.values, 'collect');
  const force = bool(parsed.values, 'force');
  const written: string[] = [];
  const imported: string[] = [];

  if (bool(parsed.values, 'generate') && !importDir) {
    if (adapter === 'maestro') {
      const dir = ensureDir(join(layout.session, 'maestro'));
      for (const screen of mobileScreens) {
        const file = join(dir, `${screen.id}.yaml`);
        writeTextAtomic(file, maestroFlow(screen, appId));
        written.push(file);
        logger.info(`maestro flow: ${file}`);
      }
      writeTextAtomic(
        join(dir, 'README.md'),
        `# Maestro flows\n\nApp id: \`${appId}\`\n\n1. Instale o Maestro CLI (https://maestro.mobile.dev).\n2. Rode: \`maestro test ${dir}\`.\n3. Os screenshots ficam em \`<artifacts>/takeScreenshot/\`.\n4. Importe: \`node scripts/capture-mobile.ts --session ${layout.session} --import <pasta>\`.\n\nO fluxo usa \`takeScreenshot: <id>\` (sem extensão) — o arquivo sai como \`<id>.png\`.\n`,
      );
    } else if (adapter === 'flutter') {
      const dir = ensureDir(join(layout.session, 'flutter'));
      const file = join(dir, 'screenshot_test.dart');
      writeTextAtomic(file, flutterTest(manifest));
      writeTextAtomic(
        join(dir, 'README.md'),
        `# Flutter capture\n\n1. Copie \`screenshot_test.dart\` para \`integration_test/\` do projeto.\n2. Adicione \`integration_test\` em dev_dependencies.\n3. Rode: \`flutter test integration_test/screenshot_test.dart -d <device>\`.\n4. Os arquivos chegam via \`onScreenshot\`; salve como \`<id>.png\`.\n5. Importe: \`node scripts/capture-mobile.ts --session ${layout.session} --import <pasta>\`.\n`,
      );
      written.push(file);
      logger.info(`flutter test: ${file}`);
    } else {
      const dir = ensureDir(layout.inputDir);
      const lines = ['# screens-input', '', 'Coloque um PNG/JPG por tela e importe com:', '', `node scripts/capture-mobile.ts --session ${layout.session} --import ${layout.inputDir}`, '', 'Nomes aceitos: `<screenId>.png`, ou qualquer nome contendo o id.', '', 'Telas esperadas:'];
      for (const screen of mobileScreens) lines.push(`- ${screen.id} (${screen.route})`);
      writeTextAtomic(join(dir, 'README.md'), `${lines.join('\n')}\n`);
      logger.info(`manual import folder ready: ${dir} (${mobileScreens.length} screens expected)`);
      written.push(join(dir, 'README.md'));
    }
  }

  if (bool(parsed.values, 'run')) {
    if (adapter !== 'maestro') throw usageError('--run is only supported for the Maestro adapter');
    const { spawnSync } = await import('node:child_process');
    const dir = join(layout.session, 'maestro');
    const result = spawnSync('maestro', ['test', dir, '--format', 'junit', '--output', join(layout.logsDir, 'maestro.xml')], { stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      throw new StudioError('maestro run failed or is not installed', {
        code: EXIT.USAGE,
        hint: 'install the Maestro CLI and a booted emulator, or use --import with screenshots produced elsewhere',
      });
    }
  }

  if (importDir) {
    if (!existsSync(importDir)) throw usageError(`import directory not found: ${importDir}`);
    const files = readdirSync(importDir).filter((file) => /\.(png|jpe?g|webp)$/i.test(file));
    for (const screen of mobileScreens) {
      const exact = files.find((file) => basename(file, extname(file)) === screen.id);
      const fuzzy = files.find((file) => file.includes(screen.id));
      const match = exact ?? fuzzy;
      if (!match) {
        logger.warn(`no screenshot for ${screen.id} in ${importDir}`);
        continue;
      }
      const target = join(layout.screensDir, screen.id, 'before.png');
      if (existsSync(target) && !force) {
        logger.info(`${screen.id}: already imported, skipped`);
        continue;
      }
      ensureDir(join(layout.screensDir, screen.id));
      const source = join(importDir, match);
      const png = await encodePng(readFileSync(source));
      writeFileSync(target, png);
      const info = await probeImage(png);
      screen.beforeFile = `screens/${screen.id}/before.png`;
      screen.capturedWith = adapter === 'flutter' ? 'flutter-integration-test' : 'manual-import';
      screen.capturedAt = new Date().toISOString();
      screen.imageSize = { width: info.width, height: info.height };
      imported.push(screen.id);
      logger.info(`imported ${screen.id} ← ${match} (${info.width}×${info.height})`);
    }
    saveManifest(layout.manifestFile, manifest);
    writeJsonAtomic(join(layout.session, 'mobile-import.json'), { imported, at: new Date().toISOString(), source: importDir });
  }

  updateSession(layout.session, { status: imported.length ? 'captured' : 'discovered' });
  logger.result({ ok: true, adapter, appId, generated: written, imported, screens: mobileScreens.map((screen) => screen.id) });
  return 0;
});
