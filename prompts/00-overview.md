# jj-harness prompt index

These prompts adapt the original build-out collection to the existing jj-harness repository. Pick the prompt that fits the requested work; these are independent starting points, not a requirement to implement every subsystem. Each prompt instructs the agent to inspect current code before making a change. Repository and user instructions take precedence.

| # | Prompt |
|---|---|
| 01 | [Environment and baseline](01-environment-and-baseline.md) |
| 02 | [Runtime composition and boundaries](02-runtime-composition.md) |
| 03 | [Build and packaging assessment](03-build-and-packaging.md) |
| 04 | [Local MCP adapter](04-mcp-adapter.md) |
| 05 | [Provider configuration and secrets](05-provider-configuration.md) |
| 06 | [Headless CLI and chat](06-cli-interaction.md) |
| 07 | [Tool registry and permissions](07-tool-system.md) |
| 08 | [CLI command surface](08-cli-commands.md) |
| 09 | [Agent loop and provider seam](09-agent-loop-and-providers.md) |
| 10 | [Context, compaction, and prompt stability](10-context-and-prompts.md) |
| 11 | [MCP explorer safety](11-mcp-explorer-safety.md) |
| 12 | [Session logs and retention](12-session-and-retention.md) |
| 13 | [Jujutsu workspace integration](13-jj-workspaces.md) |
| 14 | [Offline development workflows](14-development-workflows.md) |
| 15 | [Release readiness assessment](15-release-validation.md) |
| 16 | [Full test and import gates](16-testing.md) |

## Use

1. Open a session in `/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness` and paste the selected prompt.
2. Describe the specific behavior or defect to investigate; do not assume an audit found a defect.
3. Use disposable workspaces and mock or replay providers for offline verification. Live requests, release artifacts, dependencies, and deployment require the relevant authorization.
4. MCP tests require the adapter to be compiled first and its existing dependencies to be installed. See `mcp-server/README.md`.

The original sibling `prompts/` collection targets another project and remains unchanged. It is not an instruction source for this repository.
