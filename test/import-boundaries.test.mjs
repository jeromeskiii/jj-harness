// D5 static gates: six modules, one codebase, boundary-enforced imports, no env reads outside Config.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.mjs')) out.push(p);
  }
  return out;
}

const MODULES = ['session', 'llm', 'tools', 'loop', 'runtime', 'cli'];
// Allowed cross-module edges (lower layers must not see higher layers).
const ALLOWED = {
  session: new Set(['session']),
  llm: new Set(['llm']),
  tools: new Set(['tools', 'session']),
  loop: new Set(['loop']),
  runtime: new Set(['runtime', 'session', 'llm', 'tools', 'loop']),
  cli: new Set(['cli', 'runtime', 'session', 'llm', 'tools', 'loop']),
};

test('D5: src/ contains exactly the six modules and imports respect boundaries', () => {
  const dirs = readdirSync(SRC).filter((n) => statSync(join(SRC, n)).isDirectory());
  assert.deepEqual(dirs.sort(), [...MODULES].sort());
  const files = walk(SRC);
  const violations = [];
  for (const file of files) {
    const fromModule = relative(SRC, file).split('/')[0];
    const source = readFileSync(file, 'utf8');
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) {
      if (spec.startsWith('node:') || !spec.startsWith('.')) continue;
      const targetAbs = resolve(dirname(file), spec);
      const rel = relative(SRC, targetAbs);
      const targetModule = rel.split('/')[0];
      if (!ALLOWED[fromModule]?.has(targetModule)) {
        violations.push(`${relative(ROOT, file)} -> ${spec} (${fromModule} -> ${targetModule})`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('D2: only Config/Secrets reads process.env; loop stays minimal', () => {
  const files = walk(SRC);
  const envReaders = files
    .filter((f) => /process\.env\b/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f));
  assert.deepEqual(envReaders, ['runtime/config.mjs']);

  const loopSrc = readFileSync(join(SRC, 'loop', 'loop.mjs'), 'utf8');
  const lines = loopSrc.split('\n').length;
  assert.ok(lines <= 310, `loop should stay ~200-300 lines, got ${lines}`);
  assert.ok(!/featureEnabled|FEATURE_FLAG/.test(loopSrc));
  // four hooks only: beforeStep, beforeTool, afterTool, beforeStop (called from the loop module)
  const loopModule = readdirSync(join(SRC, 'loop'))
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => readFileSync(join(SRC, 'loop', name), 'utf8'))
    .join('\n');
  for (const hook of ['beforeStep', 'beforeTool', 'afterTool', 'beforeStop']) {
    assert.ok(loopModule.includes(`hooks.${hook}`), `loop module must call ${hook}`);
  }
});
