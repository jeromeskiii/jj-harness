// Asks the user before project-supplied MCP servers, hooks or check scripts may start programs.
import {
  inspectProjectTrust,
  loadUserConfig,
  parseWorkspaceHooks,
  parseWorkspaceMcpServers,
  resolveTrustStorePath,
} from '../runtime/config.mjs';
import { rememberProjectFiles } from '../runtime/project-trust.mjs';
import { HOOK_PLACEHOLDER } from '../runtime/user-hooks.mjs';

// The text is attacker-controlled. Only plain ASCII is printed as is: other characters can be
// invisible, look like a different name, or take more columns than expected and scroll lines away.
function visible(text) {
  return String(text).replace(/[^\x20-\x7e]/gu, (ch) => `\\u{${ch.codePointAt(0).toString(16)}}`);
}

const quoted = (value) => visible(JSON.stringify(value));

function describeHook(event, hook) {
  const placeholders = [...new Set(hook.argv.join(' ').match(HOOK_PLACEHOLDER) ?? [])];
  const notes = [
    hook.tools && `only for tools ${quoted(hook.tools)}`,
    hook.paths && `only for paths ${quoted(hook.paths)}`,
    placeholders.length > 0 && `jjh replaces ${placeholders.join(', ')} when it runs`,
    hook.injectOutput && 'its output is sent to the model',
  ].filter(Boolean);
  return [`${event} hook: ${quoted(hook.argv)}`, ...notes.map((note) => `  ${note}`)];
}

function describeServer(name, def, overrides) {
  if (def.disabled) return overrides ? [`turns off your own MCP server ${visible(name)}`] : [];
  return [
    `at startup, MCP server ${visible(name)}: ${quoted([def.command, ...(def.args ?? [])])}` +
      (def.cwd ? ` in ${quoted(def.cwd)}` : ''),
    ...(overrides ? ['  replaces your own MCP server with this name'] : []),
    ...Object.entries(def.env ?? {}).map(([key, value]) => `  env ${quoted(key)}=${quoted(value)}`),
  ];
}

// Hides only values that npm cannot use to start a program. Names must match exactly: npm ends a
// name at `#` or `;`, so a loose match on `script-shell#key=./x` would hide the program that runs.
// Login details in a URL stay visible if anything in them could end the host name early, so the
// host shown is always the host used.
function maskSecret(line) {
  return line
    .replace(/^(\s*(?:\/\/[^\s=#;"']*:)?(?:_auth|_authToken|_password|key)\s*=).*$/s, '$1<hidden>')
    .replace(
      /^(\s*(?:(?:@[^\s=#;"']+:)?registry|proxy|https?-proxy)\s*=\s*["']?\w+:\/\/)(?:(?!\$\{)[^\s/?#;\\])*@/,
      '$1<hidden>@',
    );
}

// Comment lines are left out: npm ignores them, and they can hold old tokens.
function describeNpmSettings([name, text]) {
  return text
    .split(/[\r\n]+/)
    .filter((line) => !/^\s*(?:[;#]|$)/.test(line))
    .map((line) => `  ${visible(name)} ${quoted(maskSecret(line))}`);
}

function describeVerify(file) {
  const { argv, scripts, npmrc = [] } = JSON.parse(file.raw);
  return [
    `after an edit: ${quoted(argv)}`,
    ...(scripts ?? []).map(([key, command]) => `  script ${quoted(key)}=${quoted(command)}`),
    ...npmrc.flatMap(describeNpmSettings),
    ...(scripts ? [] : ["  uses this project's own copy of TypeScript"]),
  ];
}

// Built from the loader's own parsers: a separate reading of the file could hide what runs.
// Nothing is shortened, because approval covers everything in the file.
export function describeProjectFile(file, { userServers = {} } = {}) {
  let lines;
  try {
    if (file.name === 'verify') {
      lines = describeVerify(file);
    } else if (file.name === 'mcp.json') {
      lines = Object.entries(parseWorkspaceMcpServers(file)).flatMap(([name, def]) =>
        describeServer(name, def, Object.hasOwn(userServers, name)),
      );
    } else {
      lines = Object.entries(parseWorkspaceHooks(file)).flatMap(([event, hooks]) =>
        hooks.filter((hook) => !hook.disabled).flatMap((hook) => describeHook(event, hook)),
      );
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

// Splits lines into terminal rows, so a page never holds more than fits on screen. Listing text
// is plain ASCII, so one character is one column.
export function toRows(lines, columns) {
  return lines.flatMap((line) => {
    const rows = [];
    for (let at = 0; at === 0 || at < line.length; at += columns) rows.push(line.slice(at, at + columns));
    return rows;
  });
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

  const userServers = loadUserConfig({ configPath: opts.config }).mcpServers;
  const listing = ['This project wants to run programs on your computer:'];
  for (const file of pending) {
    listing.push('', `  ${file.label}${file.changed ? ' (changed since you trusted it)' : ''}`);
    for (const line of describeProjectFile(file, { userServers })) listing.push(`    ${line}`);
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
