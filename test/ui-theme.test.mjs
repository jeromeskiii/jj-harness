// Token completeness, theme switching, contrast, and CLI wiring for the design system.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOKEN_NAMES, validateTheme } from '../src/cli/ui/tokens.mjs';
import { parseToml } from '../src/cli/ui/toml.mjs';
import {
  BODY_MIN,
  contrastPairs,
  discoverThemes,
  getTheme,
  resolveAuto,
  selectThemeName,
} from '../src/cli/ui/theme.mjs';
import { detectColorLevel, detectCaps } from '../src/cli/ui/caps.mjs';
import { PORT_FORMATS, exportPort } from '../src/cli/ui/ports.mjs';
import { main } from '../src/cli/main.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(ROOT, 'src/cli/main.mjs');
const { themes, errors } = discoverThemes();

function captureIo(env = {}) {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s), isTTY: false },
      stderr: { write: (s) => err.push(s) },
      stdin: { isTTY: false },
      env,
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

test('bundled themes define every token in the shared schema', () => {
  assert.deepEqual([...errors.keys()], []);
  assert.ok(themes.has('nexora'));
  assert.ok(themes.has('phoenix'));
  for (const [name, theme] of themes) {
    assert.deepEqual(Object.keys(theme.tokens).sort(), [...TOKEN_NAMES].sort(), name);
    for (const token of TOKEN_NAMES) {
      const value = theme.tokens[token];
      assert.match(value.truecolor, /^#[0-9a-fA-F]{6}$/, `${name}.${token}.truecolor`);
      assert.equal(Number.isInteger(value.ansi256), true);
      assert.equal(Number.isInteger(value.ansi16), true);
    }
  }
});

test('validator fails closed when a required token is missing', () => {
  const raw = parseToml(readFileSync(join(ROOT, 'themes/nexora.toml'), 'utf8'));
  delete raw.tokens.accent;
  assert.throws(() => validateTheme(raw, 'broken'), /missing tokens: accent/);
});

test('a third theme needs only a new file that fills the schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jjh-theme-'));
  const userThemes = join(dir, 'themes');
  mkdirSync(userThemes);
  const src = readFileSync(join(ROOT, 'themes/nexora.toml'), 'utf8')
    .replace('name = "nexora"', 'name = "custom"')
    .replace('Dark navy / neon dev-dashboard', 'Drop-in third theme');
  writeFileSync(join(userThemes, 'custom.toml'), src);
  const found = discoverThemes({ userThemesDir: userThemes });
  const theme = getTheme('custom', found);
  assert.equal(theme.name, 'custom');
  assert.equal(theme.tokens.accent.truecolor.toLowerCase(), '#38bdf8');
});

test('theme selection priority is --theme > CLI_THEME > theme.toml > nexora', () => {
  const ui = { theme: 'phoenix', themeAlt: undefined };
  assert.deepEqual(selectThemeName({ flag: 'nexora', ui, fileActive: 'phoenix' }), { name: 'nexora', source: 'flag' });
  assert.deepEqual(selectThemeName({ flag: undefined, ui, fileActive: 'nexora' }), { name: 'phoenix', source: 'env' });
  assert.deepEqual(selectThemeName({ flag: undefined, ui: {}, fileActive: 'phoenix' }), { name: 'phoenix', source: 'file' });
  assert.deepEqual(selectThemeName({ flag: undefined, ui: {}, fileActive: undefined }), { name: 'nexora', source: 'default' });
});

test('auto picks nexora unless CLI_THEME_ALT=1', () => {
  assert.equal(resolveAuto({}), 'nexora');
  assert.equal(resolveAuto({ themeAlt: '1' }), 'phoenix');
  assert.deepEqual(selectThemeName({ flag: 'auto', ui: { themeAlt: '1' }, fileActive: 'nexora' }), {
    name: 'phoenix',
    source: 'flag:auto',
  });
});

test('body text contrast is at least 4.5:1 in every bundled theme', () => {
  for (const [name, theme] of themes) {
    const failed = contrastPairs(theme).filter((p) => !p.ok);
    assert.deepEqual(failed, [], `${name}: ${failed.map((p) => `${p.label} ${p.ratio.toFixed(2)}`).join(', ')}`);
    for (const pair of contrastPairs(theme)) {
      if (pair.min === BODY_MIN) assert.ok(pair.ratio >= 4.5, `${name} ${pair.label}`);
    }
  }
});

test('NO_COLOR and FORCE_COLOR control the detected color level', () => {
  assert.equal(detectColorLevel({ noColor: '1' }, { isTTY: true }), 'none');
  assert.equal(detectColorLevel({ forceColor: '3', noColor: '1' }, { isTTY: false }), 'truecolor');
  assert.equal(detectColorLevel({ forceColor: '0' }, { isTTY: true }), 'none');
  assert.equal(detectColorLevel({ term: 'xterm-256color' }, { isTTY: true }), '256');
  const caps = detectCaps({ lang: 'en_US.UTF-8' }, { isTTY: false, columns: 120 });
  assert.equal(caps.width, 100);
  assert.equal(caps.compact, false);
  assert.equal(detectCaps({}, { width: 60 }).compact, true);
});

test('optional ports export from the same tokens', () => {
  const theme = themes.get('nexora');
  for (const format of PORT_FORMATS) {
    const text = exportPort(format, theme);
    assert.ok(text.length > 40, format);
    if (format === 'iterm2') assert.match(text, /Background Color/);
    else assert.match(text, /#0b1220/i, format);
  }
});

test('jjh theme list/set/preview and demo share one code path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jjh-theme-cli-'));
  const config = join(dir, 'config.json');

  const listed = captureIo();
  assert.equal(await main(['theme', 'list', '--config', config], listed.io), 0);
  assert.match(listed.stdout(), /nexora/);
  assert.match(listed.stdout(), /phoenix/);

  const set = captureIo();
  assert.equal(await main(['theme', 'set', 'phoenix', '--config', config], set.io), 0);
  assert.match(readFileSync(join(dir, 'theme.toml'), 'utf8'), /active = "phoenix"/);

  const preview = captureIo({ FORCE_COLOR: '0' });
  assert.equal(await main(['theme', 'preview', 'nexora', '--config', config, '--width', '80'], preview.io), 0);
  assert.match(preview.stdout(), /Bisect Demo/);
  assert.match(preview.stdout(), /FOUND!/);

  const demo = captureIo({ FORCE_COLOR: '0' });
  assert.equal(await main(['demo', '--theme', 'phoenix', '--config', config, '--width', '80'], demo.io), 0);
  assert.match(demo.stdout(), /theme phoenix/);
  assert.match(demo.stdout(), /FOUND!/);

  const missing = spawnSync(process.execPath, [CLI_PATH, 'theme', 'set', 'nope', '--config', config], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /unknown theme "nope"/);
});
