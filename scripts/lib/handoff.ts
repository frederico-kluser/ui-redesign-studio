/**
 * The handoff compiler: turns approved variants into a folder a developer or a
 * fresh coding agent can execute without guessing file paths.
 *
 * Two levels, as designed: a global DESIGN_DELTA.md (tokens) and, per approved
 * screen, INSTRUCTIONS.md + code-changes.json + navigation spec anchored to the
 * files recorded in manifest.json — never invented paths.
 */

import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { slugify } from './paths.ts';
import { ensureDir, pad2, writeJsonAtomic, writeTextAtomic } from './paths.ts';
import type { Manifest, ScreenRecord } from './manifest.ts';
import { approvedScreens, type DecisionsFile } from './decisions.ts';
import { VARIANT_LABELS, type DesignBrief, type VariantId } from './prompt.ts';
import { listVariantRecords, type VariantMeta } from './variants.ts';
import { encodePng } from './image.ts';

export interface HandoffOptions {
  sessionDir: string;
  outDir: string;
  manifest: Manifest;
  decisions: DecisionsFile;
  brief: DesignBrief;
  /** session metadata for provenance */
  model?: string;
  resolution?: string;
  intent?: string;
}

export interface HandoffScreenResult {
  screenId: string;
  dir: string;
  variant: VariantId;
  files: string[];
  referenceFile: string;
}

export interface HandoffResult {
  ok: boolean;
  outDir: string;
  indexPath: string;
  designDeltaPath: string;
  approved: number;
  skipped: number;
  screens: HandoffScreenResult[];
  totalCost: number;
  warnings: string[];
}

interface FileUsage {
  file: string;
  screens: string[];
}

function buildFileUsage(manifest: Manifest): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  for (const screen of manifest.screens) {
    const files = [
      ...(screen.entryFile ? [screen.entryFile] : []),
      ...(screen.routerFile ? [screen.routerFile] : []),
      ...screen.layoutFiles,
      ...screen.componentFiles,
      ...screen.styleFiles,
    ];
    for (const file of files) {
      const list = usage.get(file) ?? [];
      if (!list.includes(screen.id)) list.push(screen.id);
      usage.set(file, list);
    }
  }
  return usage;
}

function changeTypeFor(file: string): 'token' | 'style' | 'layout' | 'structure' {
  if (/\.(css|scss|sass|less)$/i.test(file)) return 'style';
  if (/(tailwind\.config|theme|tokens)/i.test(file)) return 'token';
  if (/layout|shell|frame/i.test(file)) return 'layout';
  return 'structure';
}

function symbolFor(file: string): string {
  const base = basename(file).replace(/\.[A-Za-z0-9]+$/, '');
  return base;
}

function cssVarBlock(brief: DesignBrief): string {
  const p = brief.palette;
  const lines = [
    `  --color-canvas: ${p.background};`,
    `  --color-surface: ${p.surface};`,
    p.surfaceElevated ? `  --color-surface-elevated: ${p.surfaceElevated};` : '',
    `  --color-text: ${p.text};`,
    p.textMuted ? `  --color-text-muted: ${p.textMuted};` : '',
    `  --color-accent: ${p.accent};`,
    p.accentContrast ? `  --color-accent-contrast: ${p.accentContrast};` : '',
    p.border ? `  --color-border: ${p.border};` : '',
    p.success ? `  --color-positive: ${p.success};` : '',
    p.warning ? `  --color-warning: ${p.warning};` : '',
    p.danger ? `  --color-negative: ${p.danger};` : '',
    `  --radius-control: ${brief.surfaces.radius};`,
    `  --font-sans: ${brief.typography.body};`,
    brief.typography.mono ? `  --font-mono: ${brief.typography.mono};` : '',
  ].filter(Boolean);
  return `:root {\n${lines.join('\n')}\n}`;
}

