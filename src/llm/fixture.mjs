// K3: record/replay fixtures. Versioned against prompt template; secrets scrubbed at capture.
import { readFileSync } from 'node:fs';
import { LlmError, LLM_CODES } from './errors.mjs';

export const FIXTURE_VERSION = 1;

export function loadFixture(pathOrText) {
  const text = pathOrText.includes('\n') || pathOrText.startsWith('{')
    ? pathOrText
    : readFileSync(pathOrText, 'utf8');
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  const header = JSON.parse(lines[0]);
  if (header.type !== 'fixture_header') throw new Error('fixture missing fixture_header');
  if (header.fixtureVersion !== FIXTURE_VERSION) throw new Error(`unsupported fixture version ${header.fixtureVersion}`);
  const exchanges = lines.slice(1).map((line) => JSON.parse(line));
  return { header, exchanges };
}

export function serializeFixture(fixture) {
  const lines = [JSON.stringify({ type: 'fixture_header', ...fixture.header })];
  for (const ex of fixture.exchanges) lines.push(JSON.stringify(ex));
  return lines.join('\n') + '\n';
}

export class RecordingLlmAdapter {
  constructor({ inner, redactor = (v) => v, header = {} }) {
    this.inner = inner;
    this.kind = 'record';
    this.redactor = redactor;
    this.header = header;
    this.exchanges = [];
  }

  currentModel() {
    return this.header?.model ?? null;
  }

  async *stream(request) {
    const events = [];
    for await (const raw of this.inner.stream(request)) {
      const ev = this.redactor(raw);
      events.push(ev);
      yield ev;
    }
    this.exchanges.push({
      kind: 'stream',
      requestHash: request.requestHash,
      payloadHash: request.payloadHash,
      events,
    });
  }

  async summarize(request) {
    const summary = await this.inner.summarize(request);
    this.exchanges.push({
      kind: 'summarize',
      requestHash: request?.requestHash,
      summary: this.redactor(summary),
    });
    return summary;
  }

  async repairToolArgs(request) {
    const argsRaw = await this.inner.repairToolArgs(request);
    this.exchanges.push({
      kind: 'repair',
      requestHash: request?.requestHash,
      argsRaw: this.redactor(argsRaw),
    });
    return argsRaw;
  }

  toFixture(extraHeader = {}) {
    return {
      header: {
        fixtureVersion: FIXTURE_VERSION,
        promptTemplateVersion: this.header.promptTemplateVersion,
        model: this.header.model,
        toolsHash: this.header.toolsHash,
        prompt: this.header.prompt === undefined ? undefined : this.redactor(this.header.prompt),
        goal: this.header.goal === undefined ? undefined : this.redactor(this.header.goal),
        recordedAt: this.header.recordedAt,
        ...extraHeader,
      },
      exchanges: this.exchanges,
    };
  }
}

export class ReplayLlmAdapter {
  constructor({ fixture, promptTemplateVersion, toolsHash, assertExhausted = false }) {
    this.kind = 'replay';
    this.fixture = fixture;
    this.cursor = 0;
    this.assertExhausted = assertExhausted;
    if (promptTemplateVersion && fixture.header.promptTemplateVersion !== promptTemplateVersion) {
      throw new LlmError(
        LLM_CODES.FIXTURE_TEMPLATE_MISMATCH,
        `fixture promptTemplateVersion=${fixture.header.promptTemplateVersion} does not match current ${promptTemplateVersion}; regenerate or archive fixtures on template change (K3)`,
      );
    }
    if (toolsHash && fixture.header.toolsHash && fixture.header.toolsHash !== toolsHash) {
      throw new LlmError(
        LLM_CODES.FIXTURE_DERIVATION_MISMATCH,
        `fixture toolsHash=${fixture.header.toolsHash} does not match current tool schemas ${toolsHash}`,
      );
    }
  }

  _next(kind) {
    const ex = this.fixture.exchanges[this.cursor];
    if (!ex) {
      throw new LlmError(LLM_CODES.FIXTURE_EXHAUSTED, `fixture exhausted at exchange ${this.cursor} (wanted ${kind})`);
    }
    if ((ex.kind ?? 'stream') !== kind) {
      throw new LlmError(
        LLM_CODES.FIXTURE_EXHAUSTED,
        `fixture exchange ${this.cursor} is ${ex.kind}, wanted ${kind}`,
      );
    }
    this.cursor++;
    return ex;
  }

  _verify(ex, request) {
    if (ex.requestHash && request?.requestHash && ex.requestHash !== request.requestHash) {
      throw new LlmError(
        LLM_CODES.FIXTURE_DERIVATION_MISMATCH,
        `replay derivation mismatch at exchange ${this.cursor - 1}: fixture=${ex.requestHash} current=${request.requestHash} (messages/prompt/tools changed)`,
      );
    }
    if (ex.payloadHash && request?.payloadHash && ex.payloadHash !== request.payloadHash) {
      throw new LlmError(
        LLM_CODES.FIXTURE_DERIVATION_MISMATCH,
        `replay payload mismatch at exchange ${this.cursor - 1}: fixture=${ex.payloadHash} current=${request.payloadHash}`,
      );
    }
  }

  async *stream(request) {
    const ex = this._next('stream');
    this._verify(ex, request);
    for (const ev of ex.events) yield JSON.parse(JSON.stringify(ev));
  }

  async summarize(request) {
    const ex = this._next('summarize');
    this._verify(ex, request);
    return ex.summary;
  }

  async repairToolArgs(request) {
    const ex = this._next('repair');
    this._verify(ex, request);
    return ex.argsRaw;
  }

  assertDrained() {
    if (this.assertExhausted && this.cursor !== this.fixture.exchanges.length) {
      throw new LlmError(
        LLM_CODES.FIXTURE_EXHAUSTED,
        `fixture had ${this.fixture.exchanges.length - this.cursor} unplayed exchanges`,
      );
    }
  }
}
