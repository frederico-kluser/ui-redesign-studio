# Prompting Nano Banana 3 for UI redesigns

The generator compiles every prompt from `brief.json` + the screen's
accessibility snapshot. This document explains the recipe so you can review,
debug or override it — not so you hand-write prompts from scratch.

## Why 2K

1K softens micro-typography (table headers, 11–12 px labels). 2K keeps text
legible and costs ~$0.056/image; 4K adds ~117% cost for no benefit at the code
specification stage. Use 2K unless the user asks otherwise.

## The compiled prompt: canonical order

The model responds best to an imperative transformation first, explicit
reference roles, an exhaustive content inventory, then the style specification
and finally the keep clause. The generator emits five blocks in this order:

1. **Edit directive & reference roles** — "Redesign the app interface shown in
   Image 1 …". States that Image 1 is the sole authority for content/structure
   and Image 2 (when present) is a visual-system-only reference.
2. **Intent translation** — the user's loose intent turned into exact HEX values
   by semantic role, named fonts, radii, elevation, density, plus brand
   constraints repeated verbatim.
3. **Content anchor** — the literal UI strings extracted from the a11y snapshot,
   quoted, with "exactly these strings and no others", language lock and a
   no-invented-copy rule.
4. **Variant axis** — one of A/B/C, calibrated by structural boldness.
5. **Preservation & output contract** — keep clause, positive framing first,
   surgical negatives last ("no browser chrome, no device bezel, no watermark"),
   and "return a single flat image; do not write prose".

The API is **stateless**: every call must repeat the brand rules and the keep
clause. There is no memory between variants or screens.

## Template (what the compiler produces)

```text
Redesign the app interface shown in Image 1 — the current {platform} screen
"{screenName}" at route {route}. Image 1 is the source and the sole authority for
content, structure, data and function; this prompt is the authority for the new
visual style. [Image 2 is a visual system reference only: take from it ONLY the
palette, the typography voice, the corner radii and the elevation treatment —
never its content, layout, imagery or text.] Produce a flat, production-ready
interface image that fills the entire canvas.

Apply this design system precisely, using the exact hexadecimal colors and named
fonts: Theme: {theme}. Background {bg}; cards/surfaces {surface}; elevated
surfaces {surfaceElevated}; primary text {text}; muted text {textMuted}; accent /
primary action {accent}; text on accent {accentContrast}; borders and dividers
{border}. UI typography: {font}; tabular numerals for financial figures; …
Geometry and surfaces: corner radius {radius}; elevation: {elevation}; borders
{borderRule}; density: {density}; …
User intent to materialize: "{intent}"
Brand rules that must hold: {constraints}

Reproduce the user-visible content of Image 1 exactly as written, with the same
position and role, and with exactly these strings and no others: Navigation
items: "…". Headings: "…". Primary actions: "…". Key labels: "…". Keep the
interface language at {language}. Do not translate, reword, abbreviate, truncate,
reorder data values or change currency formats, dates and numbers. Do not invent
new copy, metrics, menu items, charts, avatars, badges or placeholder text.

{VARIANT AXIS — see below}

Keep from Image 1: {invariants}. Keep every element aligned to a consistent grid,
with one clear visual hierarchy and coherent optical spacing. Output only the
finished flat application screen filling the entire canvas: no browser chrome, no
address bar, no tabs, no device bezel, no phone mockup, no watermark, no caption,
no annotation, no surrounding background and no drop shadow outside the canvas.
Return a single flat image of the interface. Do not write prose, explanations or
any text outside the interface. The result must look like a real screenshot of a
shipped product, not a concept board.
```

## The three variant axes

All three share palette, typography and copy — **structure is the only free
variable**. Never chain A → B → C; branch each one directly from the source
screenshot.