function themeBlock(brief: DesignBrief): string {
  const p = brief.palette;
  const lines = [
    `  --color-canvas: ${p.background};`,
    `  --color-surface: ${p.surface};`,
    p.surfaceElevated ? `  --color-surface-elevated: ${p.surfaceElevated};` : '',
    `  --color-text: ${p.text};`,
    p.textMuted ? `  --color-text-muted: ${p.textMuted};` : '',
    `  --color-accent: ${p.accent};`,
    p.accentContrast ? `  --color-accent-contrast: ${p.accentContrast};` : '',
    p.border ? `  --color-border: ${p.border};` : '',
    `  --radius-control: ${brief.surfaces.radius};`,
    `  --font-sans: ${brief.typography.body};`,
  ].filter(Boolean);
  return `@theme {\n${lines.join('\n')}\n}`;
}

function tokenRows(brief: DesignBrief, manifest: Manifest): string[] {
  const before = manifest.designSystem.tokens;
  const find = (regex: RegExp): string => {
    for (const [name, value] of Object.entries(before.colors)) if (regex.test(name)) return value;
    return '—';
  };
  const p = brief.palette;
  const rows: [string, string, string][] = [
    ['background / canvas', find(/^(bg|background|canvas|base)/i), p.background],
    ['surface / card', find(/^(card|surface|panel)/i), p.surface],
    ['surface elevated', find(/elevated/i), p.surfaceElevated ?? p.surface],
    ['text / foreground', find(/^(fg|text|foreground|ink)/i), p.text],
    ['text muted', find(/muted|secondary/i), p.textMuted ?? '—'],
    ['accent / primary', find(/^(primary|accent|brand|action|cta)/i), p.accent],
    ['accent contrast', find(/contrast|on-?primary/i), p.accentContrast ?? '—'],
    ['border / divider', find(/^(border|stroke|divider)/i), p.border ?? '—'],
    ['positive', find(/positive|success/i), p.success ?? '—'],
    ['negative', find(/negative|danger|error/i), p.danger ?? '—'],
  ];
  return [
    '| Token | Before (discovered) | After (approved brief) |',
    '| :-- | :-- | :-- |',
    ...rows.map(([name, oldValue, newValue]) => `| ${name} | ${oldValue} | ${newValue} |`),
  ];
}

function renderDesignDelta(options: HandoffOptions, approved: { screen: ScreenRecord; variant: VariantId }[]): string {
  const { brief, manifest } = options;
  const p = brief.palette;
  const samples = approved
    .map(({ screen, variant }) => {
      const record = listVariantRecords(options.sessionDir, screen.id).find((entry) => entry.variant === variant);
      const drift = record?.meta?.palette?.drift;
      if (!drift?.length) return undefined;
      return `- ${screen.name}: ${drift.map((entry) => `${entry.expected} → ${entry.observed} (Δ${entry.distance})`).join(', ')}`;
    })
    .filter((line): line is string => Boolean(line));
  return `---
name: ${slugify(manifest.projectRoot.split(/[\\/]/).pop() ?? 'app')}-redesign
version: 1
theme: ${brief.theme}
language: ${brief.language}
intent: ${JSON.stringify(brief.intent)}
---

# DESIGN_DELTA — novo sistema visual

> Gerado por ui-redesign-studio a partir das variantes aprovadas. Aplique **este** arquivo
> primeiro: ele é a fonte dos tokens semânticos que as instruções por tela referenciam.

## 1. Princípios

${brief.intent}

- Tema ${brief.theme}; superfícies em camadas (canvas → surface → elevated) sem sombras pesadas.
- Tipografia: ${brief.typography.body}${brief.typography.display && brief.typography.display !== brief.typography.body ? ` (display: ${brief.typography.display})` : ''}${brief.typography.mono ? `, monoespaçada para números: ${brief.typography.mono}` : ', numerais tabulares para valores'}.
- Geometria: raio ${brief.surfaces.radius}; elevação: ${brief.surfaces.elevation}.
- Densidade: ${brief.surfaces.density}.${brief.surfaces.borders ? ` Bordas: ${brief.surfaces.borders}.` : ''}

${brief.constraints?.length ? `## 2. Regras de marca (invariantes)\n\n${brief.constraints.map((rule) => `- ${rule}`).join('\n')}\n` : ''}
## 3. Tokens (antes → depois)

${tokenRows(brief, manifest).join('\n')}

## 4. Tokens semânticos canônicos

| Papel | Hex | Uso |
| :-- | :-- | :-- |
| \`--color-canvas\` | ${p.background} | fundo da aplicação |
| \`--color-surface\` | ${p.surface} | cards, tabelas, painéis |
| \`--color-surface-elevated\` | ${p.surfaceElevated ?? p.surface} | modais, popovers, item ativo |
| \`--color-text\` | ${p.text} | texto primário |
| \`--color-text-muted\` | ${p.textMuted ?? '—'} | metadados, labels |
| \`--color-accent\` | ${p.accent} | CTA primário, links, foco |
| \`--color-accent-contrast\` | ${p.accentContrast ?? '—'} | texto sobre o acento |
| \`--color-border\` | ${p.border ?? '—'} | divisores e contornos |
| \`--color-positive\` | ${p.success ?? '—'} | valores positivos |
| \`--color-negative\` | ${p.danger ?? '—'} | valores negativos/erro |

## 5. Implementação sugerida

### Tailwind v4

\`\`\`css
${themeBlock(brief)}
\`\`\`

### CSS puro

\`\`\`css
${cssVarBlock(brief)}
\`\`\`

### Regra de adoção

1. Nenhum HEX literal novo em componentes: use os tokens acima.
2. Raio, sombra e espaçamento vêm dos tokens, não de valores ad-hoc.
3. Componentes compartilhados (botão, card, tabela, shell) mudam **antes** das telas.

## 6. Fidelidade de cor medida

O modelo de imagem honra HEX de forma aproximada. Amostragem das referências aprovadas:

${samples.length ? samples.join('\n') : '- Sem desvio mensurável (ou QA de paleta desativado).'}

Use **os HEX deste documento** no código, não os pixels da imagem.
`;
}

