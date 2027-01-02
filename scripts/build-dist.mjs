#!/usr/bin/env node
// Release build: harden src/ with BLA (bla-agents) into dist/.
// dist/ keeps the same depth as src/, so `../../package.json` and every
// relative path in the harness still resolve. Runs on `prepack`.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const bla = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'bla.cmd' : 'bla');

if (!existsSync(bla)) {
  console.error('build-dist: bla-agents is not installed. Run `npm install` first.');
  process.exit(1);
}

rmSync(dist, { recursive: true, force: true });

// bla stops at 64 files by default and still exits 0, which would ship a dist/ with missing modules.
const MAX_ARTIFACTS = '1000';

// stdout is captured: bla's --json report must not pollute `npm pack --silent`.
const res = spawnSync(bla, ['harden', 'src', '--self-seal', '--intensity', 'bankrupt', '--output', 'dist', '--max-artifacts', MAX_ARTIFACTS, '--json'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (res.status !== 0) {
  console.error(res.stdout);
  console.error(res.stderr);
  console.error(`build-dist: bla harden failed (exit ${res.status})`);
  process.exit(res.status ?? 1);
}

// Build metadata: absolute build-machine paths don't belong in the published package.
for (const f of ['bla-harden-summary.json', 'integrity-coverage.json']) {
  rmSync(join(dist, f), { force: true });
}

const missing = readdirSync(join(root, 'src'), { recursive: true })
  .filter((file) => file.endsWith('.mjs') && !existsSync(join(dist, file)));
if (missing.length > 0) {
  console.error(`build-dist: hardening left out ${missing.length} source file(s): ${missing.join(', ')}`);
  process.exit(1);
}

const bin = join(dist, 'cli', 'main.mjs');

const check = spawnSync(process.execPath, [bin, '--version'], { cwd: root, encoding: 'utf8' });
if (check.status !== 0) {
  console.error(`build-dist: hardened build failed to start:\n${check.stderr}`);
  process.exit(check.status ?? 1);
}
console.error(`build-dist: ${check.stdout.trim()} -> dist/`);
