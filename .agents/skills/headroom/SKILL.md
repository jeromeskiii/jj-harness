---
name: headroom
description: Use Headroom (headroom-ai, v0.37.0) to compress prompts, tool outputs, logs, RAG chunks, files, and conversation history before they reach an LLM. Covers inline Python/TypeScript compress() SDK, local `headroom proxy`, `headroom wrap <agent>` integration, MCP tools (headroom_compress/retrieve/stats), CCR reversible retrieval, `headroom learn`, output-token reduction, and routing jjh through `--headroom-url`. Use when asked to cut context tokens, compress agent payloads, set up a context-compression proxy, or integrate Headroom with a coding agent.
---

# Headroom — Context Compression for AI Agents

Headroom (`headroom-ai` 0.37.0) compresses everything an agent reads — tool outputs, logs, RAG chunks, files, conversation history — before it reaches the LLM, locally (no prompt/file content leaves the machine for compression). It is the compression layer, not an LLM.

## Install

```bash
uv tool install --python 3.13 "headroom-ai[all]"   # CLI in a self-contained env
pip install "headroom-ai[all]"                     # Python package; ships `headroom` CLI
npm install headroom-ai                            # TypeScript SDK only — no CLI
pip install "headroom-ai[proxy]"                   # proxy-only extra (used in some guides)
```

## Modes

| Mode | Command | Use |
|---|---|---|
| Proxy | `headroom proxy --port 8787` | Drop-in HTTP proxy; zero code changes; any OpenAI-compatible client |
| Agent wrap | `headroom wrap claude` (also codex, grok, cursor, aider, copilot, opencode, cline, continue, goose, openhands, openclaw, vscode-claude, …) | Starts proxy + configures/launches agent; undo with `headroom unwrap <tool>` |
| Inline library (Python) | `from headroom import compress` | Compress messages directly in your app |
| Inline library (TS) | `npm install headroom-ai` | TS SDK only; no CLI |
| MCP | `headroom mcp install` / `headroom mcp serve` | Tools `headroom_compress`, `headroom_retrieve`, `headroom_stats` |
| Deployment | `headroom deploy` | Turnkey local deploy + agent config |

### Python inline example

```python
from headroom import compress
from openai import OpenAI

messages = [{"role": "user", "content": "Analyze these results"}]
result = compress(messages, model="gpt-4o")

client = OpenAI()
response = client.chat.completions.create(model="gpt-4o", messages=result.messages)
print(f"Saved {result.tokens_saved} tokens ({result.compression_ratio:.0%})")
```

### Using Headroom with jj-harness (jjh)

jjh supports an optional Headroom proxy via `--headroom-url` / `JJH_HEADROOM_URL` (non-`/v1` URLs get `/v1` appended except for Anthropic):

```bash
headroom proxy --port 8787 &
node src/cli/main.mjs run "Summarize README.md" --provider openai --headroom-url http://127.0.0.1:8787 --workspace . --yes
```

## How It Works

- **ContentRouter** detects content type and routes to:
  - **SmartCrusher** (JSON)
  - **CodeCompressor** (AST/source code)
  - **Kompress-v2-base** (prose/text, HF model)
- **CacheAligner** flags volatile content that would break provider KV-cache prefixes (never rewrites prompts).
- **CCR (reversible)** caches originals locally; the model can call `headroom_retrieve` to get full text when needed.

## CLI Commands

```bash
headroom doctor              # health check — confirms routing works
headroom perf                # latency/savings checks
headroom dashboard           # live savings (proxy must be running)
headroom savings             # savings against your own traffic
headroom output-savings      # estimated output-token reduction with CI
headroom learn --verbosity             # dry-run: learn terseness from past sessions
headroom learn --verbosity --apply     # apply; proxy picks it up
```

## Output Token Reduction (optional)

- Enabled via `HEADROOM_OUTPUT_SHAPER=1` (off by default); includes verbosity steering and effort routing for Anthropic `/v1/messages` and OpenAI-compatible `/v1/chat/completions` and `/v1/responses`.
- Output savings are estimates (counterfactual); use `HEADROOM_OUTPUT_HOLDOUT=0.1` for a measured holdout number.
- A proxy reused by `headroom wrap` snapshots env at launch; `wrap` hot-syncs runtime settings over `POST /admin/runtime-env`.

## Practical Guidance

- Real savings depend on payload repeatability: benchmarks show ~21% (code search) to ~57% (SRE incident logs); repeated JSON/log lines can exceed 90%, while prose compresses little. Measure with `headroom savings` on real traffic.
- Compression is local and sub-millisecond; `headroom wrap` also installs/uses Serena for code navigation unless `--code-memory none` is passed.
- Prefer `headroom proxy` + `--headroom-url` when integrating with jjh rather than wrapping the agent; use `headroom unwrap <tool>` to undo durable wrapping config.
- Never claim exact token savings without measuring; report estimates as estimates.