function navSteps(screen: ScreenRecord): string {
  const steps = screen.capture.steps.filter((step) => step.action !== 'goto');
  if (!steps.length) {
    return `- Abra \`${screen.capture.url ?? screen.route}\` diretamente (sem passos extras).`;
  }
  return steps
    .map((step) => `- \`${step.action}\`${step.selector ? ` em \`${step.selector}\`` : ''}${step.value ? ` com \`${step.value}\`` : ''}`)
    .join('\n');
}

function renderInstructions(
  screen: ScreenRecord,
  variant: VariantId,
  decisionNote: string | undefined,
  fileUsage: Map<string, string[]>,
  manifest: Manifest,
  brief: DesignBrief,
  options: HandoffOptions,
): { instructions: string; codeChanges: CodeChange[] } {
  const files = [
    ...(screen.entryFile ? [screen.entryFile] : []),
    ...(screen.routerFile ? [screen.routerFile] : []),
    ...screen.layoutFiles,
    ...screen.componentFiles,
    ...screen.styleFiles,
  ];
  const uniqueFiles = [...new Set(files)];
  const codeChanges: CodeChange[] = uniqueFiles.map((file) => {
    const users = fileUsage.get(file) ?? [];
    return {
      filePath: file,
      componentSymbol: symbolFor(file),
      changeType: changeTypeFor(file),
      blastRadius: users.length > 1 ? 'shared' : 'local',
      usedBy: users,
      instructions: instructionsForFile(file, brief),
    };
  });
  const axis = VARIANT_LABELS[variant];
  const quote = (items: string[]): string => items.map((item) => `\`${item}\``).join(', ') || '—';
  const a11y = screen.a11y;
  const headerTitle = screen.title ?? screen.name;
  const instructions = `# ${headerTitle} — instruções de implementação

> Tela \`${screen.id}\` · rota \`${screen.route}\` · variante aprovada **${variant} (${axis.name})**.
> Antes de começar, leia \`../../DESIGN_DELTA.md\` e aplique os tokens globais.

## 1. Como chegar na tela

- URL de captura: \`${screen.capture.url ?? screen.capture.fallbackUrl ?? screen.route}\`
- Arquivo de entrada: \`${screen.entryFile ?? '—'}\`
- Perfil/autenticação: ${screen.capture.authProfile ? `\`${screen.capture.authProfile}\`` : 'ambiente de desenvolvimento sem autenticação'}
- Viewport de referência: ${screen.capture.viewport ? `${screen.capture.viewport.width}×${screen.capture.viewport.height}` : 'livre'}
${navSteps(screen)}

