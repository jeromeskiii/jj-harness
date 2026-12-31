#!/usr/bin/env node
// Minimal newline-delimited JSON-RPC MCP server used by the MCP client tests.
import readline from 'node:readline';

const tools = [
  {
    name: 'echo',
    description: 'Echo a message back',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'env',
    description: 'Return TEST_MCP_VAR from the server environment',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'mutate',
    description: 'Pretend to mutate something (process tier)',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  },
  {
    name: 'fail',
    description: 'Return an isError tool result',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'slow',
    description: 'Wait forever (for timeout/abort tests)',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'die',
    description: 'Exit the server process abruptly',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'tools/list') {
    // Two pages to exercise cursor pagination.
    if (!params.cursor) send({ jsonrpc: '2.0', id, result: { tools: tools.slice(0, 3), nextCursor: 'page2' } });
    else send({ jsonrpc: '2.0', id, result: { tools: tools.slice(3) } });
    return;
  }
  if (method === 'tools/call') {
    const { name, arguments: args = {} } = params;
    if (name === 'echo') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `echo:${args.message}` }] } });
    } else if (name === 'env') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: process.env.TEST_MCP_VAR ?? 'unset' }] } });
    } else if (name === 'mutate') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `mutated:${args.value ?? ''}` }] } });
    } else if (name === 'fail') {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } });
    } else if (name === 'slow') {
      // Never respond.
    } else if (name === 'die') {
      process.exit(5);
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown tool ${name}` } });
    }
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
