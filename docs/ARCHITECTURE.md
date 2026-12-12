# Architecture

`ui-redesign-studio` is a local pipeline, not a prompt. This document explains the
pieces, the data contracts and the trade-offs behind them.

## Layers

```text
┌─────────────────────────────── agent (SKILL.md) ───────────────────────────────┐
│  interprets intent · writes brief.json · picks the style anchor · enriches      │
│  INSTRUCTIONS.md with the visual diff · asks before spending money              │
└───────────────┬─────────────────────────────────────────────────────────────────┘
                │ shell commands + files
┌───────────────▼──────────────── deterministic scripts (Node 24, TS, no build) ──┐
│ check-env · discover-screens · capture-web/mobile · generate-variants ·          │
│ review-server · build-handoff · validate-skill                                   │
└───────────────┬─────────────────────────────────────────────────────────────────┘
                │
┌───────────────▼──────────────────── state (.redesign-session/) ─────────────────┐
│ manifest.json  brief.json  prompts/  screens/  variants/  decisions.json        │
└───────────────┬─────────────────────────────────────────────────────────────────┘
                │
        human review gallery (assets/gallery.html via review-server)
```

The split exists because three different actors must not be confused: the model
is good at *taste* (brief, anchor choice, diff narrative), scripts are good at
*determinism* (files, HTTP, pixels, atomic writes), and the human owns *approval*.

## Module map

| Module | Responsibility |
| :-- | :-- |
| `lib/cli.ts` | argument parsing, exit codes (0 ok, 1 fail, 2 usage, 3 needs human, 4 budget), help, logger, JSON output |
| `lib/paths.ts` | session layout, atomic JSON writes, JSONL log, path-traversal-safe resolution |
| `lib/glob.ts` | dependency-free file walking and glob matching |
| `lib/discover.ts` | framework detection, route extraction, import graph, token extraction |
| `lib/manifest.ts` | manifest schema/normalization (the single source of truth) |
| `lib/image.ts` | sharp pipeline: sniffing, padding/cropping, WebP normalization, palette sampling, placeholders |
| `lib/prompt.ts` | brief validation, five-block prompt compiler, three variant axes |
| `lib/openrouter.ts` | Images API client, error classification, retry/backoff, cost model, budget tracker |
| `lib/pool.ts` | bounded concurrency, backoff, Retry-After parsing |
| `lib/capture.ts` | pure capture helpers (a11y parsing, slicing, redaction, freeze CSS) |
| `lib/security.ts` | token compare, request guard, CSP, body limits, MIME map |
| `lib/decisions.ts` | decisions schema/validation/atomic persistence |
| `lib/variants.ts` | checkpoint reading (images + meta) |
| `lib/handoff.ts` | deterministic handoff compiler |

## Data flow and resumability

Each stage writes durable artifacts before moving on:

1. discovery → `manifest.json` (+ `brief.example.json`)
2. capture → `screens/<id>/before.png`, `a11y.json`, `recipe.json`, manifest update
3. generation → `variants/<id>/<A|B|C>.<ext>` + `<A|B|C>.meta.json`, `prompts/<id>.json`, `logs/progress.jsonl`
4. review → `decisions.json` (atomic), `regenerate-requests.json`
5. handoff → `redesign-handoff/`

Every command skips existing work unless `--force`. A failed batch leaves the
checkpoint intact: re-running resumes only the missing images. `decisions.json`
uses tmp-file + rename so a crash never truncates it.

## Why the Images API

`POST /api/v1/images` returns image data only (no conversational prose) and
accepts `input_references` for edits. The chat-completions image path requires
`modalities`/`image_config` and can answer with text. The Images API is also the
surface where `resolution`, `aspect_ratio` and `output_format` are documented.
Batch mode is excluded because it does not support input references for edits.

## Prompt compiler

The five blocks mirror Google's edit guidance: transformation + reference roles,
specification, content inventory, structural axis, keep clause + output contract.
The variants share palette/typography/copy; only structure changes, so the choice
between A/B/C maps to a code-effort axis (tokens → localized JSX → restructure).

The style-anchor wave sends the approved variant as Image 2 with an explicit
non-role ("never copy its layout or text"). One hop only: chained anchors
accumulate drift.

## Security model

| Vector | Control |
| :-- | :-- |
| DNS rebinding | `Host` must be exactly `127.0.0.1:<port>` / `localhost:<port>` |
| CSRF via form/no-cors | JSON content type required (415), `Origin` validated, `Sec-Fetch-Site` cross-site rejected, 256-bit `X-Session-Token` |
| XSS via repo metadata | data is fetched as JSON, never interpolated into HTML; static export escapes `< > & U+2028/29`; CSP with script nonce |
| Path traversal | `safeResolve` + extension allowlist, only inside the session/handoff roots |
| Token leakage | token in URL fragment (not sent in Referer, `no-referrer` policy), never logged |
| Zombie processes | detached PID file, idle shutdown, explicit finish |

The gallery's asset URLs carry the token as a query parameter because `<img>`
cannot send headers; the CSP blocks external loads and the referrer policy is
`no-referrer`.

## Determinism choices

- capture: fixed viewport presets (1440×810, 396×704), `animations: disabled`,
  caret hidden, fonts awaited, skeleton selectors hidden, `deviceScaleFactor: 1`.
- images: references normalized to WebP q90 ≤ 2048 px, padded (not squashed) to
  a supported aspect preset, padding fractions recorded so the generated image is
  cropped back.
- prompts: assembled from `brief.json` + the a11y snapshot, never free-form at
  call time; the compiled prompt is written to disk with every variant.
- handoff: ordered file lists, stable paths, no timestamps inside instructions
  except provenance.

## Trade-offs

| Decision | Reason |
| :-- | :-- |
| Zero-dependency discovery (regex/light parser) instead of ts-morph | install-free, works on JS/Vue/Svelte/Dart, deterministic; accepts heuristic attribution |
| Local `node:http` server instead of MCP Apps | works in every agent/host, offline, no iframe/HTTPS constraints |
| Three separate API calls instead of `n > 1` | the provider rejects `n > 1`; independent prompts also give real variety |
| 2K default | text legibility at ~$0.056/image; 4K doubles cost without helping code specs |
| Deterministic handoff, agent enriches prose | no extra API cost, paths can never be hallucinated, the agent adds only observations |
| Palette drift reported, not corrected | the model is approximate; the *token* must win in code, so measurement beats illusion |

## Extension points

- `--fallback-model` for a new image model slug.
- `brief.overrides[screenId][variant]` for per-screen art direction.
- `capture.steps` for navigation sequences (clicks, waits, auth).
- `lib/handoff.ts` templates for a different handoff format.
- `evals/trigger-cases.json` for description tuning.