Strings que devem permanecer idênticas (extraídas da árvore de acessibilidade):

- Navegação: ${quote(a11y?.navItems ?? [])}
- Títulos: ${quote(a11y?.headings ?? [])}
- Ações: ${quote(a11y?.ctas ?? [])}
- Labels: ${quote((a11y?.labels ?? []).slice(0, 10))}

## 2. Diff visual por região

Compare \`before.png\` (antes) com \`reference.png\` (aprovado) região por região. A direção
aprovada é **${axis.axis}** — ${variant === 'A' ? 'mova o mínimo possível: apenas cor, tipografia, raio, borda e elevação.' : variant === 'B' ? 'reorganize densidade, cabeçalho, tabelas e hierarquia do CTA principal, preservando a arquitetura da página.' : 'nova composição espacial permitida, preservando propósito, ações críticas e copy principal.'}

| Região | O que muda | O que NÃO muda |
| :-- | :-- | :-- |
| Navegação / shell | cores de fundo e estado ativo, tipografia, ícones | itens, rotas, ordem e rótulos |
| Cabeçalho da tela | escala tipográfica, espaçamento, alinhamento | título, subtítulo, ações e dados |
| Grid principal / cards | superfície, borda, raio, sombra, densidade | número de KPIs e valores |
| Listas / tabelas | zebra, divisores, padding, tipografia numérica | colunas, linhas e valores |
| Formulários / CTAs | altura, raio, cor do CTA primário, foco | campos, validações e textos |
| Estados / modais | overlay, elevação, contraste | comportamento funcional |

Notas do revisor: ${decisionNote ? `“${decisionNote}”` : '_nenhuma_'}

## 3. Arquivos e símbolos exatos a alterar

${codeChanges
  .map(
    (change) =>
      `- \`${change.filePath}\` — símbolo \`${change.componentSymbol}\` · tipo **${change.changeType}** · raio de impacto **${change.blastRadius}**${
        change.blastRadius === 'shared' ? ` (usado por ${change.usedBy.length} telas: ${change.usedBy.join(', ')})` : ''
      }\n  - ${change.instructions}`,
  )
  .join('\n')}

${screen.layoutFiles.length ? `\nLayouts que envolvem a tela: ${screen.layoutFiles.map((file) => `\`${file}\``).join(', ')}.\n` : ''}
${screen.styleFiles.length ? `\nFolhas de estilo associadas: ${screen.styleFiles.map((file) => `\`${file}\``).join(', ')}.\n` : ''}

## 4. Plano passo a passo

1. **Tokens globais** — aplique \`DESIGN_DELTA.md\` (CSS vars ou \`@theme\`). Rode o build.
2. **Componentes compartilhados** — ${codeChanges.filter((change) => change.blastRadius === 'shared').length ? codeChanges.filter((change) => change.blastRadius === 'shared').map((change) => `\`${change.filePath}\``).join(', ') : 'nenhum componente compartilhado nesta tela'}. Confira as outras telas que os usam.
3. **Componentes da tela** — ${codeChanges.filter((change) => change.blastRadius === 'local' && change.changeType === 'structure').map((change) => `\`${change.filePath}\``).join(', ') || 'nenhum'}.
4. **Estilos da tela** — ${codeChanges.filter((change) => change.changeType === 'style').map((change) => `\`${change.filePath}\``).join(', ') || 'nenhum'}.
5. **Verificação** — rode \`navigation.spec.ts\`, compare visualmente com \`reference.png\` e confirme os textos da seção 1.

## 5. Critérios de aceite

- [ ] A tela usa somente tokens de \`DESIGN_DELTA.md\` (nenhum HEX novo).
- [ ] Todos os textos, números, moeda e datas da seção 1 permanecem idênticos.
- [ ] A navegação e as rotas continuam funcionando; nenhum item removido.
- [ ] O build/typecheck do projeto passa.
- [ ] \`navigation.spec.ts\` passa e a tela abre pela URL documentada.
- [ ] Comparação lado a lado com \`reference.png\` aprovada pelo revisor.

---

_Gerado por ui-redesign-studio · modelo ${options.model ?? 'n/a'} · resolução ${options.resolution ?? 'n/a'} · intenção: ${brief.intent}_
`;
  return { instructions, codeChanges };
}

