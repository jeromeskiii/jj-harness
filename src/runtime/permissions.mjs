// P1: Permission and approval policy object. Tiering, session-scoped grants persisted as events,
// failure default = deny. Used by exactly one beforeTool gate.
import { posix as posixPath } from 'node:path';
import { hashValue } from '../session/canonical.mjs';
import { isCommandAllowed } from './process-local.mjs';

function normPath(p) {
  const posix = String(p ?? '').replace(/\\/g, '/');
  const normalized = posixPath.normalize(posix).replace(/^\.\//, '').replace(/\/$/, '');
  return normalized === '.' ? '' : normalized;
}

// A path that still starts with ".." after normalization leaves the workspace; no grant covers it.
function escapesRoot(p) {
  return p === '..' || p.startsWith('../');
}

export const DEFAULT_PROMPT = async () => 'deny';

export class PermissionPolicy {
  constructor({ session, config, prompt = DEFAULT_PROMPT }) {
    this.session = session;
    this.config = config;
    this.prompt = prompt;
  }

  _grants() {
    const toolGrants = new Set();
    const pathGrants = [];
    const approvals = new Map();
    for (const entry of this.session.events) {
      const d = entry.data ?? {};
      if (entry.type === 'permission/grant' && d.decision === 'allow') {
        if (d.kind === 'tool') toolGrants.add(d.tool);
        if (d.kind === 'path') pathGrants.push({ tool: d.tool, path: normPath(d.path) });
      }
      if (entry.type === 'permission/approval' && d.decision === 'allow') {
        approvals.set(`${d.tool}:${d.toolCallId}:${d.argsHash}`, d);
      }
    }
    return { toolGrants, pathGrants, approvals };
  }

  _pathAllowed(pathGrants, tool, path) {
    const p = normPath(path);
    if (escapesRoot(p)) return false;
    return pathGrants.some((g) => {
      if (g.tool && g.tool !== tool) return false;
      if (g.path === p) return true;
      if (g.path === '' || g.path === '.') return true;
      return p.startsWith(`${g.path}/`);
    });
  }

  _decide(tool, tier, toolCallId, argsHash, decision, reason, extra = {}) {
    this.session.append('permission/decision', {
      tool,
      tier,
      toolCallId,
      argsHash,
      decision,
      reason,
      ...extra,
    });
    if (decision === 'allow') return { allowed: true, decision, reason };
    return {
      allowed: false,
      decision,
      reason,
      error: extra.error ?? {
        code: 'PERMISSION_DENIED',
        message: `permission denied for ${tool} (${reason})`,
      },
    };
  }

  async evaluate({ toolDef, tool, args = {}, toolCallId = 'call', argsHash, sandbox }) {
    const name = toolDef?.name ?? tool;
    const tier = toolDef?.tier ?? 'process';
    const hash = argsHash ?? hashValue(args ?? {});
    try {
      if (tier === 'readonly') {
        return this._decide(name, tier, toolCallId, hash, 'allow', 'read_only_auto_approve', { sandbox });
      }

      const grants = this._grants();

      if (tier === 'write') {
        const path = normPath(args?.path ?? '.');
        if (grants.toolGrants.has(name)) {
          return this._decide(name, tier, toolCallId, hash, 'allow', 'session_tool_grant', { path, sandbox });
        }
        if (this._pathAllowed(grants.pathGrants, name, path)) {
          return this._decide(name, tier, toolCallId, hash, 'allow', 'session_path_grant', { path, sandbox });
        }
        const choice = await this.prompt({
          tier,
          tool: name,
          toolCallId,
          args,
          argsHash: hash,
          path,
          sandbox,
        });
        const action = typeof choice === 'string' ? choice : choice?.decision ?? 'deny';
        if (action === 'allow_tool') {
          this.session.append('permission/grant', { kind: 'tool', tool: name, decision: 'allow' });
          return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_tool', { path, sandbox });
        }
        if (action === 'allow_path') {
          this.session.append('permission/grant', {
            kind: 'path',
            path,
            tool: name,
            decision: 'allow',
          });
          return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_path', { path, sandbox });
        }
        if (action === 'allow_once' || action === 'allow') {
          this.session.append('permission/approval', {
            toolCallId,
            tool: name,
            argsHash: hash,
            decision: 'allow',
            scope: 'call',
          });
          return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_once', { path, sandbox });
        }
        this.session.append('permission/approval', {
          toolCallId,
          tool: name,
          argsHash: hash,
          decision: 'deny',
          scope: 'call',
        });
        return this._decide(name, tier, toolCallId, hash, 'deny', 'prompt_denied', {
          path,
          sandbox,
          error: { code: 'PERMISSION_DENIED', message: `write denied for path "${path}"` },
        });
      }

      // Process / network: always gate, with a per-call allowlist. Grants never auto-approve.
      let argv = null;
      if (typeof toolDef?.command === 'function') argv = toolDef.command(args, this.config);
      else if (Array.isArray(args?.argv)) argv = args.argv;
      if (
        argv &&
        !isCommandAllowed(argv[0], this.config.allowlist, {
          pathEnv: this.config.childEnv?.PATH ?? '/usr/bin:/bin',
        })
      ) {
        return this._decide(name, tier, toolCallId, hash, 'deny', 'not_in_allowlist', {
          argv,
          sandbox,
          error: {
            code: 'PROCESS_NOT_ALLOWED',
            message: `command not in per-call allowlist: ${argv[0]}`,
          },
        });
      }
      const recorded = grants.approvals.get(`${name}:${toolCallId}:${hash}`);
      if (recorded) {
        return this._decide(name, tier, toolCallId, hash, 'allow', 'recorded_approval', {
          argv,
          sandbox,
          replay: true,
        });
      }
      const choice = await this.prompt({
        tier,
        tool: name,
        toolCallId,
        args,
        argsHash: hash,
        argv,
        sandbox,
      });
      const action = typeof choice === 'string' ? choice : choice?.decision ?? 'deny';
      const allow = action === 'allow_once' || action === 'allow' || action === 'allow_tool';
      this.session.append('permission/approval', {
        toolCallId,
        tool: name,
        argsHash: hash,
        decision: allow ? 'allow' : 'deny',
        scope: 'call',
        argv,
      });
      if (allow) {
        return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_call', {
          argv,
          sandbox,
        });
      }
      return this._decide(name, tier, toolCallId, hash, 'deny', 'prompt_denied', {
        argv,
        sandbox,
        error: {
          code: 'PERMISSION_DENIED',
          message: `${tier} call denied${argv ? `: ${argv.join(' ')}` : ''}`,
        },
      });
    } catch (err) {
      // Failure default: deny, log, return typed error. Never pass through.
      this.session.append('permission/error', {
        tool: name,
        tier,
        toolCallId,
        message: err?.message ?? String(err),
      });
      this.session.append('permission/decision', {
        tool: name,
        tier,
        toolCallId,
        argsHash: hash,
        decision: 'deny',
        reason: 'check_failed',
      });
      return {
        allowed: false,
        decision: 'deny',
        reason: 'check_failed',
        error: {
          code: 'PERMISSION_CHECK_FAILED',
          message: `permission check failed for ${name} (deny by default): ${err?.message ?? String(err)}`,
        },
      };
    }
  }
}
