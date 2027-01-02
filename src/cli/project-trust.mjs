// Asks the user before project-supplied MCP servers or hooks may start programs.
import {
  inspectProjectTrust,
  parseWorkspaceHooks,
  parseWorkspaceMcpServers,
  resolveTrustStorePath,
} from '../runtime/config.mjs';
import { rememberProjectFiles } from '../runtime/project-trust.mjs';

const MAX_COMMAND_CHARS = 400;
const MAX_COMMANDS = 20;

// The text is attacker-controlled. Escape invisible and direction-changing characters so the
// command shown is the command that runs.
function visible(text) {
  return String(text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (ch) => `\\u{${ch.codePointAt(0).toString(16)}}`);
}

const quoted = (value) => visible(JSON.stringify(value));

// Built from the loader's own parsers: a separate reading of the file could hide what runs.
// Nothing is shortened, because approval covers everything in the file.
export function describeProjectFile(file) {
  const lines = [];
  try {
    if (file.name === 'mcp.json') {
      for (const [name, def] of Object.entries(parseWorkspaceMcpServers(file))) {
        if (def.disabled) continue;
        lines.push(
          `at startup, MCP server ${visible(name)}: ${quoted([def.command, ...(def.args ?? [])])}` +
            (def.cwd ? ` in ${quoted(def.cwd)}` : ''),
        );
        for (const [key, value] of Object.entries(def.env ?? {})) lines.push(`  env ${quoted(key)}=${quoted(value)}`);
      }
    } else {
      for (const [event, hooks] of Object.entries(parseWorkspaceHooks(file))) {
        for (const hook of hooks) {
          if (!hook.disabled) lines.push(`${event} hook: ${quoted(hook.argv)}`);
        }
      }
    }
  } catch (err) {
    return [`(invalid file, jjh will refuse to load it: ${visible(err.message)})`];
  }
  return lines.length > 0 ? lines : ['(no active commands)'];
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