interface CodeChange {
  filePath: string;
  componentSymbol: string;
  changeType: 'token' | 'style' | 'layout' | 'structure';
  blastRadius: 'local' | 'shared';
  usedBy: string[];
  instructions: string;
}

function instructionsForFile(file: string, brief: DesignBrief): string {
  if (/\.(css|scss|sass|less)$/i.test(file)) {
    return `Troque valores literais pelos tokens do DESIGN_DELTA (fundo ${brief.palette.background}, superfície ${brief.palette.surface}, acento ${brief.palette.accent}) e ajuste raio para ${brief.surfaces.radius}.`;
  }
  if (/(tailwind\.config|theme|tokens)/i.test(file)) {
    return 'Atualize o tema (cores, raio, fonte) para os tokens aprovados; mantenha os nomes existentes para não quebrar classes.';
  }
  if (/layout|shell|frame/i.test(file)) {
    return 'Atualize superfícies, separadores e estados ativos do shell; não altere itens nem rotas de navegação.';
  }
  return 'Aplique as classes/tokens novos mantendo a estrutura de dados, props e rótulos; ajuste apenas apresentação e hierarquia.';
}

function renderNavigationSpec(screen: ScreenRecord, manifest: Manifest): string {
  const a11y = screen.a11y;
  const url = screen.capture.url ?? `${manifest.baseUrl ?? 'http://localhost:3000'}${screen.route}`;
  const headings = (a11y?.headings ?? []).slice(0, 3);
  return `import { test, expect } from '@playwright/test';

// Gerado por ui-redesign-studio a partir da captura de "${screen.name}".
// Requer o app rodando na URL abaixo (ajuste via BASE_URL).
const URL = process.env.BASE_URL ? \`\${process.env.BASE_URL}${screen.route}\` : '${url}';

test('${screen.name} — navegação e conteúdo preservados', async ({ page }) => {
  await page.goto(URL, { waitUntil: 'networkidle' });
${headings.map((heading) => `  await expect(page.getByRole('heading', { name: ${JSON.stringify(heading)} }).first()).toBeVisible();`).join('\n')}
  // A captura exige que o app esteja autenticado quando authProfile estiver definido.
  await page.screenshot({ path: 'test-results/${screen.id}.png', fullPage: false });
});
`;
}

function renderNavigationFlow(screen: ScreenRecord): string {
  return `appId: \${APP_ID}
---
- launchApp:
    clearState: true
- waitForAnimationToEnd
- assertVisible: "${(screen.a11y?.headings[0] ?? screen.name).replace(/"/g, '\\"')}"
- takeScreenshot: ${screen.id}
`;
}

