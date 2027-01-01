// Terminal-scheme ports generated from the same tokens (no second source of truth).
import { TOKEN_NAMES } from './tokens.mjs';
import { hexToRgb } from './ansi.mjs';

// ANSI slot -> token. Bright slots reuse the same semantic colour; black/white carry surface/text weight.
const SLOTS = {
  black: 'surface_alt', red: 'bad', green: 'good', yellow: 'warn', blue: 'info', magenta: 'accent_alt', cyan: 'accent', white: 'text_muted',
};
const BRIGHT = { ...SLOTS, black: 'border', white: 'text' };
const hex = (theme, token) => theme.tokens[token].truecolor.toLowerCase();

export const PORT_FORMATS = ['alacritty', 'windows-terminal', 'iterm2', 'starship', 'bat', 'delta'];

function itermColor(hexColor) {
  const [r, g, b] = hexToRgb(hexColor);
  const real = (n) => (n / 255).toFixed(6);
  return [
    '\t<dict>',
    '\t\t<key>Color Space</key><string>sRGB</string>',
    `\t\t<key>Red Component</key><real>${real(r)}</real>`,
    `\t\t<key>Green Component</key><real>${real(g)}</real>`,
    `\t\t<key>Blue Component</key><real>${real(b)}</real>`,
    '\t</dict>',
  ].join('\n');
}

function tmTheme(theme) {
  const h = (t) => hex(theme, t);
  const rule = (name, scope, fg, extra = '') =>
    `\t\t<dict>\n\t\t\t<key>name</key><string>${name}</string>\n\t\t\t<key>scope</key><string>${scope}</string>\n\t\t\t<key>settings</key>\n\t\t\t<dict>\n\t\t\t\t<key>foreground</key><string>${fg}</string>${extra}\n\t\t\t</dict>\n\t\t</dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>name</key><string>jjh-${theme.name}</string>
	<key>settings</key>
	<array>
		<dict>
			<key>settings</key>
			<dict>
				<key>background</key><string>${h('bg')}</string>
				<key>foreground</key><string>${h('text')}</string>
				<key>caret</key><string>${h('accent')}</string>
				<key>selection</key><string>${h('surface_alt')}</string>
			</dict>
		</dict>
${rule('Comment', 'comment', h('text_muted'))}
${rule('String', 'string', h('good'))}
${rule('Keyword', 'keyword', h('accent'))}
${rule('Number', 'constant.numeric', h('warn'))}
${rule('Function', 'entity.name.function', h('accent_alt'))}
${rule('Invalid', 'invalid', h('bad'))}
	</array>
</dict>
</plist>
`;
}

export function exportPort(format, theme) {
  const h = (t) => hex(theme, t);
  if (format === 'alacritty') {
    const table = (map) => Object.entries(map).map(([slot, token]) => `${slot} = "${h(token)}"`).join('\n');
    return [
      `# Alacritty colours generated from jjh theme "${theme.name}"`,
      '[colors.primary]', `background = "${h('bg')}"`, `foreground = "${h('text')}"`, '',
      '[colors.cursor]', `text = "${h('bg')}"`, `cursor = "${h('accent')}"`, '',
      '[colors.selection]', `text = "${h('text')}"`, `background = "${h('surface_alt')}"`, '',
      '[colors.normal]', table(SLOTS), '',
      '[colors.bright]', table(BRIGHT), '',
    ].join('\n');
  }
  if (format === 'windows-terminal') {
    const scheme = { name: `jjh-${theme.name}`, background: h('bg'), foreground: h('text'), cursorColor: h('accent'), selectionBackground: h('surface_alt') };
    for (const [slot, token] of Object.entries(SLOTS)) scheme[slot] = h(token);
    for (const [slot, token] of Object.entries(BRIGHT)) scheme[`bright${slot[0].toUpperCase()}${slot.slice(1)}`] = h(token);
    scheme.purple = h('accent_alt');
    scheme.brightPurple = h('accent_alt');
    return JSON.stringify({ schemes: [scheme] }, null, 2) + '\n';
  }
  if (format === 'iterm2') {
    const entries = [
      ['Background Color', h('bg')],
      ['Foreground Color', h('text')],
      ['Cursor Color', h('accent')],
      ['Cursor Text Color', h('bg')],
      ['Selection Color', h('surface_alt')],
      ['Selected Text Color', h('text')],
      ['Bold Color', h('text')],
      ['Link Color', h('accent_alt')],
    ];
    const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    ansi.forEach((slot, i) => entries.push([`Ansi ${i} Color`, h(SLOTS[slot])]));
    ansi.forEach((slot, i) => entries.push([`Ansi ${i + 8} Color`, h(BRIGHT[slot])]));
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      ...entries.flatMap(([name, color]) => [`\t<key>${name}</key>`, itermColor(color)]),
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
  }
  if (format === 'starship') {
    return [
      `# Starship palette generated from jjh theme "${theme.name}". Add to ~/.config/starship.toml`,
      `palette = "jjh_${theme.name}"`, '',
      `[palettes.jjh_${theme.name}]`,
      ...TOKEN_NAMES.map((t) => `${t} = "${h(t)}"`), '',
      '[character]', 'success_symbol = "[❯](bold good)"', 'error_symbol = "[❯](bold bad)"', '',
      '[directory]', 'style = "bold accent"', '',
      '[git_branch]', 'style = "accent_alt"', '',
      '[git_status]', 'style = "warn"', '',
    ].join('\n');
  }
  if (format === 'bat') return tmTheme(theme);
  if (format === 'delta') {
    return [
      `# delta theme generated from jjh theme "${theme.name}". Add to ~/.gitconfig`,
      `[delta "jjh-${theme.name}"]`,
      `  minus-style = syntax "${h('surface')}"`,
      `  minus-emph-style = syntax "${h('bad')}"`,
      `  plus-style = syntax "${h('surface_alt')}"`,
      `  plus-emph-style = syntax "${h('good')}"`,
      `  zero-style = syntax`,
      `  whitespace-error-style = "${h('bg')} ${h('bad')}"`,
      `  file-style = bold "${h('accent')}"`,
      `  hunk-header-style = "${h('text_muted')}"`,
      `  commit-style = "${h('accent_alt')}"`,
      '',
      '[delta]',
      `  features = jjh-${theme.name}`,
      '',
    ].join('\n');
  }
  throw new Error(`unknown export format "${format}" (available: ${PORT_FORMATS.join(', ')})`);
}
