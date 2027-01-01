#!/usr/bin/env node
// Fail CI if any bundled theme misses a token or drops body text below WCAG 4.5:1.
import { contrastPairs, discoverThemes } from '../src/cli/ui/theme.mjs';
import { TOKEN_NAMES } from '../src/cli/ui/tokens.mjs';

const { themes, errors } = discoverThemes();
let failed = false;

if (errors.size) {
  for (const [name, err] of errors) {
    console.error(`theme ${name}: ${err.message}`);
    failed = true;
  }
}

for (const [name, theme] of themes) {
  for (const token of TOKEN_NAMES) {
    if (!theme.tokens[token]) {
      console.error(`theme ${name}: missing token ${token}`);
      failed = true;
    }
  }
  for (const pair of contrastPairs(theme)) {
    const line = `${name}: ${pair.label} ${pair.ratio.toFixed(2)}:1 (min ${pair.min})`;
    if (!pair.ok) {
      console.error(`FAIL ${line}`);
      failed = true;
    }
  }
}

if (failed) process.exit(1);
console.log(`theme contrast ok (${[...themes.keys()].join(', ')})`);