function renderIndex(options: HandoffOptions, results: HandoffScreenResult[], skipped: string[], fileUsage: Map<string, string[]>, totalCost: number): string {
  const { manifest, brief, decisions } = options;
  const shared = [...fileUsage.entries()]
    .filter(([, screens]) => screens.length > 1)
    .map(([file, screens]) => `| \`${file}\` | ${screens.join(', ')} |`);
  return `# Redesign handoff — ${manifest.projectRoot.split(/[\\/]/).pop()}

${brief.intent}

## Resumo

- Telas descobertas: **${manifest.screens.length}** · aprovadas: **${results.length}** · canceladas: **${skipped.length}**
- Modelo de imagem: \`${options.model ?? 'n/a'}\` · resolução: ${options.resolution ?? 'n/a'}
- Custo de geração das telas aprovadas: **$${totalCost.toFixed(3)}**
- Stack detectada: ${manifest.framework.join(', ') || 'desconhecida'} (${manifest.language})
- Status da revisão: ${decisions.status}

## Como usar esta pasta

1. Leia \`DESIGN_DELTA.md\` e aplique os tokens globais.
2. Para cada pasta em \`screens/\`, siga \`INSTRUCTIONS.md\` na ordem (tokens → compartilhados → tela).
3. \`code-changes.json\` lista arquivo, símbolo, tipo de mudança e raio de impacto.
4. \`navigation.spec.ts\` reproduz a navegação para QA/regressão.
5. \`manifest.approved.json\` alimenta automações e PRs.

Para um agente de código em sessão limpa:

\`\`\`text
Implemente o redesign descrito em redesign-handoff/. Comece por DESIGN_DELTA.md,
depois screens/<n>-<slug>/INSTRUCTIONS.md e code-changes.json. Não invente caminhos:
use apenas os arquivos listados. Rode navigation.spec.ts e o build ao final.
\`\`\`

## Telas aprovadas

| # | Tela | Rota | Variante | Pasta |
| :-- | :-- | :-- | :-- | :-- |
${results.map((result, index) => `| ${pad2(index + 1)} | ${manifest.screens.find((screen) => screen.id === result.screenId)?.name ?? result.screenId} | \`${manifest.screens.find((screen) => screen.id === result.screenId)?.route ?? ''}\` | ${result.variant} | \`screens/${basename(result.dir)}/\` |`).join('\n')}

${skipped.length ? `## Telas canceladas (fora do escopo)\n\n${skipped.map((id) => `- \`${id}\``).join('\n')}\n` : ''}
${shared.length ? `## Mapa de impacto (arquivos compartilhados)\n\n| Arquivo | Telas afetadas |\n| :-- | :-- |\n${shared.join('\n')}\n` : ''}
## Ordem recomendada de implementação

1. Tokens globais (\`DESIGN_DELTA.md\`).
2. Componentes compartilhados listados no mapa de impacto.
3. Telas na ordem abaixo (maior impacto arquitetural por último).

${results
  .slice()
  .sort((a, b) => a.variant.localeCompare(b.variant))
  .map((result, index) => `${index + 1}. \`screens/${basename(result.dir)}/\` — ${result.screenId} (variante ${result.variant})`)
  .join('\n')}

---

