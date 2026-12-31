// P1: Permission and approval policy object. Tiering, session-scoped grants persisted as events,
// failure default = deny. Used by exactly one beforeTool gate.
import { hashValue } from '../session/canonical.mjs';
import { isCommandAllowed } from './process-local.mjs';
import { inScope, scopedPath } from './path-scope.mjs';

export const DEFAULT_PROMPT = async () => 'deny';

export class PermissionPolicy {
  constructor({ session, config, prompt = DEFAULT_PROMPT }) {
    this.session = session;
    this.config = config;
    this.prompt = prompt;
  }

  _root() {
    return this.config?.workspaceRoot ?? this.session?.header?.workspaceRoot ?? process.cwd();
  }

  _norm(p) {
    return scopedPath(this._root(), p);
  }

  _grants() {
    const toolGrants = new Set();
    const pathGrants = [];
    const approvals = new Map();
    for (const entry of this.session.events) {
      const d = entry.data ?? {};
      if (entry.type === 'permission/grant' && d.decision === 'allow') {
        if (d.kind === 'tool') toolGrants.add(d.tool);
        if (d.kind === 'path') pathGrants.push({ tool: d.tool, path: this._norm(d.path) });
      }
      if (entry.type === 'permission/approval' && d.decision === 'allow') {
        approvals.set(`${d.tool}:${d.toolCallId}:${d.argsHash}`, d);
      }
    }
    return { toolGrants, pathGrants, approvals };
  }

  // Grants covering `path` for `tool`; empty when none match.
  _matchingGrants(pathGrants, tool, path) {
    const p = this._norm(path);
    return pathGrants.filter((g) => (!g.tool || g.tool === tool) && inScope(p, [g.path]));
  }

  // Scope the FS seam must re-enforce at write time (closes the check/use race). A whole-workspace
  // grant adds nothing beyond the seam's own containment, so it yields no extra scope.
  _scopeFrom(paths) {
    return paths.includes('') ? undefined : [...new Set(paths)];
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
    if (decision === 'allow') return { allowed: true, decision, reason, pathScope: extra.pathScope };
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
        const path = this._norm(args?.path ?? '.');
        if (grants.toolGrants.has(name)) {
          return this._decide(name, tier, toolCallId, hash, 'allow', 'session_tool_grant', { path, sandbox });
        }
        const matched = this._matchingGrants(grants.pathGrants, name, path);
        if (matched.length > 0) {
          const pathScope = this._scopeFrom(matched.map((g) => g.path));
          return this._decide(name, tier, toolCallId, hash, 'allow', 'session_path_grant', { path, sandbox, pathScope });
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
          return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_path', { path, sandbox, pathScope: this._scopeFrom([path]) });
        }
        if (action === 'allow_once' || action === 'allow') {
          this.session.append('permission/approval', {
            toolCallId,
            tool: name,
            argsHash: hash,
            decision: 'allow',
            scope: 'call',
          });
          return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_once', { path, sandbox, pathScope: this._scopeFrom([path]) });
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
      const remoteMutating = Boolean(toolDef?.remoteMutating);
      let argv = null;
      if (typeof toolDef?.command === 'function') argv = toolDef.command(args, this.config, this.session);
      else if (!toolDef?.mcp && Array.isArray(args?.argv)) argv = args.argv;
      if (
        argv &&
        !isCommandAllowed(argv[0], this.config.allowlist, {
          pathEnv: this.config.childEnv?.PATH ?? '/usr/bin:/bin',
        })
      ) {
        return this._decide(name, tier, toolCallId, hash, 'deny', 'not_in_allowlist', {
          argv,
          sandbox,
          ...(remoteMutating ? { remoteMutating: true } : {}),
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
          ...(remoteMutating ? { remoteMutating: true } : {}),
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
        remoteMutating,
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
        ...(remoteMutating ? { remoteMutating: true } : {}),
      });
      if (allow) {
        return this._decide(name, tier, toolCallId, hash, 'allow', 'prompt_allow_call', {
          argv,
          sandbox,
          ...(remoteMutating ? { remoteMutating: true } : {}),
        });
      }
      return this._decide(name, tier, toolCallId, hash, 'deny', 'prompt_denied', {
        argv,
        sandbox,
        ...(remoteMutating ? { remoteMutating: true } : {}),
        error: {
          code: 'PERMISSION_DENIED',
          message: `${remoteMutating ? 'remote push' : tier} call denied${argv ? `: ${argv.join(' ')}` : ''}`,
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
