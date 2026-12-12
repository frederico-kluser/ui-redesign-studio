# OpenRouter Images API — contract for `google/gemini-nano-banana-3`

Everything here was verified against `openrouter.ai/docs`, the model's `llms.txt`
and a live call on **2026-12-12** (one 1K/16:9 edit: HTTP 200, `usage.cost`
0.039093 USD, 6.4 s). Prices and provider lists move; re-run
`node scripts/check-env.ts` before trusting a number.

## 1. Endpoint and auth

```http
POST https://openrouter.ai/api/v1/images
Authorization: Bearer $OPENROUTER_API_KEY
Content-Type: application/json
HTTP-Referer: https://github.com/ui-redesign-studio
X-OpenRouter-Title: ui-redesign-studio
```

`/api/v1/images` returns **only images** (no conversational prose). This is the
reason to prefer it over `POST /api/v1/chat/completions` with
`modalities: ["image","text"]` for a screenshot-restyle pipeline.

## 2. Request body

| Field | Type | Required | Notes |
| :-- | :-- | :-- | :-- |
| `model` | string | yes | `google/gemini-nano-banana-3` (canonical dated slug `…-20261208` also resolves) |
| `prompt` | string | yes | imperative edit instruction; see `PROMPTING-NB3.md` |
| `resolution` | string | no | `1K`, `2K`, `4K`, `8K`. `2K` is the default for UI work |
| `size` | string | no | alternative surface (`"2K"` or `"2048x2048"`). The generator sends **either** `resolution` or `size`, based on what the endpoints API advertises |
| `aspect_ratio` | string | no | one of the 14 presets; unlisted ratios are rejected |
| `response_format` | string | no | `b64_json` (default here) or `url` (signed, ~24 h) |
| `n` | integer | no | **must be 1**: image providers reject `n > 1` |
| `input_references` | array | no | `[{ "type": "image_url", "image_url": { "url": "data:image/webp;base64,…" } }]`, max 14 |
| `output_format` | string | no | `png` / `jpeg` / `webp` when advertised (request PNG for crisp UI text) |
| `background` | string | no | `auto` / `transparent` / `opaque` (transparent needs an alpha-capable output format) |
| `provider` | object | no | `{ "data_collection": "deny" }` is always sent; also `zdr`, `only`, `order`, `sort`. **No `max_price` on image requests** |

```json
{
  "model": "google/gemini-nano-banana-3",
  "prompt": "Redesign the app interface shown in Image 1 …",
  "resolution": "2K",
  "aspect_ratio": "16:9",
  "response_format": "b64_json",
  "n": 1,
  "output_format": "png",
  "provider": { "data_collection": "deny" },
  "input_references": [
    { "type": "image_url", "image_url": { "url": "data:image/webp;base64,<BASE64>" } }
  ]
}
```

Do **not** send `seed`, `temperature`, `top_p`, `top_k`, `logprobs`,
`response_format.schema` or similar sampling fields. On the Google-native API
they are rejected with HTTP 400; on OpenRouter they are silently ignored (tested
with all three). Sending them is at best wasted bytes, at worst an upstream 400
if the routing lands on a stricter provider.

## 3. Response

```json
{
  "created": 0,
  "data": [{ "b64_json": "<…>", "media_type": "image/jpeg" }],
  "usage": {
    "cost": 0.039093,
    "prompt_tokens": 1132,
    "completion_tokens": 1626,
    "completion_tokens_details": { "image_tokens": 1120, "reasoning_tokens": 506 }
  },
  "model": "google/gemini-nano-banana-3",
  "provider": "google-ai-studio"
}
```

- Live 1K/16:9 output was **1344×756**, JPEG, 107 008 bytes — not the 1024-ish
  you might expect. Always probe the returned image; do not assume dimensions.
- `media_type` was present (`image/jpeg`). Never depend on it exclusively: the
  decoder in this skill also sniffs magic bytes (`89 50 4E 47`, `FF D8 FF`,
  `52 49 46 46`).
- `created` can be `0`; use the response's own timestamps rather than it.
- `usage.cost` is the billed amount for that image. Sum it for the gallery total.

## 4. Free preflight endpoints

| Call | Returns | Use |
| :-- | :-- | :-- |
| `GET /api/v1/key` | `label`, `usage`, `limit`, `limit_remaining`, `is_free_tier` | key validity + **per-key cap** |
| `GET /api/v1/images/models/{slug}/endpoints` | provider list, `supported_parameters`, pricing, throughput, latency | decide which parameters to send |
| `GET /api/v1/model/{slug}` (singular!) | context length, architecture | model metadata |

