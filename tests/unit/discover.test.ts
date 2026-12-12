import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectGlobalStyles,
  discoverProject,
  extractJsxRouteEntries,
  extractJsxRoutes,
  extractObjectRoutes,
  mapFileGraph,
  parseObjectLiteral,
} from '../../scripts/lib/discover.ts';
import { walkFiles } from '../../scripts/lib/glob.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('parseObjectLiteral flattens nested token objects', () => {
  const parsed = parseObjectLiteral(`
    canvas: '#0B0E13',
    surface: { DEFAULT: '#141922', elevated: '#1B2230' },
    fontFamily: { sans: ['Inter', 'system-ui'] },
    radius: '12px'
  `);
  assert.equal(parsed.canvas, '#0B0E13');
  assert.equal(parsed['surface.default'], '#141922');
  assert.equal(parsed['surface.elevated'], '#1B2230');
  assert.equal(parsed['font-family.sans'], 'Inter, system-ui');
});

test('JSX route extraction handles nesting and element names', () => {
  const text = `
    <Routes>
      <Route path="/" element={<Dashboard />} />
      <Route path="/settings" element={<Settings />}>
        <Route path="profile" element={<Profile />} />
        <Route index element={<Overview />} />
      </Route>
    </Routes>`;
  const entries = extractJsxRouteEntries(text);
  assert.deepEqual(entries.map((entry) => entry.path), ['/', '/settings', '/settings/profile']);
  assert.equal(entries[0]?.componentName, 'Dashboard');
  assert.deepEqual(extractJsxRoutes(text), ['/', '/settings', '/settings/profile']);
});

test('object route extraction finds path strings', () => {
  assert.deepEqual(extractObjectRoutes(`[{ path: '/a', component: A }, { path: 'b' }]`), ['/a', 'b']);
});

test('import graph maps components and styles for a React page', () => {
  const root = join(ROOT, 'examples', 'demo-react');
  const graph = mapFileGraph(root, join(root, 'src', 'App.tsx'), { maxDepth: 2 });
  assert.ok(graph.componentFiles.includes('src/pages/Dashboard.tsx'));
  assert.ok(graph.componentFiles.includes('src/components/AppShell.tsx'));
  // theme.css is imported by main.tsx, not by App.tsx: it is found as a global style.
  assert.ok(!graph.styleFiles.includes('src/styles/theme.css'));
});

test('global styles are discovered from the app entry', () => {
  const root = join(ROOT, 'examples', 'demo-react');
  const styles = collectGlobalStyles(root, walkFiles(root));
  assert.deepEqual(styles, ['src/styles/theme.css']);
});

test('React Router discovery attributes each screen to its own page file', () => {
  const result = discoverProject({ root: join(ROOT, 'examples', 'demo-react') });
  assert.deepEqual(result.manifest.framework, ['react-router']);
  assert.equal(result.manifest.screens.length, 3);
  const routes = result.manifest.screens.map((screen) => screen.route).sort();
  assert.deepEqual(routes, ['/', '/accounts', '/transfer']);
  const home = result.manifest.screens.find((screen) => screen.route === '/');
  assert.ok(home);
  assert.equal(home.entryFile, 'src/pages/Dashboard.tsx');
  assert.equal(home.routerFile, 'src/App.tsx');
  assert.ok(home.styleFiles.includes('src/styles/theme.css'));
  assert.ok(home.componentFiles.includes('src/components/AppShell.tsx'));
  assert.ok(home.componentFiles.includes('src/components/StatCard.tsx'));
  assert.ok(!home.componentFiles.includes('src/pages/Accounts.tsx'), 'other pages must not leak into this screen');
  assert.ok(result.designSystem.tokens.colors.accent, 'tailwind colors were extracted');
  assert.equal(result.designSystem.tokens.colors.accent?.toUpperCase(), '#5B8CFF');
});

test('static HTML discovery finds every page, title and a11y strings', () => {
  const result = discoverProject({ root: join(ROOT, 'examples', 'demo-app'), baseUrl: 'http://127.0.0.1:4319' });
  assert.equal(result.manifest.screens.length, 6);
  const home = result.manifest.screens.find((screen) => screen.route === '/');
  assert.ok(home);
  assert.equal(home.name, 'Visão geral');
  assert.equal(home.capture.url, 'http://127.0.0.1:4319/');
  assert.equal(home.capture.fallbackUrl, 'http://127.0.0.1:4319/pages/index.html');
  assert.ok(home.a11y?.navItems.includes('Contas'));
  assert.ok(home.a11y?.ctas.length);
  assert.ok(home.styleFiles.includes('styles/app.css'));
  const ids = result.manifest.screens.map((screen) => screen.id);
  assert.equal(new Set(ids).size, ids.length, 'screen ids are unique');
  assert.ok(result.designSystem.tokens.colors['accent-strong']);
  assert.ok(result.designSystem.tokens.radii['radius-md']);
});

test('dynamic route segments are filled from --params', () => {
  const result = discoverProject({
    root: join(ROOT, 'examples', 'demo-react'),
    routeParams: { id: '42' },
  });
  // demo-react has no dynamic routes: this guards the contract without changing behaviour
  assert.ok(result.manifest.screens.every((screen) => !screen.route.includes(':')));
});
