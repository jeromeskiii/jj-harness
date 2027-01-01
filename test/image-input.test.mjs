import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './tmp-helper.mjs';
import {
  AttachmentError,
  loadImageAttachment,
  loadImageAttachments,
  sniffImageMime,
  tryLoadLoneImagePath,
} from '../src/runtime/attachments.mjs';
import { deriveV1, validateReplay } from '../src/session/derive.mjs';
import { SessionLog } from '../src/session/log.mjs';
import { toOpenAiMessages } from '../src/llm/adapters/openai.mjs';
import { toAnthropicMessages } from '../src/llm/adapters/anthropic.mjs';
import { CompactionSubsystem } from '../src/runtime/compaction.mjs';
import { deriveMessages } from '../src/session/derive.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { main } from '../src/cli/main.mjs';
import { createView, ingestEvent } from '../src/cli/tui.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function writePng(dir, name = 'shot.png') {
  const path = join(dir, name);
  writeFileSync(path, PNG_1X1);
  return path;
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
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
  };
}

test('image loader sniffs png/jpeg/gif/webp and rejects other files', () => {
  const dir = makeTempDir('jjh-image-load-');
  const png = writePng(dir);
  const loaded = loadImageAttachment(png);
  assert.equal(loaded.mime, 'image/png');
  assert.equal(loaded.bytes, PNG_1X1.length);
  assert.equal(loaded.data, PNG_1X1.toString('base64'));
  assert.equal(sniffImageMime(PNG_1X1), 'image/png');
  assert.equal(tryLoadLoneImagePath(png)?.mime, 'image/png');
  assert.equal(tryLoadLoneImagePath('not an image'), null);

  const txt = join(dir, 'notes.txt');
  writeFileSync(txt, 'hello');
  assert.throws(() => loadImageAttachment(txt), (err) => err instanceof AttachmentError && err.code === 'IMAGE_UNSUPPORTED');
  assert.throws(() => loadImageAttachment(join(dir, 'missing.png')), (err) => err.code === 'IMAGE_NOT_FOUND');
  assert.throws(() => loadImageAttachments([png, png, png, png, png]), (err) => err.code === 'IMAGE_LIMIT');
});

test('deriveV1 keeps user text and attachment metadata for replay fingerprints', () => {
  const log = SessionLog.create({ path: null, workspaceRoot: '/tmp', model: 'mock' });
  log.append('system', { text: 'sys' });
  log.append('user/input', {
    text: 'what is wrong?',
    attachments: [{ name: 'shot.png', mime: 'image/png', sha256: 'abc', bytes: 12, data: 'AAAA' }],
  });
  const messages = deriveV1(log.entries());
  assert.equal(messages[1].role, 'user');
  assert.equal(messages[1].content, 'what is wrong?');
  assert.deepEqual(messages[1].attachments, [
    { name: 'shot.png', mime: 'image/png', sha256: 'abc', bytes: 12, data: 'AAAA' },
  ]);
});

test('OpenAI and Anthropic adapters emit multimodal user content for attachments', () => {
  const messages = [
    {
      role: 'user',
      content: 'describe this',
      attachments: [{ mime: 'image/png', sha256: 'abc', bytes: 4, data: 'AAAA' }],
    },
  ];
  assert.deepEqual(toOpenAiMessages(messages), [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
  ]);
  assert.deepEqual(toAnthropicMessages(messages).messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    },
  ]);

  const omitted = [
    {
      role: 'user',
      content: 'later',
      attachments: [{ mime: 'image/png', sha256: 'abc', bytes: 4, omitted: true }],
    },
  ];
  assert.match(toOpenAiMessages(omitted)[0].content[0].text, /image omitted image\/png sha256:abc/);
  assert.equal(toOpenAiMessages(omitted)[0].content.length, 2);
});

