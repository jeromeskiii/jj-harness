#!/usr/bin/env node
// Cross-compile the Go TUI into tui/bin/jjh-tui-<goos>-<goarch> for the platforms the npm package ships.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tuiDir = join(root, 'tui');
const outDir = join(tuiDir, 'bin');
const targets = [
  { goos: 'linux', goarch: 'amd64' },
  { goos: 'linux', goarch: 'arm64' },
  { goos: 'darwin', goarch: 'amd64' },
  { goos: 'darwin', goarch: 'arm64' },
  { goos: 'windows', goarch: 'amd64' },
  { goos: 'windows', goarch: 'arm64' },
];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const { goos, goarch } of targets) {
  const ext = goos === 'windows' ? '.exe' : '';
  const out = join(outDir, `jjh-tui-${goos}-${goarch}${ext}`);
  const res = spawnSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', out, '.'], {
    cwd: tuiDir,
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0' },
  });
  if (res.error || res.status !== 0) {
    if (res.stdout) process.stderr.write(res.stdout);
    console.error(`build-tui-binaries: go build failed for ${goos}/${goarch}`);
    process.exit(res.status ?? 1);
  }
}

console.error(`build-tui-binaries: built ${targets.length} binaries -> tui/bin/`);
