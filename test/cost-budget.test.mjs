import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createCostBudget,
  estimateCostUsd,
  formatUsd,
  parseMaxCostUsd,
  resolveModelPricing,
  sessionCostSummary,
  validateModelPricing,
} from '../src/runtime/cost.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { main } from '../src/cli/main.mjs';
import { createView, ingestEvent, renderScreen, runTui } from '../src/cli/tui.mjs';

const JJ_BIN = (() => {
  const r = spawnSync('which', ['jj'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
})();
const HAS_JJ = Boolean(JJ_BIN);

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      stdin: { isTTY: false },
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

function plain(text) {
  return String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

test('cost unit: pricing prefix matching, custom overrides, parsing, and formatting', () => {
  assert.equal(estimateCostUsd('gpt-4o-mini', { input: 1_000_000, output: 0 }), 0.15);
  assert.equal(estimateCostUsd('gpt-4o', { input: 100_000, output: 10_000 }), 0.35);
  assert.equal(estimateCostUsd('claude-sonnet-4-20250514', { input: 1_000_000, output: 0 }), 3);
  assert.equal(estimateCostUsd('unknown-local-model', { input: 1000, output: 1000 }), null);

  // Venice default models & cached-token discounts (inputTokens includes cached portions).
  assert.equal(
    estimateCostUsd('deepseek-v4-1-flash-1017-uncensored', {
      inputTokens: 1_000_000,
      cacheReadTokens: 800_000,
      outputTokens: 100_000,
    }),
    // 200k * 0.165 + 800k * 0.004125 + 100k * 0.66 = 0.033 + 0.0033 + 0.066 = 0.1023
    0.1023,
  );
  assert.equal(
    estimateCostUsd('claude-sonnet-4', {
      inputTokens: 1_000_000,
      cacheReadTokens: 500_000,
      cacheWriteTokens: 100_000,
      outputTokens: 0,
    }),
    // 400k * 3 + 500k * 0.3 + 100k * 3.75 = 1.2 + 0.15 + 0.375 = 1.725
    1.725,
  );
  assert.equal(estimateCostUsd('qwen3-vl-235b-a22b', { input: 1_000_000, output: 0 }), 0.21);

  const custom = validateModelPricing(
    '{"my-venice-model":{"input":0.5,"cacheRead":0.05,"output":2.0},"gpt-4o":{"input":1,"output":4}}',
  );
  assert.equal(resolveModelPricing('my-venice-model-v2', custom)?.input, 0.5);
  assert.equal(estimateCostUsd('my-venice-model-v2', { input: 1_000_000, output: 500_000 }, custom), 1.5);
  assert.equal(
    estimateCostUsd('my-venice-model-v2', { input: 1_000_000, cacheRead: 500_000, output: 0 }, custom),
    0.275,
  );
  assert.equal(estimateCostUsd('gpt-4o', { input: 1_000_000, output: 0 }, custom), 1);
  assert.throws(() => validateModelPricing('{"a":{"input":1,"cacheRead":-0.1,"output":1}}'), /cacheRead/);

  assert.equal(parseMaxCostUsd('$0.25'), 0.25);
  assert.equal(parseMaxCostUsd('1.5'), 1.5);
  assert.equal(parseMaxCostUsd(undefined), null);
  for (const bad of ['0', '-1', 'abc', 'NaN', 'Infinity', true]) {
    assert.throws(() => parseMaxCostUsd(bad), /finite number > 0|positive USD/);
  }
  assert.throws(() => validateModelPricing('{"a":{"input":-1,"output":1}}'), /non-negative/);
  assert.throws(() => validateModelPricing('not-json'), /JSON object/);

  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(0.0025), '$0.0025');
  assert.equal(formatUsd(0.25), '$0.25');
  assert.equal(formatUsd(0.5), '$0.50');
  assert.equal(formatUsd(2.5), '$2.50');
});

test('config and CLI fail closed on invalid --max-cost or unpriced model, and honor JJH_MAX_COST / modelPricing', async () => {
  const ws = tempDir('jjh-cost-cfg-');
  const cfgPath = join(ws, 'config.json');
  try {
    // Invalid --max-cost values exit 2.
    for (const bad of ['0', '-0.5', 'nope']) {
      const cap = captureIo();
      const exit = await main(['run', 'hi', '--provider', 'mock', '--workspace', ws, '--config', 'none', '--max-cost', bad], cap.io);
      assert.equal(exit, 2, `--max-cost ${bad} must exit 2`);
    }

    // Unpriced model with --max-cost fails closed (exit 2).
    const unpricedCap = captureIo();
    const unpricedExit = await main(
      ['run', 'hi', '--provider', 'mock', '--model', 'mystery-unpriced-model', '--workspace', ws, '--config', 'none', '--max-cost', '0.50'],
      unpricedCap.io,
    );
    assert.equal(unpricedExit, 2);
    assert.match(unpricedCap.stderr(), /requires known pricing/i);

    // JJH_MAX_COST env var loads into Config.
    const cfgFromEnv = Config.load({
      workspaceRoot: ws,
      configPath: 'none',
      model: 'gpt-4o-mini',
      env: { JJH_MAX_COST: '0.75' },
    });
    assert.equal(cfgFromEnv.maxCostUsd, 0.75);

    // Setting modelPricing and maxCostUsd via `jjh config set` enables --max-cost on custom models.
    const setPrice = captureIo();
    assert.equal(
      await main(['config', 'set', 'modelPricing', '{"custom-fast":{"input":1,"output":4}}', '--config', cfgPath], setPrice.io),
      0,
    );
    const setCap = captureIo();
    assert.equal(await main(['config', 'set', 'maxCostUsd', '0.50', '--config', cfgPath], setCap.io), 0);

    const scriptPath = join(ws, 'script.json');
    writeFileSync(scriptPath, JSON.stringify([{ kind: 'stream', text: 'ok', usage: { inputTokens: 10_000, outputTokens: 1_000 } }]));
    const runCap = captureIo();
    const exit = await main(
      [
        'run', 'hello', '--provider', 'mock', '--model', 'custom-fast',
        '--script', scriptPath, '--workspace', ws, '--config', cfgPath,
        '--session', join(ws, 's.jsonl'), '--output-format', 'json',
      ],
      runCap.io,
    );
    assert.equal(exit, 0);
    const final = JSON.parse(runCap.stdout().trim());
    assert.equal(final.ok, true);
    assert.equal(final.cost.maxCostUsd, 0.5);
    assert.equal(final.cost.spentUsd, 0.014);
    assert.equal(final.cost.exceeded, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('CLI --max-cost stops before next step, logs budget/exceeded, exits 1, and validates replay', async () => {
  const ws = tempDir('jjh-cost-stop-');
  try {
    const scriptPath = join(ws, 'script.json');
    // gpt-4o: $2.50/1M in, $10/1M out -> 100k in + 10k out = $0.35 (exceeds $0.25 cap).
    writeFileSync(
      scriptPath,
      JSON.stringify([
        {
          kind: 'stream',
          toolCalls: [{ id: 'g1', name: 'fs_glob', argsRaw: JSON.stringify({ pattern: '*' }) }],
          usage: { inputTokens: 100_000, outputTokens: 10_000 },
        },
        { kind: 'stream', text: 'should never be called', usage: { inputTokens: 100_000, outputTokens: 10_000 } },
      ]),
    );
    const sessionPath = join(ws, 'budget.jsonl');
    const cap = captureIo();
    const exit = await main(
      [
        'run', 'inspect workspace', '--provider', 'mock', '--model', 'gpt-4o',
        '--script', scriptPath, '--workspace', ws, '--config', 'none',
        '--session', sessionPath, '--max-cost', '0.25', '--output-format', 'json',
      ],
      cap.io,
    );
    assert.equal(exit, 1);
    const final = JSON.parse(cap.stdout().trim());
    assert.equal(final.ok, false);
    assert.equal(final.stopReason, 'max_cost');
    assert.equal(final.validationOk, true);
    assert.equal(final.cost.spentUsd, 0.35);
    assert.equal(final.cost.maxCostUsd, 0.25);
    assert.equal(final.cost.exceeded, true);

    const entries = readFileSync(sessionPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entries.filter((e) => e.type === 'llm/request').length, 1, 'second LLM call must not fire');
    const exceededEvents = entries.filter((e) => e.type === 'budget/exceeded');
    assert.equal(exceededEvents.length, 1);
    assert.equal(exceededEvents[0].data.spentUsd, 0.35);
    assert.equal(exceededEvents[0].data.maxCostUsd, 0.25);
    assert.equal(validateReplay(entries).ok, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('max_cost triggers jj rollback when rollbackOnVerifyFail is set', { skip: !HAS_JJ }, async () => {
  const repo = tempDir('jjh-cost-rb-');
  const sessionDir = tempDir('jjh-cost-rb-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      model: 'gpt-4o',
      maxCostUsd: 0.2,
      rollbackOnVerifyFail: true,
      configPath: 'none',
      script: [
        {
          kind: 'stream',
          toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'broken\n' }) }],
          usage: { inputTokens: 100_000, outputTokens: 5_000 }, // $0.30 > $0.20
        },
        { kind: 'stream', text: 'never' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      approvalPrompt: async () => 'allow_once',
    });

    const res = await rt.run({ text: 'mutate over budget' });
    assert.equal(res.ok, false);
    assert.equal(res.stopReason, 'max_cost_rolled_back');
    const rollbacks = rt.session.find('jj/rollback');
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].data.reason, 'max_cost');
    assert.equal(rollbacks[0].data.ok, true);
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
    await rt.close();
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('session spend cap carries over across multi-turn and --resume without extra LLM calls once exceeded', async () => {
  const ws = tempDir('jjh-cost-resume-');
  const sessionPath = join(ws, 'session.jsonl');
  try {
    // Turn 1: spends $0.15 (under $0.25 cap).
    const rt1 = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      model: 'gpt-4o',
      maxCostUsd: 0.25,
      configPath: 'none',
      sessionPath,
      seal: false,
      script: [{ kind: 'stream', text: 'turn 1 ok', usage: { inputTokens: 60_000, outputTokens: 0 } }],
    });
    const r1 = await rt1.run({ text: 'first', seal: false });
    assert.equal(r1.ok, true);
    assert.equal(rt1.costSummary().spentUsd, 0.15);
    await rt1.close();

    // Resume Turn 2: spends another $0.15 (total $0.30 >= $0.25) -> stops before step 2.
    const rt2 = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      model: 'gpt-4o',
      maxCostUsd: 0.25,
      configPath: 'none',
      resumePath: sessionPath,
      seal: false,
      script: [
        {
          kind: 'stream',
          toolCalls: [{ id: 'g1', name: 'fs_glob', argsRaw: JSON.stringify({ pattern: '*' }) }],
          usage: { inputTokens: 60_000, outputTokens: 0 },
        },
        { kind: 'stream', text: 'never' },
      ],
    });
    const r2 = await rt2.run({ text: 'second', seal: false });
    assert.equal(r2.ok, false);
    assert.equal(r2.stopReason, 'max_cost');
    assert.equal(rt2.costSummary().spentUsd, 0.3);
    await rt2.close();

    // Resume Turn 3: already over budget -> stops immediately with 0 new llm/request events.
    const rt3 = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      model: 'gpt-4o',
      maxCostUsd: 0.25,
      configPath: 'none',
      resumePath: sessionPath,
      seal: true,
      script: [{ kind: 'stream', text: 'never' }],
    });
    const reqsBefore = rt3.session.find('llm/request').length;
    const r3 = await rt3.run({ text: 'third', seal: true });
    assert.equal(r3.ok, false);
    assert.equal(r3.stopReason, 'max_cost');
    assert.equal(rt3.session.find('llm/request').length, reqsBefore);
    assert.equal(validateReplay(rt3.session.entries()).ok, true);
    await rt3.close();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('parallel task subagents share parent spend cap, stop sibling workers, and persist cost on subagent/end', { skip: !HAS_JJ }, async () => {
  const repo = tempDir('jjh-cost-sub-');
  const sessionDir = tempDir('jjh-cost-sub-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'seed\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    let worker2Ran = false;
    const rt = createRuntime({
      workspaceRoot: repo,
      sessionDir,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      model: 'gpt-4o',
      maxCostUsd: 0.2,
      configPath: 'none',
      script: [
        {
          kind: 'stream',
          toolCalls: [
            {
              id: 't1',
              name: 'task',
              argsRaw: JSON.stringify({
                maxConcurrency: 1,
                tasks: [
                  { name: 'w1', mode: 'readonly', prompt: 'burn budget' },
                  { name: 'w2', mode: 'readonly', prompt: 'should be skipped' },
                ],
              }),
            },
          ],
          usage: { inputTokens: 20_000, outputTokens: 0 }, // $0.05
        },
        { kind: 'stream', text: 'never reached after subagent exceeds cap' },
      ],
      subagentScript: (task) => {
        if (task.name === 'w2') worker2Ran = true;
        return [{ kind: 'stream', text: `${task.name} done`, usage: { inputTokens: 80_000, outputTokens: 0 } }]; // $0.20 -> total $0.25 > $0.20
      },
      sessionPath: join(sessionDir, 'parent.jsonl'),
      approvalPrompt: async () => 'allow_once',
    });

    const res = await rt.run({ text: 'fan out workers' });
    assert.equal(res.ok, false);
    assert.equal(res.stopReason, 'max_cost');
    assert.equal(worker2Ran, false, 'queued worker must not start once shared cap is exceeded');
    assert.equal(rt.session.find('llm/request').length, 1, 'parent must stop before step 2');

    const subEnds = rt.session.find('subagent/end');
    assert.equal(subEnds.length, 2);
    assert.equal(subEnds[0].data.costUsd, 0.2);
    assert.equal(subEnds[1].data.stopReason, 'max_cost');
    assert.equal(subEnds[1].data.costUsd, 0);

    const liveCost = rt.costSummary();
    const persistedCost = sessionCostSummary(rt.session.entries(), {
      defaultModel: 'gpt-4o',
      maxCostUsd: 0.2,
    });
    assert.equal(liveCost.spentUsd, 0.25);
    assert.equal(liveCost.subagentCostUsd, 0.2);
    assert.equal(persistedCost.spentUsd, 0.25);
    assert.equal(persistedCost.subagentCostUsd, 0.2);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
    await rt.close();
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('TUI renders spend cap in status row, logs budget/exceeded, and blocks /model switch to unpriced model', async () => {
  const view = createView();
  ingestEvent(view, { type: 'turn/begin', data: { turn: 1 } });
  ingestEvent(view, { type: 'step/begin', data: { step: 1 } });
  ingestEvent(view, { type: 'cache/usage', data: { inputTokens: 60_000, outputTokens: 1_000, cacheReadTokens: 0 } });
  ingestEvent(view, { type: 'subagent/end', data: { workerId: 'b:w1', name: 'w1', ok: true, costUsd: 0.01 } });
  ingestEvent(view, { type: 'budget/exceeded', data: { spentUsd: 0.0196, maxCostUsd: 0.5 } });

  const screen = renderScreen({
    view,
    width: 120,
    height: 12,
    model: 'gpt-4o-mini',
    contextWindow: 128000,
    maxCostUsd: 0.5,
  });
  const status = plain(screen.lines.at(-1));
  assert.match(status, /\$0\.0196\/\$0\.50/);
  assert.ok(view.blocks.some((b) => b.role === 'error' && /budget exceeded: \$0\.0196 \/ \$0\.50/.test(b.text)));

  // Interactive /model switch to an unpriced model must fail closed when maxCostUsd is active.
  const ws = tempDir('jjh-cost-tui-');
  const sessionDir = tempDir('jjh-cost-tui-sess-');
  try {
    const rt = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      model: 'gpt-4o-mini',
      maxCostUsd: 0.5,
      configPath: 'none',
      sessionPath: join(sessionDir, 'tui.jsonl'),
    });
    const input = new EventEmitter();
    input.isTTY = true;
    input.setRawMode = () => {};
    input.resume = () => {};
    input.pause = () => {};
    input.setEncoding = () => {};
    const chunks = [];
    const output = new EventEmitter();
    output.isTTY = true;
    output.columns = 120;
    output.rows = 20;
    output.write = (s) => chunks.push(s);
    const running = runTui({
      options: { provider: 'mock', model: 'gpt-4o-mini', workspaceRoot: ws },
      io: { stdin: input, stdout: output, process: new EventEmitter() },
      runtime: rt,
    });
    const waitFor = async (fn, ms = 3000) => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error('timeout waiting for TUI output');
    };
    await waitFor(() => chunks.length > 0);
    input.emit('data', '/model unpriced-mystery\r');
    await waitFor(() => plain(chunks.join('')).includes('no known pricing'));
    assert.equal(rt.config.model, 'gpt-4o-mini', 'model must remain unchanged');
    input.emit('data', '/model gpt-4o\r');
    await waitFor(() => plain(chunks.join('')).includes('switched model to mock:gpt-4o'));
    assert.equal(rt.config.model, 'gpt-4o');
    input.emit('data', '/exit\r');
    assert.equal(await running, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});