`GET /api/v1/models/{slug}` (plural) is a 404. `GET /api/v1/key` is **not** an
account balance: `limit` and `limit_remaining` are `null` on an uncapped key.
Never abort a run because they are null.

Provider tags for `provider.only` / `provider.order`: `google-ai-studio`,
`google-vertex/global` (note the slash).

## 5. Error matrix

| HTTP | `error_type` / `metadata` | Meaning | Action |
| :-- | :-- | :-- | :-- |
| 400 | `invalid_request_error`, `image_too_large`, `image_too_small`, `unsupported_image_format`, `invalid_image` | bad parameter or unusable input image | fix the request; the skill's normalizer keeps references ≤ 2048 px WebP |
| 401 | — | key missing/revoked | stop, ask for a valid key |
| 402 | `limit_source: openrouter_credits` | no credits | **abort batch** (exit 4), checkpoint preserved |
| 402 | `limit_source: openrouter_in_flight_budget` | too many concurrent requests consuming the in-flight margin | retry after `Retry-After`, lower concurrency |
| 403 | `limit_source: openrouter_key_limit` | per-key credit cap reached | abort; raise the cap or use another key |
| 403 | `openrouter_guardrail_budget` / `openrouter_workspace_budget` | org/workspace budget | abort |
| 404 | — | slug or provider not found | pass `--fallback-model` |
| 422 | — | semantically invalid body | fix parameters |
| 429 | — | rate limited | exponential backoff + honour `Retry-After` |
| 5xx | `502` etc. | upstream failure, **not billed** | retry with jitter |

The guide's old claim that `openrouter_key_limit` arrives as 402 is wrong: it is
**403**. Branch on status *and* message.

## 6. Pricing and the real unit cost

Published rates (per token): input (text + image) **$1.50/M**, image output
**$30/M**, text/thinking output **$7.50/M**.

| Tier | Image tokens | Image cost | Approx. total per image* |
| :-- | --: | --: | --: |
| 1K | 1 120 | $0.0336 | **$0.039** (measured) |
| 2K | 1 680 | $0.0504 | **$0.056** |
| 4K | 3 767 | $0.1130 | **$0.119** |
| 8K | 11 340 | $0.3402 | **$0.346** |

\* includes ~1.1 k prompt tokens and ~506 thinking tokens, which are billed on
every call even though `thinking_level` is not exposed through OpenRouter.
Third-party measurements range $0.036–$0.051 per 1K image, so budget a range,
not a constant. The skill's estimate uses a −15%/+35% band and reads the real
`usage.cost` after each call.

`8K` exists in the live enum but OpenRouter's prose still says 1K–4K; treat 2K as
the practical ceiling for UI work.

## 7. Model constraints

- **`n = 1` only.** Three variants require three independent calls (the skill
  does exactly that, with structurally different prompts).
- **Up to 14 input references.** Two is the sweet spot: Image 1 (source) +
  Image 2 (style anchor). More references dilute fidelity.
- **14 aspect-ratio presets**: `1:1, 1:4, 1:8, 2:3, 3:2, 3:4, 4:1, 4:3, 4:5,
  5:4, 8:1, 9:16, 16:9, 21:9`. Anything else is a 400. 2K 16:9 = 2720×1530.
- **Batch API is not usable for edits**: requests with `input_references` must use
  the synchronous Images endpoint. Budget only for synchronous pricing.
- Context window 131 072 tokens; max completion 65 536. EU in-region routing is
  not available for this model.

## 8. Privacy and security

- `provider: { "data_collection": "deny" }` excludes training-enabled endpoints.
- `zdr: true` (zero data retention) availability varies per route; do not assume
  it. Mask PII locally **before** the payload leaves the machine.
- The API key never appears in arguments, logs or JSON output; it is read from
  `OPENROUTER_API_KEY`.
- Generated URLs (when `response_format: "url"`) are signed and expire; download
  immediately and store locally.

## 9. Sources

- https://openrouter.ai/docs/api/api-reference/images/generate-an-image
- https://openrouter.ai/google/gemini-nano-banana-3/llms.txt
- https://openrouter.ai/docs/api_reference/limits
- https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-nano-banana
