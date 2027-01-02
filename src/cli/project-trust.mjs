// Asks the user before project-supplied MCP servers, hooks or check scripts may start programs.
import {
  inspectProjectTrust,
  parseWorkspaceHooks,
  parseWorkspaceMcpServers,
  resolveTrustStorePath,
} from '../runtime/config.mjs';
import { rememberProjectFiles } from '../runtime/project-trust.mjs';
import { graphemes, graphemeWidth } from './ui/ansi.mjs';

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
    if (file.name === 'verify') {
      const { argv, scripts, npmrc } = JSON.parse(file.raw);
      lines.push(`after an edit: ${quoted(argv)}`);
      for (const [key, command] of scripts ?? []) lines.push(`  script ${quoted(key)}=${quoted(command)}`);
      if (npmrc) lines.push(`  .npmrc=${quoted(npmrc)}`);
      if (!scripts) lines.push("  uses this project's own copy of TypeScript");
    } else if (file.name === 'mcp.json') {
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

// Splits lines into terminal rows, so a page never holds more than fits on screen.
export function toRows(lines, columns) {
  const rows = [];
  for (const line of lines) {
    let row = '';
    let used = 0;
    for (const ch of graphemes(line)) {
      const width = graphemeWidth(ch);
      if (used + width > columns && row) {
        rows.push(row);
        row = '';
        used = 0;
      }
      row += ch;
      used += width;
    }
    rows.push(row);
  }
  return rows;
}

// A long listing would scroll off screen before the question, so it is shown one page at a time.
// Returns 'shown', 'declined' or 'aborted'.
async function showPaged(io, lines) {
  // One column spare avoids the terminal's own wrap; three rows are left for the prompt.
  const columns = Math.max(20, (io.stderr.columns || 80) - 1);
  const height = Math.max(5, (io.stderr.rows || 24) - 3);
  const rows = toRows(lines, columns);
  const pages = Math.ceil(rows.length / height);
  for (let page = 0; page < pages; page += 1) {
    io.stderr.write(`${rows.slice(page * height, (page + 1) * height).join('\n')}\n`);
    if (page === pages - 1) break;
    const answer = await ask(io, `-- page ${page + 1} of ${pages}: Enter for more, q to decline -- `);
    if (answer === null) return 'aborted';
    if (answer.trim() !== '') return 'declined';
  }
  return 'shown';
}

/** Returns `{ approved }` (file name to digest) for this run, or `{ aborted: true }` on Ctrl+C. */
export async function requestProjectTrust(opts, io) {
  const workspaceRoot = opts.workspace;
  const pending = inspectProjectTrust({
    workspaceRoot,
    configPath: opts.config,
    trustProject: Boolean(opts['trust-project']),
    hooksEnabled: opts['no-hooks'] ? false : undefined,
    verifyArgv: opts['verify-argv'] ?? opts.verifyArgv,
  }).filter((file) => !file.trusted);
  if (pending.length === 0) return { approved: {} };

  const names = pending.map((file) => file.label).join(', ');
  // A question nobody can see or answer would hang, so unattended runs skip the files instead.
  if (!io.stdin?.isTTY || !io.stderr?.isTTY) {
    io.stderr?.write?.(`note: skipped untrusted project config ${names}; review it, then pass --trust-project to use it\n`);
    return { approved: {} };
  }

  const listing = ['This project wants to run programs on your computer:'];
  for (const file of pending) {
    listing.push('', `  ${file.label}${file.changed ? ' (changed since you trusted it)' : ''}`);
    for (const line of describeProjectFile(file)) listing.push(`    ${line}`);
  }
  const shown = await showPaged(io, listing);
  if (shown === 'aborted') return { aborted: true };
  const answer =
    shown === 'declined' ? '' : await ask(io, '\nTrust these? jjh asks again if they change. [y/N]: ');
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