_Gerado em ${new Date().toISOString()} por ui-redesign-studio._
`;
}

export async function buildHandoff(options: HandoffOptions): Promise<HandoffResult> {
  const { manifest, decisions } = options;
  const outDir = options.outDir;
  ensureDir(outDir);
  const approved = approvedScreens(manifest, decisions);
  const fileUsage = buildFileUsage(manifest);
  const warnings: string[] = [];
  const results: HandoffScreenResult[] = [];
  const skipped: string[] = [];
  let totalCost = 0;

  const approvedPairs = approved.map((entry) => ({ screen: entry.screen, variant: entry.decision.variant as VariantId }));
  writeTextAtomic(join(outDir, 'DESIGN_DELTA.md'), renderDesignDelta(options, approvedPairs));

  for (const [index, { screen, decision }] of approved.entries()) {
    const variant = decision.variant as VariantId;
    const records = listVariantRecords(options.sessionDir, screen.id);
    const record = records.find((entry) => entry.variant === variant);
    if (!record) {
      warnings.push(`${screen.id}: approved variant ${variant} has no image on disk — skipped`);
      continue;
    }
    const dirName = `${pad2(index + 1)}-${slugify(screen.id)}`;
    const screenDir = ensureDir(join(outDir, 'screens', dirName));
    const meta = record.meta;
    totalCost += meta?.usage?.cost ?? 0;

    const beforeSource = join(options.sessionDir, screen.beforeFile ?? `screens/${screen.id}/before.png`);
    if (existsSync(beforeSource)) copyFileSync(beforeSource, join(screenDir, 'before.png'));
    else warnings.push(`${screen.id}: before.png missing`);

    // Preserve the produced bytes, and always expose a real PNG for humans.
    const extension = record.file.split('.').pop() ?? 'png';
    const referenceName = `reference.${extension}`;
    copyFileSync(record.file, join(screenDir, referenceName));
    if (extension !== 'png') {
      const png = await encodePng(readFileSync(record.file));
      writeFileSync(join(screenDir, 'reference.png'), png);
    }

    const { instructions, codeChanges } = renderInstructions(
      screen,
      variant,
      decision.note,
      fileUsage,
      manifest,
      options.brief,
      options,
    );
    writeTextAtomic(join(screenDir, 'INSTRUCTIONS.md'), instructions);
    writeJsonAtomic(join(screenDir, 'code-changes.json'), {
      schemaVersion: 1,
      screenId: screen.id,
      route: screen.route,
      variant,
      variantName: VARIANT_LABELS[variant].name,
      axis: VARIANT_LABELS[variant].axis,
      estimatedEffort: VARIANT_LABELS[variant].effort,
      reviewedNote: decision.note ?? null,
      referenceImage: referenceName,
      beforeImage: 'before.png',
      generation: meta
        ? {
            model: meta.model,
            resolution: meta.resolution,
            generatedAt: meta.generatedAt,
            costUsd: meta.usage?.cost ?? null,
            paletteDrift: meta.palette?.drift ?? [],
          }
        : null,
      changes: codeChanges,
    });
    if (screen.platform === 'web' || screen.platform === 'desktop') {
      writeTextAtomic(join(screenDir, 'navigation.spec.ts'), renderNavigationSpec(screen, manifest));
    } else {
      writeTextAtomic(join(screenDir, `navigation.flow.yaml`), renderNavigationFlow(screen));
    }
    writeTextAtomic(
      join(screenDir, 'README.md'),
      `# ${screen.name}\n\n- Rota: \`${screen.route}\`\n- Variante: **${variant}** (${VARIANT_LABELS[variant].name})\n- Referência: \`${referenceName}\`\n- Antes: \`before.png\`\n\nAbra \`INSTRUCTIONS.md\` para o plano completo.\n`,
    );
    results.push({ screenId: screen.id, dir: screenDir, variant, files: codeChanges.map((change) => change.filePath), referenceFile: join(screenDir, 'reference.png') });
  }

  for (const screen of manifest.screens) {
    if (decisions.screens[screen.id]?.decision === 'cancelled') skipped.push(screen.id);
  }

  const approvedManifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    projectRoot: manifest.projectRoot,
    intent: options.brief.intent,
    designSystem: options.brief,
    screens: results.map((result) => {
      const screen = manifest.screens.find((entry) => entry.id === result.screenId) as ScreenRecord;
      const decision = decisions.screens[result.screenId];
      return {
        id: screen.id,
        name: screen.name,
        route: screen.route,
        platform: screen.platform,
        entryFile: screen.entryFile,
        routerFile: screen.routerFile ?? null,
        layoutFiles: screen.layoutFiles,
        componentFiles: screen.componentFiles,
        styleFiles: screen.styleFiles,
        capture: screen.capture,
        a11y: screen.a11y ?? null,
        variant: result.variant,
        note: decision?.note ?? null,
        reference: `screens/${basename(result.dir)}/${basename(result.referenceFile)}`,
        handoffDir: `screens/${basename(result.dir)}`,
      };
    }),
    cancelled: skipped,
  };
  writeJsonAtomic(join(outDir, 'manifest.approved.json'), approvedManifest);

  const indexPath = join(outDir, 'INDEX.md');
  writeTextAtomic(indexPath, renderIndex(options, results, skipped, fileUsage, totalCost));
  writeJsonAtomic(join(outDir, '.handoff.json'), {
    generatedAt: new Date().toISOString(),
    sessionDir: options.sessionDir,
    approved: results.length,
    cancelled: skipped.length,
    warnings,
  });

  return {
    ok: results.length > 0,
    outDir,
    indexPath,
    designDeltaPath: join(outDir, 'DESIGN_DELTA.md'),
    approved: results.length,
    skipped: skipped.length,
    screens: results,
    totalCost: Math.round(totalCost * 10_000) / 10_000,
    warnings,
  };
}

export function readHandoffIndex(outDir: string): string | undefined {
  const file = join(outDir, 'INDEX.md');
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}
