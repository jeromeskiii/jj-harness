// Asks the user before project-supplied MCP servers or hooks may start programs.
import { inspectProjectTrust, resolveTrustStorePath } from '../runtime/config.mjs';
import { rememberProjectFiles } from '../runtime/project-trust.mjs';

const MAX_COMMAND_CHARS = 400;
const MAX_COMMANDS = 20;

// The text is attacker-controlled. Escape invisible and direction-changing characters so the
// command shown is the command that runs.
function visible(text) {
  return String(text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (ch) => `\\u{${ch.codePointAt(0).toString(16)}}`);
}

function formatCommand(argv) {
  const text = visible(JSON.stringify(argv));
  const hidden = text.length - MAX_COMMAND_CHARS;
  return hidden > 0 ? `${text.slice(0, MAX_COMMAND_CHARS)} … (${hidden} more characters, read the file)` : text;
}

// Lenient on purpose: strict validation happens only after the user trusts the file.
export function describeProjectFile(file) {
  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return ['(not valid JSON)'];
  }
  const lines = [];
  if (file.name === 'mcp.json') {
    for (const [name, def] of Object.entries(parsed?.mcpServers ?? parsed ?? {})) {
      if (!def || def.disabled === true) continue;
      const args = Array.isArray(def.args) ? def.args : [];
      const env = Object.keys(def.env ?? {});
      lines.push(
        `at startup, MCP server ${visible(name)}: ${formatCommand([def.command, ...args])}` +
          (def.cwd ? ` in ${visible(def.cwd)}` : '') +
          (env.length ? ` with env ${visible(env.join(', '))}` : ''),
      );
    }
  } else {
    for (const [event, list] of Object.entries(parsed?.hooks ?? parsed ?? {})) {
      for (const hook of Array.isArray(list) ? list : []) {
        if (hook && hook.disabled !== true) lines.push(`${visible(event)} hook: ${formatCommand(hook.argv)}`);
      }
    }
  }
  if (lines.length === 0) return ['(no active commands)'];
  return lines.length > MAX_COMMANDS
    ? [...lines.slice(0, MAX_COMMANDS), `… and ${lines.length - MAX_COMMANDS} more, read the file`]
    : lines;
}

// Resolves to the typed answer, '' at end of input, or null on Ctrl+C.
async function ask(io, question) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: io.stdin, output: io.stderr });
  try {
    return await Promise.race([
      rl.question(question),
      new Promise((done) => {
        rl.once('SIGINT', () => done(null));
        rl.once('close', () => done(''));
      }),
    ]);
  } finally {
    rl.close();
  }
}

/** Returns `{ approved }` (file name to digest) for this run, or `{ aborted: true }` on Ctrl+C. */
export async function requestProjectTrust(opts, io) {
  const workspaceRoot = opts.workspace;
  const pending = inspectProjectTrust({
    workspaceRoot,
    configPath: opts.config,
    trustProject: Boolean(opts['trust-project']),
    hooksEnabled: opts['no-hooks'] ? false : undefined,
  }).filter((file) => !file.trusted);
  if (pending.length === 0) return { approved: {} };

  const names = pending.map((file) => `.jjh/${file.name}`).join(', ');
  // A question nobody can see or answer would hang, so unattended runs skip the files instead.
  if (!io.stdin?.isTTY || !io.stderr?.isTTY) {
    io.stderr?.write?.(`note: skipped untrusted project config ${names}; review it, then pass --trust-project to use it\n`);
    return { approved: {} };
  }

  io.stderr.write('This project wants to run programs on your computer:\n');
  for (const file of pending) {
    io.stderr.write(`\n  .jjh/${file.name}${file.changed ? ' (changed since you trusted it)' : ''}\n`);
    for (const line of describeProjectFile(file)) io.stderr.write(`    ${line}\n`);
  }
  const answer = await ask(io, '\nTrust these files? jjh asks again if they change. [y/N]: ');
  if (answer === null) return { aborted: true };
  if (!/^y(es)?$/i.test(answer.trim())) {
    io.stderr.write(`Continuing without ${names}.\n`);
    return { approved: {} };
  }
  const approved = Object.fromEntries(pending.map((file) => [file.name, file.digest]));
  const storePath = resolveTrustStorePath({ workspaceRoot, configPath: opts.config });
  try {
    if (storePath) rememberProjectFiles({ workspaceRoot: workspaceRoot ?? '.', storePath, approved });
  } catch (err) {
    io.stderr.write(`warning: trusted for this run only, could not save to ${storePath}: ${err.message}\n`);
  }
  return { approved };
}
