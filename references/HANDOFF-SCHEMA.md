# Handoff schema — the "guide" this skill exports

`build-handoff.ts` (and the gallery's **Exportar guide** button) produce a folder
that a developer or a fresh coding agent can execute without asking where a file
lives. This document is the contract; the compiler is deterministic and offline.

## Folder layout

```text
redesign-handoff/
├── INDEX.md
├── DESIGN_DELTA.md
├── manifest.approved.json
├── .handoff.json
└── screens/
    └── 01-home/
        ├── before.png
        ├── reference.png          (reference.<ext> keeps the produced format)
        ├── INSTRUCTIONS.md
        ├── code-changes.json
        ├── navigation.spec.ts     (navigation.flow.yaml on mobile)
        └── README.md
```

Only screens with `decision === "approved"` are exported. Cancelled screens are
listed in `INDEX.md` and `manifest.approved.json.cancelled` but get no folder.
`pending` screens are not exported at all.

## INDEX.md

Required sections:

1. **Resumo** — intent, screens discovered/approved/cancelled, model, resolution,
   cost of the approved variants, stack.
2. **Como usar esta pasta** — 5 ordered steps + copy-paste prompt for a clean
   coding agent.
3. **Telas aprovadas** — table: `#`, name, route, variant, folder.
4. **Telas canceladas** — ids only.
5. **Mapa de impacto** — every file used by more than one screen.
6. **Ordem recomendada** — tokens → shared components → screens.

## DESIGN_DELTA.md

Frontmatter (provenance, kept simple so any Markdown linter accepts it):

```yaml
---
name: <project>-redesign
version: 1
theme: dark | light | mixed
language: pt-BR
intent: "<the user's intent>"
---
```

Body:

- **Princípios** — intent + theme + typography + geometry + density.
- **Regras de marca** — the `constraints` array, verbatim.
- **Tokens (antes → depois)** — table of semantic role, discovered value, new value.
- **Tokens semânticos canônicos** — role → HEX → usage.
- **Implementação sugerida** — a Tailwind v4 `@theme` block and a plain CSS
  `:root` block, both generated from the brief.
- **Fidelidade de cor medida** — sampled drift per approved screen. Use the
  requested HEX in code, not the pixels.

Token role mapping used by the compiler:

| CSS / theme variable | Brief field |
| :-- | :-- |
| `--color-canvas` | `palette.background` |
| `--color-surface` | `palette.surface` |
| `--color-surface-elevated` | `palette.surfaceElevated` |
| `--color-text` | `palette.text` |
| `--color-text-muted` | `palette.textMuted` |
| `--color-accent` | `palette.accent` |
| `--color-accent-contrast` | `palette.accentContrast` |
| `--color-border` | `palette.border` |
| `--color-positive` | `palette.success` |
| `--color-warning` | `palette.warning` |
| `--color-negative` | `palette.danger` |
| `--radius-control` | `surfaces.radius` |
| `--font-sans` | `typography.body` |
| `--font-mono` | `typography.mono` |

## INSTRUCTIONS.md — five mandatory sections

1. **Como chegar na tela** — capture URL, `entryFile`, auth profile (or "dev
   environment without auth"), reference viewport, extra navigation steps, and
   the exact strings that must survive (from the a11y snapshot).
2. **Diff visual por região** — a fixed table (navigation/shell, screen header,
   main grid/cards, lists/tables, forms/CTAs, states/modals) plus the approved
   axis direction and the reviewer's note. The agent enriching the handoff adds
   concrete observations here; tokens and file anchors must not change.
3. **Arquivos e símbolos exatos** — one bullet per file: path, symbol,
   `changeType`, `blastRadius`, and a one-line instruction. Shared files list the
   other screens that depend on them.
4. **Plano passo a passo** — tokens → shared components → screen components →
   styles → verification.
5. **Critérios de aceite** — checklist: tokens only, strings preserved,
   navigation intact, build passes, `navigation.spec.ts` passes, side-by-side
   comparison approved.

## code-changes.json

```json
{
  "schemaVersion": 1,
  "screenId": "home",
  "route": "/",
  "variant": "B",
  "variantName": "Balanced redesign",
  "axis": "Target intent — reorganize within the page",
  "estimatedEffort": "medium",
  "reviewedNote": "keeping the blue on the primary button",
  "referenceImage": "reference.png",
  "beforeImage": "before.png",
  "generation": {
    "model": "google/gemini-nano-banana-3",
    "resolution": "2K",
    "generatedAt": "2026-12-12T…",
    "costUsd": 0.0571,
    "paletteDrift": [
      { "expected": "#5B8CFF", "observed": "#5E8DFF", "distance": 7, "withinTolerance": true }
    ]
  },
  "changes": [
    {
      "filePath": "pages/index.html",
      "componentSymbol": "index",
      "changeType": "structure",
      "blastRadius": "local",
      "usedBy": ["home"],
      "instructions": "Aplique as classes/tokens novos mantendo a estrutura de dados, props e rótulos…"
    }
  ]
}
```

Rules:

- `changeType` ∈ `token | style | layout | structure`.
- `blastRadius` is `shared` when the file appears in more than one screen's
  entry/layout/component/style list; `usedBy` must then list those screens.
- `filePath` is **always** a path recorded in `manifest.json` (relative to the
  project root). The compiler never synthesises a path.
- Missing approved variant image ⇒ the screen is skipped with a warning; the
  folder is never half-written.

## manifest.approved.json

```json
{
  "schemaVersion": 1,
  "generatedAt": "…",
  "projectRoot": "C:/…",
  "intent": "…",
  "designSystem": { "intent": "…", "theme": "dark", "palette": {…}, "…": "…" },
  "screens": [
    {
      "id": "home",
      "name": "Visão geral",
      "route": "/",
      "platform": "web",
      "entryFile": "pages/index.html",
      "layoutFiles": [],
      "componentFiles": [],
      "styleFiles": ["styles/app.css"],
      "capture": { "url": "http://localhost:3000/", "steps": [], "viewport": { "width": 1440, "height": 810 } },
      "a11y": { "headings": ["…"], "navItems": ["…"], "ctas": ["…"], "labels": ["…"] },
      "variant": "B",
      "note": "…",
      "reference": "screens/01-home/reference.png",
      "handoffDir": "screens/01-home"
    }
  ],
  "cancelled": ["settings"]
}
```

This file is the automation surface: CI can diff it, a PR bot can open one PR per
screen, a ticket generator can map notes to tasks.

## navigation.spec.ts

Generated from the capture recipe and the a11y snapshot:

```ts
import { test, expect } from '@playwright/test';
const URL = process.env.BASE_URL ? `${process.env.BASE_URL}/` : 'http://localhost:3000/';

test('Visão geral — navegação e conteúdo preservados', async ({ page }) => {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: "Visão geral" }).first()).toBeVisible();
  await page.screenshot({ path: 'test-results/home.png', fullPage: false });
});
```

Mobile screens get `navigation.flow.yaml` (Maestro) instead:

```yaml
appId: ${APP_ID}
---
- launchApp:
    clearState: true
- waitForAnimationToEnd
- assertVisible: "Visão geral"
- takeScreenshot: home
```

## Acceptance checklist (handoff-level)

- [ ] `INDEX.md` lists every approved screen with its route and folder.
- [ ] Every `filePath` in every `code-changes.json` exists in the repository.
- [ ] `DESIGN_DELTA.md` contains both a `@theme` and a `:root` block.
- [ ] `reference.png` and `before.png` exist for every approved screen.
- [ ] `manifest.approved.json` parses and its `cancelled` list matches decisions.
- [ ] No secret, no session token, no `storageState.json` inside the folder.
- [ ] A clean agent session can implement one screen using only its folder.

## How a clean agent should consume it

```text
1. Read redesign-handoff/DESIGN_DELTA.md and apply the tokens.
2. Read screens/<n>-<slug>/INSTRUCTIONS.md sections 1–5.
3. Use code-changes.json as the authoritative file list; do not search elsewhere.
4. Start with shared files (blastRadius = shared) to avoid double work.
5. Run navigation.spec.ts and the project build; compare against reference.png.
6. Report anything the handoff does not answer instead of guessing.
```

If the agent has to guess a path, an auth step or a token, the handoff is
incomplete: fix `manifest.json` / `capture.steps` and rebuild.
