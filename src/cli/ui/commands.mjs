// `jjh theme ...` and `jjh demo`. Kept out of main.mjs: main only dispatches here.
import { readFileSync } from 'node:fs';
import { detectCaps } from './caps.mjs';
import { createPainter } from './ansi.mjs';
import { renderDemo } from './demo.mjs';
import { PORT_FORMATS, exportPort } from './ports.mjs';
import {
  DEFAULT_THEME,
  ThemeError,
  discoverThemes,
  getTheme,
  readThemeFile,
  selectThemeName,
  themeConfigPaths,
  writeActiveTheme,
} from './theme.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;

function usage(message) {
  return Object.assign(new Error(message), { code: 'CLI_USAGE', exit: 2 });
}

// Theme problems are usage errors (exit 2) with the validator's message intact.
function guard(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ThemeError) throw usage(err.message);
    throw err;
  }
}

function parseWidth(raw) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 30 || n > 100) throw usage('--width must be an integer from 30 to 100');
  return n;
}

export function context({ opts, io, ui, configPath }) {
  const paths = themeConfigPaths(configPath);
  const fileActive = guard(() => readThemeFile(paths.file).active);
  const discovered = discoverThemes({ userThemesDir: paths.userThemesDir });
  const selected = selectThemeName({ flag: opts.theme, ui, fileActive });
  const caps = detectCaps(ui, {
    isTTY: Boolean(io.stdout?.isTTY),
    columns: io.stdout?.columns,
    width: parseWidth(opts.width),
    platform: io.platform ?? process.platform,
  });
  return { paths, discovered, selected, caps };
}

const json = (opts) => Boolean(opts.json);
const out = (io, text) => io.stdout.write(text + '\n');

function printDemo(io, theme, caps) {
  out(io, renderDemo(theme, caps, { version: VERSION }).join('\n'));
}

export function demoCommand({ opts, io, ui, configPath }) {
  return guard(() => {
    const { discovered, selected, caps } = context({ opts, io, ui, configPath });
    printDemo(io, getTheme(selected.name, discovered), caps);
    return 0;
  });
}

export function themeCommand({ opts, io, ui, configPath }) {
  const action = opts._[1] ?? 'list';
  return guard(() => {
    const { paths, discovered, selected, caps } = context({ opts, io, ui, configPath });
    switch (action) {
      case 'list': {
        const names = [...new Set([...discovered.themes.keys(), ...discovered.errors.keys()])].sort();
        if (json(opts)) {
          out(io, JSON.stringify({
            active: selected,
            file: paths.file,
            themes: names.map((name) => {
              const t = discovered.themes.get(name);
              return t ? { name, description: t.description, ok: true } : { name, ok: false, error: discovered.errors.get(name).message };
            }),
          }));
          return 0;
        }
        const paint = createPainter(caps.color).paint;
        for (const name of names) {
          const t = discovered.themes.get(name);
          if (!t) {
            out(io, `  ${name.padEnd(12)} INVALID: ${discovered.errors.get(name).message}`);
            continue;
          }
          const swatch = ['accent', 'good', 'bad', 'warn', 'info'].map((k) => paint(caps.unicode ? '██' : '##', { fg: t.tokens[k] })).join('');
          const mark = name === selected.name ? '*' : ' ';
          out(io, `${mark} ${name.padEnd(12)} ${swatch}  ${t.description}`);
        }
        out(io, `active: ${selected.name} (${selected.source})${paths.file ? `  config: ${paths.file}` : ''}`);
        return 0;
      }
      case 'set': {
        const name = opts._[2]?.toLowerCase();
        if (!name) throw usage('theme set requires a name (e.g. jjh theme set phoenix)');
        if (name !== 'auto') getTheme(name, discovered);
        writeActiveTheme(paths.file, name);
        const after = selectThemeName({ flag: opts.theme, ui, fileActive: name });
        if (json(opts)) out(io, JSON.stringify({ file: paths.file, active: name, effective: after }));
        else {
          out(io, `theme set to ${name} (${paths.file})`);
          if (after.source !== 'file' && !after.source.startsWith('file:')) {
            io.stderr.write(`note: ${after.source === 'flag' ? '--theme' : 'CLI_THEME'} currently overrides this; effective theme is ${after.name}\n`);
          }
        }
        return 0;
      }
      case 'preview': {
        const name = opts._[2]?.toLowerCase();
        const pick = name ? selectThemeName({ flag: name, ui, fileActive: undefined }).name : selected.name;
        printDemo(io, getTheme(pick, discovered), caps);
        return 0;
      }
      case 'export': {
        const format = opts._[2];
        if (!PORT_FORMATS.includes(format)) throw usage(`theme export requires a format: ${PORT_FORMATS.join(' | ')}`);
        const name = opts._[3]?.toLowerCase();
        const pick = name ? selectThemeName({ flag: name, ui, fileActive: undefined }).name : selected.name;
        io.stdout.write(exportPort(format, getTheme(pick, discovered)));
        return 0;
      }
      default:
        throw usage('theme requires an action: list | set <name> | preview [name] | export <format> [name]');
    }
  });
}

export { DEFAULT_THEME };