| Variant | Exact directive (abridged) | Invariants | Code effort |
| :-- | :-- | :-- | :-- |
| **A** — conservative evolution | "Apply only a token-level restyle… Move nothing, merge nothing, add nothing, remove nothing. Change only background/surface colors, typography, radii, separators, borders, elevation and internal padding rhythm." | Exact grid, block order, button positions, nav, all strings | Low (tokens/CSS) |
| **B** — balanced redesign | "Keep the same information architecture, regions and reading order, but re-proportion the layout: column widths, spacing rhythm, card padding, type scale and CTA hierarchy." | All functionality, fields, columns, routes, domain labels | Medium (tokens + localized JSX) |
| **C** — bold exploration | "Propose a new spatial composition… compact side rail, bento KPI grouping, restructured content hierarchy. Every string still appears verbatim and exactly once." | Business purpose, critical actions, primary copy | High (containers/components) |

## Content fidelity techniques that work

1. **Quote the exact strings** from the accessibility snapshot. Unquoted text is
   paraphrased or translated; quoted text is usually reproduced verbatim.
2. **State the language lock** (`Keep the interface language at pt-BR`). Without
   it, English design vocabulary in the prompt leaks into the UI.
3. **List the inventory** ("exactly these strings and no others") rather than
   saying "keep the text" — the latter invites invented rows and metrics.
4. **Forbid invented numbers explicitly.** Financial screens attract fabricated
   KPIs; say "do not invent numbers, rows or charts".
5. **Repeat the constraints** in every call. Stateless API, no memory.

## Colour and typography reality check

- Hex values are honoured **approximately**. Measured drift on request:
  `#0F172A → #0F182A`, `#F97316 → #FA7417`. The generator samples the output
  palette and reports drift per screen (tolerance ≈ 40 weighted-RGB units). Use
  the requested tokens in code, never the sampled pixels.
- Fonts fall back to the nearest available face. Name web-safe families
  (Inter, Roboto, Source Sans, IBM Plex, JetBrains Mono…) and avoid proprietary
  faces you cannot actually load.
- `thinking_level: HIGH` (Google's recommendation for dense text) is **not**
  exposed by OpenRouter's Images API. Compensate with 2K + exhaustive string
  inventory, not with temperature/seed.

## Aspect ratio and references

- 14 presets only; the normalizer picks the nearest and **pads** (never squashes)
  the screenshot, then crops the generated image back to the content box.
- 2K 16:9 = 2720×1530. Assert the aspect ratio, not the pixel count.
- Two references maximum in practice: source + approved style anchor. Label their
  roles and state the **non-role** ("never copy its layout or text").

## Style anchor (wave 2)

After the first screen is approved:

1. Send the approved variant as Image 2.
2. Say: "Image 2 is a style anchor approved by the user: borrow ONLY its palette,
   typography, corner radii and elevation treatment. Do NOT copy its layout,
   content, labels, imagery or component structure."
3. Keep the per-screen content anchor from that screen's own snapshot.

Branch at most one hop from the anchor. Chaining anchors across screens softens
fidelity and accumulates drift.

## Failure modes → mitigation

| Failure | Mitigation in the prompt |
| :-- | :-- |
| Conversational prose instead of an image | imperatives + "Return a single flat image. Do not write prose." |
| Hallucinated labels/metrics | quoted inventory + "do not invent new copy, metrics, menu items" |
| Translated UI | language lock + "do not translate, reword or abbreviate" |
| Added browser chrome/bezel | explicit exclusion list + "fills the entire canvas" |
| Layout drift in variant A | "Move nothing, merge nothing, add nothing, remove nothing" |
| Colour drift | report it; use requested tokens in code (never the pixels) |
| Micro-text unreadable | 2K minimum; avoid 4:3 crops of dense tables |
| Reference content copied into the screen | label the non-role of Image 2 explicitly |
| Two variants look identical | never reuse one prompt; vary the structural axis only |
| 400 invalid_image | inputs ≤ 2048 px WebP; correct aspect preset |

## QA checklist for a generated variant

- [ ] Three variants are visibly different at a glance.
- [ ] Every string from the a11y snapshot is present, once, in the original language.
- [ ] No browser chrome, bezel, watermark, caption or extra text.
- [ ] Palette drift within tolerance (or understood and documented).
- [ ] The screen looks shippable, not like a mood board.

## Sources

- Google Cloud — *Ultimate prompting guide for Nano Banana* (transformation →
  target → details → keep clause, reference labelling)
- OpenRouter — *Nano Banana API: Edit images with Gemini in code*
- Live measurements in this repository's `.research/nb3-prompting.md`
