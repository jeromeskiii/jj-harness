---
name: chonkie
description: Use Chonkie (Python 3.10+, v1.6.8) for fast, lightweight text chunking in RAG pipelines. Covers all 11 chunkers (token, fast, sentence, recursive, semantic, late, code, neural, slumber, table, teraflopai), the Pipeline API for chaining fetch/chef -> chunk -> refine -> handshake/porter workflows, tokenizers and custom token counters, embeddings and LLM genies, vector-DB handshakes, and the REST API server. Use when splitting documents, code, markdown, or tables for embeddings, building ingestion pipelines, choosing a chunking strategy, or ingesting chunks into a vector database.
---

# Chonkie — Fast, Lightweight Text Chunking for RAG

Chonkie is a Python library (v1.6.8) for splitting text into retrieval-friendly chunks. Core install is light (`pip install chonkie`); optional features ship as extras so only what you need gets installed.

## Install

```bash
pip install chonkie                 # core: Token/Fast/Sentence/Recursive chunkers, overlap refinery, JSON porter
uv pip install chonkie              # faster resolver
pip install "chonkie[semantic]"     # SemanticChunker + model2vec embeddings
pip install "chonkie[code]"         # CodeChunker (tree-sitter)
pip install "chonkie[openai]"       # OpenAI embeddings/genie
pip install "chonkie[qdrant,chroma]" # vector-DB handshakes
pip install "chonkie[all]"          # everything (not recommended for production)
```

Python 3.14 notes: default tokenizer backend `tokie` must be `>=0.1.2` (normal install resolves it); the `catsu` extra (multi-provider embeddings) has no 3.14 wheel and needs `PYO3_USE_ABI3_FORWARD_COMPATIBILITY=1 pip install "chonkie[all]"` plus a Rust toolchain.

## Basic Usage

```python
from chonkie import RecursiveChunker

chunker = RecursiveChunker()
chunks = chunker("Chonkie is the goodest boi! My favorite chunking hippo hehe.")

for chunk in chunks:
    print(chunk.text, chunk.token_count)
```

Custom token counting: any callable `str -> int` works, e.g. `RecursiveChunker(tokenizer=lambda text: len(text))`.

## Pipeline API

```python
from chonkie import Pipeline

pipe = (
    Pipeline()
    .chunk_with("recursive", tokenizer="gpt2", chunk_size=2048, recipe="markdown")
    .chunk_with("semantic", chunk_size=512)
    .refine_with("overlap", context_size=128)
    .refine_with("embeddings", embedding_model="sentence-transformers/all-MiniLM-L6-v2")
)

doc = pipe.run(texts="Chonkie is the goodest boi!")
for chunk in doc.chunks:
    print(chunk.text)

# async throughput
import asyncio

async def main():
    doc = await pipe.arun(texts="Chonkie runs fast!")
    print(len(doc.chunks))

asyncio.run(main())
```

## Chunkers

| Class | Alias | Behavior |
|---|---|---|
| `TokenChunker` | `token` | Fixed-size token chunks. |
| `FastChunker` | `fast` | SIMD-accelerated byte-based chunking (default install). |
| `SentenceChunker` | `sentence` | Splits on sentence boundaries. |
| `RecursiveChunker` | `recursive` | Hierarchical splitting with customizable rules/recipes. |
| `SemanticChunker` | `semantic` | Splits by semantic similarity (`chonkie[semantic]`). |
| `LateChunker` | `late` | Embeds first, then splits for better chunk embeddings. |
| `CodeChunker` | `code` | Structurally meaningful code splits (`chonkie[code]`). |
| `NeuralChunker` | `neural` | Neural-model splitting (`chonkie[neural]`). |
| `SlumberChunker` | `slumber` | LLM-driven "agentic" chunking. |
| `TableChunker` | `table` | Splits markdown tables by rows or character count. |
| `TeraflopAIChunker` | `teraflopai` | TeraflopAI Segmentation API (`chonkie[teraflopai]`). |

## Ecosystem Components

- **Chefs / fetchers:** `TextChef`, `MarkdownChef`, `TableChef` (`chonkie[table]`), `MistralOCR` (`chonkie[mistral]`), `FileFetcher`.
- **Refineries:** `OverlapRefinery` (`overlap`, default), `EmbeddingsRefinery` (`embeddings`, `chonkie[semantic]`).
- **Porters:** `JSONPorter` (`json`), `DatasetsPorter` (`datasets`).
- **Handshakes (vector DBs):** `ChromaHandshake`, `ElasticHandshake`, `MongoDBHandshake`, `PgvectorHandshake`, `PineconeHandshake`, `QdrantHandshake`, `TurbopufferHandshake`, `WeaviateHandshake`, `LanceDBHandshake`, `MilvusHandshake`.
- **Tokenizers:** `character`, `word`, `byte`, Hugging Face `tokenizers`, `tiktoken`, `transformers` (via `AutoTokenizer`), or a custom callable.
- **Embeddings:** `AutoEmbeddings` plus provider classes for model2vec, sentence-transformers, OpenAI/Azure, Cohere, Gemini, Jina, VoyageAI, LiteLLM, Catsu and more.
- **LLM genies:** `OpenAIGenie`, `AzureOpenAIGenie`, `GeminiGenie`, `GroqGenie`, `CerebrasGenie` (`OpenAIGenie` also works with OpenAI-compatible base URLs).
- **Utilities:** `Hubbie` (`chonkie[hub]`), `Visualizer` (`chonkie[viz]`).

## REST API Server

```bash
pip install "chonkie[api,semantic,code,catsu]"
chonkie serve                       # or: chonkie serve --port 3000 --reload --log-level debug
```

The server exposes endpoints for chunkers, refineries, and stored pipelines (`/v1/pipelines`, interactive docs at `/docs`). Docker: `docker compose up`.

## Selection Guidance

- Need a fast default: `RecursiveChunker` for prose/markdown, `TokenChunker` for fixed budgets, `FastChunker` for high-throughput byte chunks.
- Handwriting/quality matters: `SemanticChunker` or `LateChunker` (needs embedding models); LLM boundary detection: `SlumberChunker`.
- Source code: `CodeChunker`. Markdown tables: `TableChunker`.
- Chain stages with `Pipeline` rather than manual glue; choose chunk_size in tokens of the selected tokenizer, not characters, unless using a character tokenizer.
- Optional extras are required per component; installing base `chonkie` and importing an extra-dependent chunker will fail until its extra is installed.
