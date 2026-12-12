import test from 'node:test';
import assert from 'node:assert/strict';
import { briefFromManifest, compilePrompt, compileScreenPrompts, validateBrief, VARIANT_LABELS } from '../../scripts/lib/prompt.ts';
import { validateManifest } from '../../scripts/lib/manifest.ts';

const validBrief = {
  intent: 'dark editorial fintech with quieter cards',
  theme: 'dark',
  palette: {
    background: '#0B0E13',
    surface: '#141922',
    surfaceElevated: '#1B2230',
    text: '#E8ECF4',
    textMuted: '#8B96A9',
    accent: '#5B8CFF',
    accentContrast: '#0A1020',
    border: '#232C3B',
  },
  typography: { body: 'Inter', display: 'Inter', mono: 'Roboto Mono' },
  surfaces: { radius: '14px', elevation: 'soft ambient shadow', density: 'comfortable' },
  language: 'pt-BR',
  constraints: ['Preserve the logo mark.'],
};

const manifest = validateManifest({
  screens: [
    {
      id: 'home',
      name: 'Visão geral',
      route: '/',
      capture: { url: 'http://localhost:3000/' },
      a11y: {
        headings: ['Visão geral', 'Movimentações recentes'],
        navItems: ['Contas', 'Transferir'],
        ctas: ['Transferir agora'],
        labels: ['Saldo disponível', 'Limite de crédito'],
      },
    },
  ],
}).manifest;
if (!manifest) throw new Error('manifest fixture failed');
const screen = manifest.screens[0]!;

test('brief validation accepts a complete brief and rejects bad fields', () => {
  const ok = validateBrief(validBrief);
  assert.equal(ok.ok, true);
  assert.equal(ok.brief?.palette.accent, '#5B8CFF');
  assert.equal(validateBrief({ ...validBrief, theme: 'neon' }).ok, false);
  assert.equal(validateBrief({ ...validBrief, intent: 'x' }).ok, false);
  assert.equal(validateBrief({ ...validBrief, palette: { ...validBrief.palette, accent: 'blue' } }).ok, false);
  assert.equal(validateBrief({ ...validBrief, language: '' }).ok, false);
});

test('briefFromManifest maps discovered tokens by semantic role', () => {
  const brief = briefFromManifest(
    validateManifest({
      screens: [{ id: 'home', route: '/' }],
      designSystem: {
        tokens: {
          colors: { canvas: '#010203', surface: '#040506', text: '#0A0B0C', accent: '#0D0E0F', border: '#111213' },
          fonts: { sans: 'IBM Plex Sans' },
          radii: { control: '9px' },
        },
      },
    }).manifest!,
    'minimal',
  );
  assert.equal(brief.palette.background, '#010203');
  assert.equal(brief.palette.accent, '#0D0E0F');
  assert.equal(brief.typography.body, 'IBM Plex Sans');
  assert.equal(brief.surfaces.radius, '9px');
  assert.equal(brief.intent, 'minimal');
});

test('compiled prompt keeps the canonical block order and the exact strings', () => {
  const brief = validateBrief(validBrief).brief!;
  const prompt = compilePrompt({ screen, brief, variant: 'B', hasAnchor: false });
  assert.deepEqual(
    prompt.blocks.map((block) => block.name),
    ['edit-directive-and-roles', 'intent-translation', 'content-anchor', 'variant-axis', 'preservation-and-anchor'],
  );
  assert.match(prompt.prompt, /Image 1 is the source/);
  assert.match(prompt.prompt, /"Saldo disponível"/);
  assert.match(prompt.prompt, /Keep the interface language at pt-BR/);
  assert.match(prompt.prompt, /Return a single flat image/);
  assert.match(prompt.prompt, /no browser chrome/);
  assert.ok(prompt.estimatedInputTokens > 100);
});

test('anchor clause appears only with a style anchor and states the non-role', () => {
  const brief = validateBrief(validBrief).brief!;
  const withAnchor = compilePrompt({ screen, brief, variant: 'A', hasAnchor: true });
  assert.match(withAnchor.prompt, /Image 2 is a visual system reference only/);
  assert.match(withAnchor.prompt, /never its content, layout, imagery or text/);
  assert.equal(withAnchor.hasAnchor, true);
  const without = compilePrompt({ screen, brief, variant: 'A', hasAnchor: false });
  assert.doesNotMatch(without.prompt, /Image 2/);
});

test('variant axes are structurally distinct', () => {
  const brief = validateBrief(validBrief).brief!;
  const prompts = compileScreenPrompts(screen, brief, false);
  const a = prompts.find((entry) => entry.variant === 'A')!.prompt;
  const b = prompts.find((entry) => entry.variant === 'B')!.prompt;
  const c = prompts.find((entry) => entry.variant === 'C')!.prompt;
  assert.match(a, /Move nothing, merge nothing, add nothing, remove nothing/);
  assert.match(b, /re-proportion the layout/);
  assert.match(c, /new spatial composition/);
  assert.notEqual(a, b);
  assert.notEqual(b, c);
  assert.equal(VARIANT_LABELS.A.effort, 'low');
});

test('per-screen overrides are appended to the intent block', () => {
  const brief = validateBrief({
    ...validBrief,
    overrides: { home: { C: 'Try a compact left rail.' } },
  }).brief!;
  const prompt = compilePrompt({ screen, brief, variant: 'C', hasAnchor: false });
  assert.match(prompt.prompt, /Additional art direction for this screen: Try a compact left rail\./);
  const other = compilePrompt({ screen, brief, variant: 'A', hasAnchor: false });
  assert.doesNotMatch(other.prompt, /Additional art direction/);
});
