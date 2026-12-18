// Regenerate committed CI fixtures deterministically (zero network, mock provider).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';

const prompt = 'Create hello.txt then read it';
const script = [
  {
    kind: 'stream',
    toolCalls: [{ id: 'c1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'hello.txt', content: 'hello world\n' }) }],
  },
  { kind: 'stream', toolCalls: [{ id: 'c2', name: 'fs_read', argsRaw: JSON.stringify({ path: 'hello.txt' }) }] },
  { kind: 'stream', text: 'Done: hello.txt contains hello world.' },
];

const ws = mkdtempSync(join(tmpdir(), 'jjh-record-'));
const sessionPath = join(ws, 'session.jsonl');
const fixturePath = new URL('../fixtures/week1-hello.jsonl', import.meta.url).pathname;
const rt = createRuntime({
  workspaceRoot: ws,
  provider: 'mock',
  script,
  sessionPath,
  recordFixturePath: fixturePath,
  recordFixture: () => {},
  prompt,
  approvalPrompt: async () => 'allow_tool',
  now: () => new Date('2026-12-18T00:00:00.000Z'),
  recordedAt: '2026-12-18T00:00:00.000Z',
});
const res = await rt.run({ text: prompt });
if (!res.ok) throw new Error('recording failed');
const entries = readFileSync(sessionPath, 'utf8').trim().split('\n').map(JSON.parse);
const report = validateReplay(entries);
if (!report.ok) throw new Error(JSON.stringify(report.errors));
console.log(`recorded ${fixturePath}: ${res.steps} steps, ${report.checks.length} replay checks`);
