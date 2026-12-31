/** Read-only, local MCP exploration of the adjacent jj-harness checkout. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const realRoot = await fs.realpath(root);
const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { version: string };
const builtinPath = path.join(root, 'src/tools/builtin.mjs');
const { createBuiltinTools } = await import(pathToFileURL(builtinPath).href);
const builtins = createBuiltinTools() as Array<{ name: string; description: string; tier: string; mutates?: boolean; parameters: unknown; execute: Function }>;
const hidden = new Set(['node_modules', 'dist', '.git', '.jjh']);
const maxFile = 512 * 1024;
const maxFiles = 2000;
const maxSearchBytes = 8 * 1024 * 1024;

function inside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
async function resolvePath(input: unknown): Promise<string> {
  if (typeof input !== 'string' || !input || path.isAbsolute(input)) throw new Error('Invalid relative path');
  const candidate = path.resolve(realRoot, input);
  if (!inside(realRoot, candidate)) throw new Error('Path refused');
  const real = await fs.realpath(candidate);
  if (!inside(realRoot, real)) throw new Error('Path refused');
  return real;
}
async function readText(file: string): Promise<string> {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > maxFile) throw new Error('Invalid file or file exceeds size limit');
  const data = await fs.readFile(file);
  if (data.includes(0)) throw new Error('Binary file refused');
  return data.toString('utf8');
}
function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value) throw new Error(`Invalid ${key}`);
  return value;
}
function integer(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid integer argument');
  return value;
}
const schemas = [
  { name: 'read_source_file', description: 'Read a source file with optional inclusive line bounds.', properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } }, required: ['path'] },
  { name: 'search_source', description: 'Search source files with bounded results. Regex supports unquantified patterns.', properties: { pattern: { type: 'string' }, regex: { type: 'boolean' }, maxMatches: { type: 'integer' }, extension: { type: 'string' } }, required: ['pattern'] },
  { name: 'list_directory', description: 'List a repository directory without following directory symlinks.', properties: { path: { type: 'string' } }, required: ['path'] },
  { name: 'list_tools', description: 'List built-in tool declarations without executing them.', properties: {}, required: [] },
  { name: 'get_tool_source', description: 'Show a built-in tool declaration and implementation.', properties: { tool: { type: 'string' } }, required: ['tool'] },
  { name: 'get_repository_document', description: 'Read an explicit Markdown or JSON repository document.', properties: { path: { type: 'string' } }, required: ['path'] },
];
const server = new Server({ name: 'jj-harness-explorer', version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: schemas.map(({ name, description, properties, required }) => ({ name, description, inputSchema: { type: 'object' as const, properties, required, additionalProperties: false } })) }));

async function search(args: Record<string, unknown>) {
  const pattern = stringArg(args, 'pattern');
  if (pattern.length > 256) throw new Error('Invalid pattern length');
  if (args.regex !== undefined && typeof args.regex !== 'boolean') throw new Error('Invalid regex');
  // Reject repetition, alternation and groups: matching remains bounded on long lines.
  if (args.regex && /[+*?{}()|\\]/.test(pattern)) throw new Error('Invalid regex: only unquantified patterns are supported');
  const regex = args.regex ? new RegExp(pattern, 'i') : null;
  const limit = integer(args.maxMatches, 50, 200);
  if (args.extension !== undefined && typeof args.extension !== 'string') throw new Error('Invalid extension');
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let visited = 0, bytes = 0, truncated = false;
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) break;
      if (entry.name.startsWith('.') || hidden.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(file); continue; }
      if (!entry.isFile()) continue;
      if (args.extension && !entry.name.endsWith(args.extension as string)) continue;
      if (++visited > maxFiles) { truncated = true; break; }
      const stat = await fs.stat(file);
      if (stat.size > maxFile || bytes + stat.size > maxSearchBytes) { truncated = true; break; }
      bytes += stat.size;
      let content: string;
      try { content = await readText(file); } catch { continue; }
      for (const [i, line] of content.split('\n').entries()) {
        if (regex ? regex.test(line) : line.toLowerCase().includes(pattern.toLowerCase())) {
          if (matches.length === limit) { truncated = true; break; }
          matches.push({ path: path.relative(realRoot, file), line: i + 1, text: line.slice(0, 1000) });
        }
      }
    }
  }
  await walk(path.join(realRoot, 'src'));
  return { matches, truncated };
}
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    let result: unknown;
    switch (params.name) {
      case 'list_tools':
        result = { tools: builtins.map(({ name, description, tier, mutates, parameters }) => ({ name, description, tier, mutates: Boolean(mutates), parameters })) };
        break;
      case 'get_tool_source': {
        const tool = builtins.find((item) => item.name === stringArg(args, 'tool'));
        if (!tool) throw new Error('Tool not found');
        result = { name: tool.name, description: tool.description, tier: tool.tier, parameters: tool.parameters, execute: tool.execute.toString() };
        break;
      }
      case 'read_source_file': {
        const file = await resolvePath(stringArg(args, 'path'));
        if (!inside(path.join(realRoot, 'src'), file)) throw new Error('Source path refused');
        if (path.relative(realRoot, file).split(path.sep).some((part) => part.startsWith('.') || hidden.has(part))) throw new Error('Source path refused');
        const content = await readText(file);
        const start = integer(args.startLine, 1, 10000000);
        const end = integer(args.endLine, 10000000, 10000000);
        if (end < start) throw new Error('Invalid line range');
        result = { content: args.startLine === undefined && args.endLine === undefined ? content : content.split('\n').slice(start - 1, end).join('\n') };
        break;
      }
      case 'get_repository_document': {
        const requested = stringArg(args, 'path');
        if (!/\.(md|json)$/i.test(requested) || requested.split(/[\\/]/).some((part) => part.startsWith('.'))) throw new Error('Invalid document');
        const file = await resolvePath(requested);
        if (path.relative(realRoot, file).split(path.sep).some((part) => part.startsWith('.') || hidden.has(part))) throw new Error('Document refused');
        result = { content: await readText(file) };
        break;
      }
      case 'list_directory': {
        const dir = await resolvePath(stringArg(args, 'path'));
        if (path.relative(realRoot, dir).split(path.sep).some((part) => hidden.has(part))) throw new Error('Directory refused');
        const entries = await fs.readdir(dir, { withFileTypes: true });
        if (entries.length > maxFiles) throw new Error('Directory exceeds size limit');
        result = { entries: entries.filter((entry) => !hidden.has(entry.name)).map((entry) => ({ name: entry.name, type: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : 'file' })) };
        break;
      }
      case 'search_source': result = await search(args); break;
      default: throw new Error('Unknown tool');
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : 'request failed'}` }] };
  }
});
await server.connect(new StdioServerTransport());
