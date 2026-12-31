#!/usr/bin/env node
// Snapshot of automated-reviewer state on a GitHub PR.
// Read-only: issues only GET and GraphQL query calls through `gh`. Never posts, resolves, or triggers.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const USAGE = `Usage: node reviewer-state.mjs [<pr number|url>] [-R owner/repo] [--json]
                                [--wait [--expect id,id] [--interval 60] [--timeout 540]]

Prints, for every known automated reviewer, its state on the current PR head:
  absent       no activity from this reviewer on the PR
  requested    a trigger comment is newer than the reviewer's last output; not acknowledged yet
  in_progress  a review of the current head is running
  current      a completed review covers the current head
  stale        the latest completed review covers an older commit
  rate_limited | skipped | paused | error   the reviewer needs attention before it will review
  unknown      activity exists but the reviewed commit cannot be established

--wait     poll until settled, then print. Exit 0 when settled, 3 on timeout.
           Settled = no reviewer is requested/in_progress and every --expect reviewer is
           current (or rate_limited/skipped/paused/error) on the head.
--expect   reviewer ids (from reviewers.json) that must reach a result for the current head.
--timeout  seconds; keep it under the host's command time limit and re-run to keep waiting.`;

const opt = { json: false, wait: false, expect: null, interval: 60, timeout: 540, repo: null, pr: null };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--json') opt.json = true;
  else if (a === '--wait') opt.wait = true;
  else if (a === '--expect') opt.expect = (argv[++i] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  else if (a === '--interval') opt.interval = Number(argv[++i]);
  else if (a === '--timeout') opt.timeout = Number(argv[++i]);
  else if (a === '-R' || a === '--repo') opt.repo = argv[++i];
  else if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0); }
  else if (!a.startsWith('-') && !opt.pr) opt.pr = a;
  else { console.error(`Unknown argument: ${a}\n\n${USAGE}`); process.exit(2); }
}

const REGISTRY = JSON.parse(readFileSync(new URL('./reviewers.json', import.meta.url), 'utf8'));
if (opt.expect) {
  const bad = opt.expect.filter((id) => !REGISTRY.some((r) => r.id === id));
  if (bad.length || !opt.expect.length) {
    console.error(`--expect needs ids from reviewers.json (${REGISTRY.map((r) => r.id).join(', ')}); got: ${bad.join(', ') || '(none)'}`);
    process.exit(2);
  }
}