test('runtime persists image attachments on user/input and replay stays valid', async () => {
  const dir = makeTempDir('jjh-image-runtime-');
  const png = writePng(dir);
  const attachment = loadImageAttachment(png);
  const runtime = createRuntime({
    workspaceRoot: dir,
    sessionPath: join(dir, 'session.jsonl'),
    provider: 'mock',
    script: [{ kind: 'stream', text: 'looks fine' }],
    permissionMode: 'plan',
  });
  const result = await runtime.run({ text: 'review screenshot', attachments: [attachment] });
  assert.equal(result.ok, true);
  const event = runtime.session.find('user/input')[0];
  assert.equal(event.data.text, 'review screenshot');
  assert.equal(event.data.attachments[0].sha256, attachment.sha256);
  assert.equal(event.data.attachments[0].data, attachment.data);
  const derived = deriveMessages(runtime.session.entries()).find((m) => m.role === 'user' && m.attachments);
  assert.equal(derived.attachments[0].mime, 'image/png');
  assert.equal(validateReplay(runtime.session.entries()).ok, true);
  await runtime.close?.();
});

test('CLI --image attaches a screenshot to a mock run and rejects a non-image', async () => {
  const dir = makeTempDir('jjh-image-cli-');
  const png = writePng(dir);
  const session = join(dir, 'session.jsonl');
  const cap = captureIo();
  const exit = await main(
    ['run', 'what is in this screenshot?', '--image', png, '--provider', 'mock', '--workspace', dir, '--session', session],
    cap.io,
  );
  assert.equal(exit, 0, cap.stderrText());
  const log = SessionLog.open({ path: session });
  assert.equal(log.find('user/input')[0].data.attachments[0].mime, 'image/png');
  assert.equal(validateReplay(log.entries()).ok, true);

  const bad = join(dir, 'notes.txt');
  writeFileSync(bad, 'nope');
  const badCap = captureIo();
  const badExit = await main(
    ['run', 'nope', '--image', bad, '--provider', 'mock', '--workspace', dir, '--session', join(dir, 'bad.jsonl')],
    badCap.io,
  );
  assert.equal(badExit, 2);
  assert.match(badCap.stderrText() + badCap.stdoutText(), /unsupported image type/);
});

test('microcompact omits old image payloads and keeps recent ones', () => {
  const log = SessionLog.create({ path: null, workspaceRoot: '/tmp', model: 'mock' });
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', {
    text: 'first',
    attachments: [{ mime: 'image/png', sha256: 'old', bytes: 4, data: 'AAAA' }],
  });
  log.append('llm/stream', { assistant: { text: 'one' } });
  log.append('user/input', {
    text: 'second',
    attachments: [{ mime: 'image/png', sha256: 'new', bytes: 4, data: 'BBBB' }],
  });
  log.append('llm/stream', { assistant: { text: 'two' } });
  const messages = deriveMessages(log.entries());
  const sub = new CompactionSubsystem({
    config: { contextWindow: 1, compactionMargin: 0, recentTurns: 1 },
    session: log,
    llm: {},
  });
  const res = sub.microcompact({ messages, trigger: 'threshold', turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  const users = res.postMessages.filter((m) => m.role === 'user');
  assert.equal(users[0].attachments[0].omitted, true);
  assert.equal(users[0].attachments[0].data, undefined);
  assert.equal(users[1].attachments[0].data, 'BBBB');
  assert.equal(validateReplay(log.entries()).ok, true);
});

test('TUI user blocks list attached images without dumping base64', () => {
  const view = createView();
  ingestEvent(view, {
    type: 'user/input',
    data: {
      text: 'see this',
      attachments: [{ name: 'shot.png', mime: 'image/png', bytes: 2048, data: 'AAAA' }],
    },
  });
  assert.equal(view.blocks[0].role, 'user');
  assert.match(view.blocks[0].text, /see this/);
  assert.match(view.blocks[0].text, /\[image shot\.png image\/png 2KB\]/);
  assert.doesNotMatch(view.blocks[0].text, /AAAA/);
});
