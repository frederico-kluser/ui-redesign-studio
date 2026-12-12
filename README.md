# ui-redesign-studio

[![CI](https://github.com/frederico-kluser/ui-redesign-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/frederico-kluser/ui-redesign-studio/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node 24+](https://img.shields.io/badge/node-%3E%3D24-339933.svg)](https://nodejs.org)
[![Agent Skill](https://img.shields.io/badge/agent--skill-SKILL.md-6f42c1.svg)](SKILL.md)

**Turn a running app into an approved visual redesign — every screen photographed,
three AI variants per screen, a human review gate, and a handoff folder that names
the exact files to edit.**

![Review gallery](docs/assets/gallery-grid.png)

`ui-redesign-studio` is an [Agent Skill](https://agentskills.io) plus a
zero-dependency Node toolchain. A coding agent (Claude Code, Cursor, Codex,
Gemini CLI, Copilot or DeepSeek Harness) drives it; a human approves the visual
direction; the output is a folder a developer or another agent can execute.

It is *not* a prompt. It is a pipeline with a manifest, a cost gate, a local
review server with a hardened API, and a deterministic handoff compiler.

## What you get

| Stage | Artifact | Why it matters |
| :-- | :-- | :-- |
| Discover | `manifest.json` | every screen → route, entry file, components, styles, design tokens, capture recipe |
| Capture | `screens/<id>/before.png` + `a11y.json` | deterministic screenshot with PII masked, plus the exact UI strings |
| Generate | `variants/<id>/A,B,C.png` + meta | three structurally distinct variants, cost/latency/palette drift recorded |
| Review | `decisions.json` | approved / cancelled / note per screen, written atomically by the gallery |
| Handoff | `redesign-handoff/` | `INDEX.md`, `DESIGN_DELTA.md`, per-screen `INSTRUCTIONS.md`, `code-changes.json`, `navigation.spec.ts` |

## Quickstart

```bash
git clone https://github.com/frederico-kluser/ui-redesign-studio.git
cd ui-redesign-studio
npm install
npx playwright install chromium

export OPENROUTER_API_KEY=sk-or-v1-...      # never commit it

# 0. preflight (free)
node scripts/check-env.ts

# 1. map and photograph every screen of your app
node scripts/discover-screens.ts --root ../my-app --base-url http://localhost:3000
node scripts/capture-web.ts --base-url http://localhost:3000

# 2. write the design brief, then generate (paid, gated)
$EDITOR .redesign-session/brief.json
node scripts/generate-variants.ts --estimate-only
node scripts/generate-variants.ts --yes --res 2K --max-budget-usd 5

# 3. human review in the local gallery
node scripts/review-server.ts --detach
# open the printed http://127.0.0.1:<port>/#t=<token> URL

# 4. export the guide
node scripts/build-handoff.ts
```

Try the whole thing for **$0** on the bundled demo app:

```bash
node examples/e2e.ts          # discover → capture → mock variants → review data → handoff
node examples/demo-app/server.ts --port 4319
node scripts/review-server.ts --session examples/demo-app/.redesign-session --detach
```

## How it works

```text
            ┌─────────────── .redesign-session/ ───────────────┐
 app repo → │ manifest.json   brief.json   prompts/*.json      │
            │ screens/*/before.png   variants/*/A|B|C.png      │
            │ decisions.json   regenerate-requests.json        │
            └───────────────────────┬──────────────────────────┘
                                    │
  discover ── capture ── generate ── review ── handoff
  (AST/HTML) (Playwright) (OpenRouter) (localhost) (compiler)
                                    │
                              redesign-handoff/
```

1. **Discover** — framework conventions (Next.js app/pages, Remix, React Router,
   Vue/Nuxt, SvelteKit, Astro, Angular, Expo/React Native, Flutter, static HTML)
   plus a tolerant import graph produce the screen→files map *before* any capture.
2. **Capture** — Playwright waits for real readiness (fonts, skeletons gone),
   freezes animation, masks PII selectors and redacts emails/CPF/cards, stores a
   compact accessibility snapshot, and slices very long pages.
3. **Brief + generate** — your agent turns the loose intent into `brief.json`
   (exact hex, fonts, radii, constraints); the compiler builds the five-block
   prompt per variant and calls `POST /api/v1/images` three times (the API rejects
   `n > 1`). Everything is checkpointed and resumable.
4. **Review** — a local gallery (one page per screen, four comparison modes,
   approve/cancel, notes, regenerate, palette drift, costs) writes
   `decisions.json` atomically. Detached lifecycle: the agent's shell never waits.
5. **Handoff** — `DESIGN_DELTA.md` consolidates the design system; each approved
   screen gets `INSTRUCTIONS.md` (how to reach it, regional diff, exact files,
   step-by-step plan, acceptance criteria), `code-changes.json` with blast radius
   and a reproducible navigation test.

## See it

![Grid comparison](docs/assets/gallery-grid.png)

*Grid mode: the original capture, three generated variants, per-variant cost,
palette drift against the brief, and the decision panel with the code note.*

![Curtain comparison](docs/assets/gallery-curtain.png)

*Curtain mode for pixel-level before/after; onion-skin and a 1:1 loupe are also
available, plus keyboard shortcuts (`G C O L`, `1 2 3`, `A`, `X`, `E`).*

## Cost (Nano Banana 3, December 2026)

| Tier | USD / image | 3 variants × 6 screens |
| :-- | --: | --: |
| 1K | ~0.039 | ~$0.70 |
| **2K (default)** | **~0.056** | **~$1.00** |
| 4K | ~0.119 | ~$2.14 |

The generator prints a `totalMin–totalMax` range, writes `estimate.json`, refuses
to spend without `--yes`, and enforces `--max-budget-usd`. `--mock` is free and
exercises the exact same gallery/handoff path.

## Safety

- **PII**: `.pii`, `[data-pii]`, `[data-sensitive]` and password inputs are masked
  before the screenshot buffer exists; emails, CPF, CNPJ, cards and phones are
  text-redacted. `--require-mask` fails closed.
- **Secrets**: `OPENROUTER_API_KEY` comes from the environment only. Never commit
  `storageState.json` (live cookies) or `.redesign-session/`.
- **Local server**: bound to `127.0.0.1` on an ephemeral port; rejects non-loopback
  `Host` (DNS rebinding), foreign `Origin`/cross-site fetches (CSRF), non-JSON
  POSTs (415), missing 256-bit session token; blocks path traversal; CSP with a
  script nonce; atomic writes; idle shutdown.
- **Prompt injection**: reviewer notes and repo strings become developer
  instructions — treated as data only, anchored to real files, never executed.

## Requirements

- **Node.js ≥ 24** (native TypeScript type stripping, no build step)
- `sharp` (installed by `npm install`) and, for web capture, Playwright +
  `npx playwright install chromium`
- `OPENROUTER_API_KEY` with access to `google/gemini-nano-banana-3`
- Optional: Maestro CLI (React Native/Expo), Flutter SDK (Flutter capture)

`playwright` is pinned exactly (`1.66.0`): browser revisions move inside a caret
range and a mismatch breaks capture.

## Install as an Agent Skill

The repository root **is** the skill folder. Keep the folder name
`ui-redesign-studio`:

```bash
# canonical (Cursor, Codex CLI, Gemini CLI, Copilot, DeepSeek Harness)
ln -s ~/ui-redesign-studio ~/.agents/skills/ui-redesign-studio
# Claude Code
ln -s ~/ui-redesign-studio ~/.claude/skills/ui-redesign-studio
```

The frontmatter is spec-pure plus `disable-model-invocation: true` and
`argument-hint`. Codex gets `agents/openai.yaml` with
`allow_implicit_invocation: false`. Validate with `npm run validate:skill`; for a
strict `skills-ref validate`, generate the spec-pure projection with
`node scripts/validate-skill.ts --projection`.

## Commands

| Command | What it does |
| :-- | :-- |
| `node scripts/check-env.ts` | runtime, key, model capabilities (free GETs) |
| `node scripts/discover-screens.ts --root . --base-url URL` | map screens/routes/files/tokens |
| `node scripts/capture-web.ts --base-url URL` | deterministic screenshots + a11y, PII masked |
| `node scripts/capture-mobile.ts --app-id …` | Maestro/Flutter flows, manual import |
| `node scripts/generate-variants.ts --mock\|--yes` | 3 variants/screen, resumable, budgeted |
| `node scripts/review-server.ts --detach` | gallery + decisions + export button |
| `node scripts/review-server.ts --static review.html` | offline review file |
| `node scripts/build-handoff.ts` | export `redesign-handoff/` |
| `node scripts/validate-skill.ts` | package/contract validation |

Every command supports `--json` for machine-readable output and `--help`.

## Handoff folder

```text
redesign-handoff/
├── INDEX.md                 summary, order, impact map, agent prompt
├── DESIGN_DELTA.md          tokens before → after, @theme + CSS vars
├── manifest.approved.json   machine-readable index
└── screens/01-home/
    ├── before.png
    ├── reference.png
    ├── INSTRUCTIONS.md      5 sections, file-anchored
    ├── code-changes.json    filePath · symbol · changeType · blastRadius
    └── navigation.spec.ts   Playwright navigation/regression test
```

See [references/HANDOFF-SCHEMA.md](references/HANDOFF-SCHEMA.md) for the exact
contract.

## Repository layout

```text
SKILL.md                  agent-facing protocol (the skill)
scripts/                  the pipeline (TypeScript, no build)
  lib/                    discovery, image, prompt, OpenRouter, handoff, security
references/               API contract, prompting recipe, handoff schema
assets/gallery.html       the review interface (vanilla, offline)
examples/demo-app         static 6-screen fintech demo
examples/demo-react       React Router demo for AST discovery
tests/                    51 tests (unit + integration)
evals/trigger-cases.json  trigger evaluation set
docs/ARCHITECTURE.md      data flow, module map, security model, trade-offs
docs/design-brief.md      the original roadmap (with corrected claims noted)
```

## Development

```bash
npm test              # unit + integration (no API key, no browser needed for the API tests)
npm run typecheck
npm run validate:skill
node examples/e2e.ts  # full pipeline incl. Playwright capture
```

The suite covers: CLI parsing, discovery on React Router and static HTML, image
padding/aspect math, prompt block order and anchors, cost model and 402/403/429
retries, decision validation, handoff anchoring/blast radius, and the server's
security controls (Host, Origin, Content-Type, token, traversal, export).

## Known limits

- Handoff prose is Portuguese (pt-BR) by default; the skill metadata and code are
  English. i18n of the templates is on the roadmap.
- Dynamic routes need `--params`; authenticated flows need a Playwright
  `storageState` (the skill never logs in for you).
- Mobile capture generates flows/templates and imports results; it does not
  drive a device itself.
- Image models reproduce hex colors approximately — the generator measures and
  reports drift instead of pretending otherwise.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Issues and
PRs are welcome; Conventional Commits are required.

## License

[Apache-2.0](LICENSE).

---

## Português (pt-BR)

**O que faz:** fotografa todas as telas do seu app, gera 3 variações visuais por
tela com Nano Banana 3 via OpenRouter, abre uma galeria local para você aprovar
uma variante por tela e exporta uma pasta `redesign-handoff/` com imagem de
referência, rota de navegação, arquivos exatos a alterar e critérios de aceite.

```bash
npm install && npx playwright install chromium
export OPENROUTER_API_KEY=sk-or-v1-...
node scripts/discover-screens.ts --root ../meu-app --base-url http://localhost:3000
node scripts/capture-web.ts --base-url http://localhost:3000
node scripts/generate-variants.ts --mock          # ensaio gratuito
node scripts/generate-variants.ts --yes --max-budget-usd 5
node scripts/review-server.ts --detach            # abra a URL impressa
node scripts/build-handoff.ts                     # o "guide" final
```

Custo aproximado: **US$ 0,056 por imagem em 2K** (~US$ 1,00 para 18 imagens de 6
telas). Nada é gerado sem `--yes`; `--mock` é sempre grátis. Leia
[SKILL.md](SKILL.md) para o protocolo completo em 5 fases.