const gh = (a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const ghLines = (path, jq) => gh(['api', path, '--paginate', '--jq', jq]).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const norm = (l) => (l || '').replace(/\[bot\]$/, '').toLowerCase();
const ts = (s) => (s ? Date.parse(s) : 0);
const short = (sha) => (sha ? sha.slice(0, 10) : null);
const sameSha = (a, b) => Boolean(a && b && (a.startsWith(b) || b.startsWith(a)));
const latest = (xs, key) => xs.reduce((best, x) => (!best || ts(x[key]) >= ts(best[key]) ? x : best), null);
const plain = (s) => (s || '').replace(/<[^>]+>/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\\([^\w\s])/g, '$1').replace(/[ \t]+/g, ' ');
const flagOf = (s) => (/rate.?limit/i.test(s) ? 'rate_limited' : /skip/i.test(s) ? 'skipped' : /paus/i.test(s) ? 'paused' : /fail|error/i.test(s) ? 'error' : null);

const THREADS = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated path line originalLine comments(first:1){totalCount nodes{author{login __typename} body url originalCommit{oid}}}}}}}}`;

function fetchThreads(owner, repo, number) {
  const out = [];
  let cursor = null;
  do {
    const a = ['api', 'graphql', '-f', `query=${THREADS}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`];
    if (cursor) a.push('-f', `cursor=${cursor}`);
    const page = JSON.parse(gh(a)).data.repository.pullRequest.reviewThreads;
    out.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return out;
}

// Reviewer-specific readers. Each returns what only that reviewer's own markup can tell us;
// check runs, PR reviews, reactions, and trigger comments are handled generically in evaluate().
const PARSERS = {
  codex(comments, reviews) {
    const out = { evidence: [] };
    const stateC = latest(comments.filter((c) => /codex-review-state:v1/.test(c.body)), 'updated_at');
    const m = stateC?.body.match(/codex-review-state:v1\s+(\{.*?\})\s*-->/s);
    if (m) {
      try {
        const st = JSON.parse(m[1]).code_review || {};
        out.evidence.push(`state comment (${stateC.updated_at}): status=${st.status} commit=${short(st.commit_sha)} unresolved_findings=${st.has_unresolved_findings}`);
        if (st.status === 'completed') {
          out.reviewedSha = st.commit_sha;
          out.reviewedAt = ts(stateC.updated_at);
          out.verdict = { has_any_findings: st.has_any_findings, has_unresolved_findings: st.has_unresolved_findings };
        } else if (st.status && flagOf(st.status)) {
          out.flag = flagOf(st.status);
          out.flagAt = ts(stateC.updated_at);
        } else if (st.status) {
          out.inProgress = true;
          out.inProgressSha = st.commit_sha;
          out.inProgressAt = ts(stateC.updated_at);
        }
      } catch { out.evidence.push('state comment present but its JSON did not parse'); }
    }
    const receipts = [...comments.map((c) => ({ body: c.body, at: c.updated_at })), ...reviews.map((v) => ({ body: v.body || '', at: v.submitted_at }))]
      .filter((x) => /codex-review-receipt:v1/.test(x.body));
    const rc = latest(receipts, 'at');
    if (rc) {
      const sha = rc.body.match(/Reviewed commit:\*\*\s*`([0-9a-f]{7,40})`/)?.[1];
      const clean = /didn'?t find any major issues/i.test(rc.body);
      out.evidence.push(`receipt (${rc.at}): commit=${sha || '?'} ${clean ? 'no major issues' : 'has suggestions'}`);
      if (!out.reviewedSha && !out.inProgress && sha) { out.reviewedSha = sha; out.reviewedAt = ts(rc.at); }
      if (sha && sameSha(sha, out.reviewedSha)) out.verdict = { ...out.verdict, receipt: clean ? 'no major issues' : 'suggestions posted' };
    }
    return out;
  },

  greptile(comments) {
    const out = { evidence: [] };
    const s = latest(comments.filter((c) => /greptile_summary/.test(c.body)), 'updated_at');
    if (s) {
      const score = s.body.match(/Confidence Score:\s*(\d)\s*\/\s*5/i)?.[1];
      const merge = plain(s.body).match(/[^.\n]*\bmerge\b[^.\n]*\./i)?.[0].replace(/\*\*\[[^\]]*\]\*\*/g, '').trim();
      out.verdict = { score: score ? `${score}/5` : null, merge_wording: merge || null };
      out.summaryAt = ts(s.updated_at);
      out.evidence.push(`summary comment (${s.updated_at}): score=${score ? `${score}/5` : '?'}`);
    }
    return out;
  },

  coderabbit(comments, reviews) {
    const out = { evidence: [] };
    const marksOf = (c) => [...c.body.matchAll(/<!-- This is an auto-generated comment: ([a-z ]+?) by coderabbit\.ai -->/gi)].map((x) => x[1].toLowerCase());
    const prog = latest(comments.filter((c) => marksOf(c).some((k) => /in progress/.test(k))), 'updated_at');
    if (prog) {
      out.inProgress = true;
      out.inProgressAt = ts(prog.updated_at);
      out.inProgressSha = prog.body.match(/between [0-9a-f]{40} and ([0-9a-f]{40})/)?.[1] || null;
      out.evidence.push(`comment marker "review in progress" (${prog.updated_at}) for ${short(out.inProgressSha) || 'unknown commit'}`);
    }
    // Notices arrive either as a marker inside the summary comment or as a short standalone comment.
    for (const c of comments) {
      const notice = c.body.length < 2500 && /paused automatic reviews|automatically paused/i.test(c.body) ? 'paused' : null;
      const f = marksOf(c).map(flagOf).find(Boolean) || notice;
      if (f && ts(c.updated_at) >= (out.flagAt || 0)) {
        out.flag = f;
        out.flagAt = ts(c.updated_at);
        out.flagNote = plain(c.body).match(/[^.\n]*(wait|limit|skipp|paus|fail)[^.\n]*\./i)?.[0].trim().slice(0, 200) || null;
      }
    }
    if (out.flag) out.evidence.push(`notice "${out.flag}" (${new Date(out.flagAt).toISOString()})${out.flagNote ? `: ${out.flagNote}` : ''}`);
    // The summary comment records which commit the finished review covered.
    const cov = latest(comments.filter((c) => /final_review_risk_coverage:/.test(c.body)), 'updated_at');
    const covJson = cov?.body.match(/final_review_risk_coverage:(\{.*?\})\s*-->/s)?.[1];
    if (covJson) {
      try {
        const k = JSON.parse(covJson);
        out.evidence.push(`summary comment (${cov.updated_at}): coverage kind=${k.kind} covered=${short(k.coveredCommitId)}`);
        if (k.kind === 'reviewed' && k.coveredCommitId) { out.reviewedSha = k.coveredCommitId; out.reviewedAt = ts(cov.updated_at); }
      } catch { out.evidence.push('summary coverage marker present but its JSON did not parse'); }
    }
    const risk = cov?.body.match(/\*\*Merge Risk:\*\*\s*\*\*([^*]+)\*\*/)?.[1].replace(/[^\w ]/g, '').trim();
    const rv = latest(reviews, 'submitted_at');
    const n = rv?.body?.match(/(\d+) actionable comments? inline/i)?.[1] ?? rv?.body?.match(/Actionable comments posted:\s*(\d+)/i)?.[1];
    out.verdict = {
      merge_risk: risk || undefined,
      actionable_comments: n === undefined ? undefined : Number(n),
      no_actionable: /No actionable comments/i.test(rv?.body || '') || undefined,
    };
    return out;
  },
};

const severityOf = (body) => {
  const b = body || '';
  const headLine = plain(b.slice(0, 500));
  return b.match(/alt="(P[0-4])"/)?.[1] || b.match(/!\[(P[0-4]) Badge\]/)?.[1]
    || headLine.match(/\b(Critical|Major|Minor|Trivial|Info)\b/)?.[1]
    || headLine.match(/(Potential issue|Refactor suggestion|Nitpick)/i)?.[1] || null;
};
// Some reviewers open with a line of bold labels joined by "·" (severity, category); the title is the first bold phrase after it.
const titleOf = (body) => {
  const text = (body || '').replace(/<details>[\s\S]*?<\/details>/g, '').split('\n').filter((l) => !/\*\*\s*·\s*\*\*/.test(l)).join('\n');
  return plain(text.match(/\*\*([\s\S]+?)\*\*/)?.[1] || text.split('\n').find((l) => plain(l).trim()) || '').trim().slice(0, 110);
};

const threadItem = (t, head) => {
  const c = t.comments.nodes[0] || {};
  return { path: t.path, line: t.line ?? t.originalLine ?? null, severity: severityOf(c.body), title: titleOf(c.body), raised_on: short(c.originalCommit?.oid), raised_on_head: sameSha(c.originalCommit?.oid, head), replies: Math.max(0, (t.comments.totalCount || 1) - 1), url: c.url };
};
const threadLine = (i) => `[${i.severity || '?'}] ${i.path}:${i.line ?? '?'} ${i.title}${i.raised_on_head ? '' : ` (raised on ${i.raised_on})`}  ${i.url}`;

function evaluate(r, d) {
  const isMine = (login) => new RegExp(r.login, 'i').test(norm(login));
  const comments = d.comments.filter((c) => isMine(c.login));
  const reviews = d.reviews.filter((v) => isMine(v.login));
  const checks = d.checks.filter((c) => new RegExp(r.app, 'i').test(c.slug || ''));
  const threads = d.threads.filter((t) => isMine(t.comments.nodes[0]?.author?.login));
  const reactions = d.prReactions.filter((x) => isMine(x.login));
  const p = PARSERS[r.id] ? PARSERS[r.id](comments, reviews) : { evidence: [] };
  const evidence = [...p.evidence];

  const running = checks.filter((c) => c.status !== 'completed');
  let checkGoodAt = 0, checkGood = null, flag = p.flag || null, flagAt = p.flagAt || 0;
  for (const c of checks.filter((x) => x.status === 'completed')) {
    const f = flagOf(c.title || '') || (c.conclusion === 'skipped' ? 'skipped' : ['cancelled', 'timed_out', 'stale'].includes(c.conclusion) ? 'error' : null);
    evidence.push(`check "${c.name}" on head: completed/${c.conclusion} "${c.title || ''}" (${c.completed_at})`);
    if (f) { if (ts(c.completed_at) >= flagAt) { flag = f; flagAt = ts(c.completed_at); } }
    else if (ts(c.completed_at) >= checkGoodAt) { checkGoodAt = ts(c.completed_at); checkGood = c; }
  }
  for (const c of running) evidence.push(`check "${c.name}" on head: ${c.status} "${c.title || ''}" (started ${c.started_at})`);

  const latestReview = latest(reviews, 'submitted_at');
  const reviewAtHead = latest(reviews.filter((v) => sameSha(v.commit_id, d.head)), 'submitted_at');
  if (latestReview) evidence.push(`latest PR review: ${latestReview.state} on ${short(latestReview.commit_id)} (${latestReview.submitted_at})`);

  const lastOutput = Math.max(0, ...comments.map((c) => ts(c.updated_at)), ...reviews.map((v) => ts(v.submitted_at)), ...checks.flatMap((c) => [ts(c.started_at), ts(c.completed_at)]));
  const trig = latest(d.comments.filter((c) => c.type !== 'Bot' && new RegExp(r.triggerMatch, 'im').test(c.body || '')), 'created_at');
  const pending = Boolean(trig && ts(trig.created_at) > lastOutput);
  let acked = false;
  if (pending) {
    acked = ghLines(`${d.base}/issues/comments/${trig.id}/reactions?per_page=100`, '.[] | {login: .user.login} | tojson').some((x) => isMine(x.login));
    evidence.push(`trigger comment "${trig.body.trim().split('\n')[0]}" at ${trig.created_at}: ${acked ? 'acknowledged by reviewer reaction' : 'no reviewer response yet'}`);
  }
  const eyes = reactions.find((x) => x.content === 'eyes' && ts(x.created_at) >= lastOutput);
  if (eyes) evidence.push(`reviewer reacted with eyes on the PR at ${eyes.created_at}`);

  const goodAt = Math.max(checkGoodAt, ts(reviewAtHead?.submitted_at), sameSha(p.reviewedSha, d.head) ? p.reviewedAt || 1 : 0);
  // A leftover "in progress" marker older than a completed head result is not a running review.
  const parserRunning = Boolean(p.inProgress && (!p.inProgressSha || sameSha(p.inProgressSha, d.head)) && (p.inProgressAt || Infinity) > goodAt);
  const anyActivity = comments.length + reviews.length + checks.length + threads.length + reactions.length > 0;
  const priorSha = p.reviewedSha || latestReview?.commit_id || null;

  let state;
  if (running.length || parserRunning || eyes || acked) state = 'in_progress';
  else if (pending) state = 'requested';
  // A notice counts only when it is newer than the reviewer's last completed review of any commit.
  else if (flag && flagAt > Math.max(goodAt, ts(latestReview?.submitted_at))) state = flag;
  else if (goodAt) state = 'current';
  else if (!anyActivity) state = 'absent';
  else state = priorSha ? 'stale' : 'unknown';

  const verdict = state === 'current' ? { ...(p.verdict || {}) } : null;
  if (verdict) {
    if (reviewAtHead && reviewAtHead.state !== 'COMMENTED') verdict.review_state = reviewAtHead.state;
    if (checkGood?.summary) verdict.check_summary = plain(checkGood.summary).split(/Run ID/)[0].replace(/\s+/g, ' ').trim().slice(0, 120);
    if (p.summaryAt && checkGood && p.summaryAt < ts(checkGood.started_at)) verdict.warning = 'summary comment predates the head review; score may describe an older commit';
  }

  const open = threads.filter((t) => !t.isResolved && !t.isOutdated);

  return {
    id: r.id,
    name: r.name,
    state,
    reviewed_sha: state === 'current' ? d.head : priorSha,
    verdict,
    threads: {
      open: open.length,
      open_outdated: threads.filter((t) => !t.isResolved && t.isOutdated).length,
      resolved: threads.filter((t) => t.isResolved).length,
      items: open.map((t) => threadItem(t, d.head)),
    },
    trigger: r.trigger,
    auto_on_push: Boolean(r.autoOnPush),
    evidence,
  };
}

function snapshot() {
  const pr = JSON.parse(gh(['pr', 'view', ...(opt.pr ? [opt.pr] : []), ...(opt.repo ? ['-R', opt.repo] : []), '--json', 'number,url,state,isDraft,headRefName,headRefOid']));
  const [, owner, repo] = pr.url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  const base = `repos/${owner}/${repo}`;
  const d = {
    base,
    head: pr.headRefOid,
    comments: ghLines(`${base}/issues/${pr.number}/comments?per_page=100`, '.[] | {id, login: .user.login, type: .user.type, created_at, updated_at, body} | tojson'),
    reviews: ghLines(`${base}/pulls/${pr.number}/reviews?per_page=100`, '.[] | {login: .user.login, type: .user.type, state, commit_id, submitted_at, body} | tojson'),
    checks: ghLines(`${base}/commits/${pr.headRefOid}/check-runs?per_page=100`, '.check_runs[] | {name, slug: .app.slug, status, conclusion, started_at, completed_at, title: .output.title, summary: .output.summary} | tojson'),
    prReactions: ghLines(`${base}/issues/${pr.number}/reactions?per_page=100`, '.[] | {content, login: .user.login, created_at} | tojson'),
    threads: fetchThreads(owner, repo, pr.number),
  };
  const reviewers = REGISTRY.map((r) => evaluate(r, d));

  // Bots outside the registry: the controller must ask before excluding their feedback.
  const known = (login) => REGISTRY.some((r) => new RegExp(r.login, 'i').test(norm(login)));
  const others = new Map();
  const bump = (login, kind, thread) => {
    if (!login || known(login)) return;
    const k = norm(login);
    const o = others.get(k) || { login: k, comments: 0, reviews: 0, threads: 0, review_states: [], open_items: [] };
    o[kind]++;
    if (thread && !thread.isResolved && !thread.isOutdated) o.open_items.push(threadItem(thread, d.head));
    others.set(k, o);
  };
  d.comments.filter((c) => c.type === 'Bot').forEach((c) => bump(c.login, 'comments'));
  d.reviews.filter((v) => v.type === 'Bot').forEach((v) => {
    bump(v.login, 'reviews');
    others.get(norm(v.login))?.review_states.push(`${v.state} on ${short(v.commit_id)}${sameSha(v.commit_id, d.head) ? ' (head)' : ''}`);
  });
  d.threads.filter((t) => t.comments.nodes[0]?.author?.__typename === 'Bot').forEach((t) => bump(t.comments.nodes[0].author.login, 'threads', t));

  const snap = {
    pr: { repo: `${owner}/${repo}`, number: pr.number, url: pr.url, state: pr.state, draft: pr.isDraft, branch: pr.headRefName, head: pr.headRefOid },
    reviewers,
    other_bots: [...others.values()].map((o) => ({ ...o, posted_review_feedback: o.reviews + o.threads > 0 })),
    generated_at: new Date().toISOString(),
  };
  const terminal = new Set(['current', 'rate_limited', 'skipped', 'paused', 'error']);
  snap.settled = !reviewers.some((r) => r.state === 'in_progress' || r.state === 'requested')
    && (opt.expect || []).every((id) => terminal.has(reviewers.find((r) => r.id === id).state));
  return snap;
}

function verdictText(r) {
  const v = r.verdict;
  if (!v) return '-';
  const parts = [];
  if (v.score) parts.push(v.score);
  if (v.merge_wording) parts.push(`"${v.merge_wording.slice(0, 90)}"`);
  if (v.has_unresolved_findings !== undefined) parts.push(v.has_unresolved_findings ? 'unresolved findings' : v.has_any_findings ? 'findings, none unresolved' : 'no findings');
  if (v.receipt) parts.push(v.receipt);
  if (v.merge_risk) parts.push(`merge risk ${v.merge_risk}`);
  if (v.no_actionable) parts.push('no actionable comments');
  else if (v.actionable_comments != null) parts.push(`${v.actionable_comments} actionable comments in latest review`);
  if (v.review_state) parts.push(v.review_state);
  if (v.check_summary) parts.push(v.check_summary);
  if (v.warning) parts.push(`WARNING: ${v.warning}`);
  return parts.join('; ') || 'completed (no verdict text found; read the review)';
}

function print(snap) {
  if (opt.json) { console.log(JSON.stringify(snap, null, 2)); return; }
  const { pr } = snap;
  console.log(`PR ${pr.repo}#${pr.number}  ${pr.state}${pr.draft ? ' (draft)' : ''}  branch ${pr.branch}  head ${short(pr.head)}`);
  console.log(`settled: ${snap.settled}${opt.expect ? ` (expecting ${opt.expect.join(', ')})` : ''}   at ${snap.generated_at}\n`);
  for (const r of snap.reviewers) {
    const t = r.threads;
    console.log(`${r.name.padEnd(11)} ${r.state.padEnd(12)} reviewed ${(short(r.reviewed_sha) || '-').padEnd(10)}  open threads ${t.open} (+${t.open_outdated} outdated, ${t.resolved} resolved)`);
    if (r.verdict) console.log(`    verdict:  ${verdictText(r)}`);
    if (r.state !== 'absent') console.log(`    trigger:  ${r.trigger}${r.auto_on_push ? '   (reviews pushes on its own; give it ~3 min before triggering)' : ''}`);
    for (const e of r.evidence) console.log(`    evidence: ${e}`);
    for (const i of t.items) console.log(`    thread:   ${threadLine(i)}`);
  }
  const feedbackBots = snap.other_bots.filter((o) => o.posted_review_feedback);
  const quietBots = snap.other_bots.filter((o) => !o.posted_review_feedback);
  if (feedbackBots.length) {
    console.log('\nUNLISTED BOTS WITH REVIEW FEEDBACK (not in reviewers.json; ask the user before excluding them):');
    for (const o of feedbackBots) {
      console.log(`    ${o.login}: ${o.reviews} reviews, ${o.threads} inline threads (${o.open_items.length} open), ${o.comments} comments`);
      if (o.review_states.length) console.log(`        latest review: ${o.review_states[o.review_states.length - 1]}`);
      for (const i of o.open_items) console.log(`        thread:   ${threadLine(i)}`);
    }
  }
  if (quietBots.length) console.log(`\nOther bots, comments only (no review feedback): ${quietBots.map((o) => o.login).join(', ')}`);
}

const started = Date.now();
for (;;) {
  let snap;
  try { snap = snapshot(); } catch (e) {
    console.error(`reviewer-state: gh call failed: ${(e.stderr || e.message || '').toString().trim()}`);
    process.exit(1);
  }
  const elapsed = (Date.now() - started) / 1000;
  if (!opt.wait || snap.settled || elapsed + opt.interval > opt.timeout) {
    print(snap);
    process.exit(opt.wait && !snap.settled ? 3 : 0);
  }
  console.error(`[${Math.round(elapsed)}s] waiting: ${snap.reviewers.map((r) => `${r.id}=${r.state}`).join(' ')}`);
  await new Promise((res) => setTimeout(res, opt.interval * 1000));
}
