// Runs the generated pr-gate workflow script against a mocked GitHub API.
// `npm test` builds the workflow first.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'gate.yml'), 'utf8');
const lines = yml.split('\n');
const start = lines.findIndex((l) => l.trim() === 'script: |') + 1;
const body = [];
for (const l of lines.slice(start)) { if (l.trim() && !l.startsWith('            ')) break; body.push(l.slice(12)); }
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
// github-script passes `require` too (gate.js uses node:crypto for approved copies).
const script = new AsyncFunction('github', 'context', 'core', 'require', body.join('\n'));

const OWNER = 'haynesj1';
const ACTIONS = { login: 'github-actions[bot]' };
const codexComment = (sha, unresolved = false, status = 'completed') => ({
  user: { login: 'chatgpt-codex-connector[bot]' },
  body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","has_unresolved_findings":${unresolved},"status":"${status}"}} -->`,
});
const labelled = (at, extra = {}) => ({ event: 'labeled', label: { name: 'human-approved' }, actor: { login: OWNER }, created_at: at, ...extra });
const run = (sha, at, pr = 1, path = '.github/workflows/pr-gate.yml') => ({ head_sha: sha, created_at: at, path, pull_requests: [{ number: pr }] });
const code = [{ filename: 'src/app.ts', status: 'modified', patch: '+x', additions: 1 }];

function harness({ headSha = 'H', event = 'pull_request_target', action = 'synchronize', files = code, comments = [], timeline = [], runs = [], labels = [], headRef = 'feature', ops = null, issue = null, openPrs = [], issueEvent = null, pushRef = undefined, repoName = 'r', reviewComments = [], baseSha = 'BASE', contents = {}, mergeBase = undefined, commits = [{ author: { login: OWNER } }], baseRef = 'main', baseTip = undefined, compareData = {}, rawDiffs = {}, issueEvents = [], author = OWNER, title = 't' }) {
  const written = []; const added = []; const removed = []; const summary = []; const seenRefs = []; const contentReads = []; const compares = []; const refReads = []; const runReads = []; const issueEventReads = [];
  const github = {
    paginate: async (fn, args) => fn(args),
    rest: {
      pulls: {
        get: async () => ({ data: { state: 'open', draft: false, title, body: '', user: { login: author }, labels: labels.map((name) => ({ name })), head: { sha: headSha, ref: headRef }, base: { sha: baseSha, ref: baseRef, repo: { default_branch: 'main' } } } }),
        listFiles: async () => files,
        list: async () => openPrs,
        listCommits: async () => commits,
        listReviews: async () => [],
        listReviewComments: async () => reviewComments,
      },
      issues: {
        listEventsForTimeline: async () => timeline,
        // The linked issue's event history (the fixed list, #43): issueEvents null fails the call.
        listEvents: async ({ issue_number: n }) => { issueEventReads.push(n); if (issueEvents === null) throw Object.assign(new Error('nf'), { status: 500 }); return issueEvents; },
        get: async ({ issue_number: n }) => { if (!issue || issue.number !== n) throw Object.assign(new Error('nf'), { status: 404 }); return { data: issue }; },
        listComments: async () => comments,
        addLabels: async ({ labels: l }) => added.push(...l),
        removeLabel: async ({ name }) => removed.push(name),
      },
      repos: {
        createCommitStatus: async (s) => written.push(s),
        // The merge base (#34): mergeBase is the SHA to return; undefined fails the call.
        // compareData: basehead -> compare response data (S2, #41), used before mergeBase.
        // rawDiffs: basehead -> raw diff text for the `diff` media type (S2, #41); absent or null fails the call.
        compareCommitsWithBasehead: async ({ basehead, mediaType }) => {
          if (mediaType?.format === 'diff') {
            compares.push(`${basehead} (diff)`);
            if (rawDiffs[basehead] == null) throw Object.assign(new Error('nf'), { status: 404 });
            return { data: rawDiffs[basehead] };
          }
          compares.push(basehead);
          if (Object.hasOwn(compareData, basehead)) {
            if (compareData[basehead] === null) throw Object.assign(new Error('nf'), { status: 404 });
            return { data: compareData[basehead] };
          }
          if (mergeBase === undefined) throw Object.assign(new Error('nf'), { status: 404 });
          return { data: { merge_base_commit: { sha: mergeBase } } };
        },
        // contents: `${ref}:${path}` -> file text, or a contents API response object.
        getContent: async ({ path: p, ref }) => {
          if (p !== '.ops.yml') {
            contentReads.push(`${ref}:${p}`);
            const c = contents[`${ref}:${p}`];
            if (c === undefined) throw Object.assign(new Error('nf'), { status: 404 });
            if (typeof c !== 'string') return { data: c };
            const buf = Buffer.from(c, 'utf8');
            return { data: { type: 'file', path: p, encoding: 'base64', size: buf.length, content: buf.toString('base64') } };
          }
          if (!ops) throw Object.assign(new Error('nf'), { status: 404 }); seenRefs.push(ref); return { data: { content: Buffer.from(ops).toString('base64') } }; },
      },
      actions: { listWorkflowRunsForRepo: async ({ head_sha: sha, event: ev }) => { runReads.push(sha); return runs.filter((r) => r.head_sha === sha && ev === 'pull_request_target'); } },
      // The base branch tip (S2, #41): baseTip undefined fails the call.
      git: { getRef: async ({ ref }) => { refReads.push(ref); if (baseTip === undefined) throw Object.assign(new Error('nf'), { status: 404 }); return { data: { object: { sha: baseTip } } }; } },
    },
  };
  const context = {
    ref: pushRef, repo: { owner: OWNER, repo: repoName }, eventName: event, serverUrl: 'https://github.com', runId: 42,
    payload: issueEvent || { action, label: action === 'labeled' ? { name: 'human-approved' } : undefined, pull_request: { number: 1, updated_at: '2026-11-06T10:00:00Z' } },
  };
  const core = { info() {}, warning() {}, summary: { addHeading() { return this; }, addList(l) { summary.push(...l); return this; }, write: async () => {} } };
  return { github, run: (built = script) => built(github, context, core, require), written, added, removed, summary, seenRefs, contentReads, compares, refReads, runReads, issueEventReads, gate: () => written.filter((s) => s.context === 'review-gate').at(-1) };
}

test('workflow: owner approval after the head was first seen passes', async () => {
  const h = harness({ labels: ['human-approved'], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.equal(h.gate().sha, 'H');
});

test('workflow: approval for an older commit does not carry over to a new push', async () => {
  const h = harness({ headSha: 'B', labels: ['human-approved'], comments: [codexComment('B')], runs: [run('B', '2026-11-06T11:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.match(h.gate().description, /predates/);
});

test('workflow: a run for the same commit on ANOTHER PR does not count as this PR adopting it (Codex P0)', async () => {
  // B was evaluated on PR 7 at 08:00; this PR (1) only adopted B at 11:00, after the 10:00 approval of A.
  const h = harness({ headSha: 'B', labels: ['human-approved'], comments: [codexComment('B')],
    runs: [run('B', '2026-11-06T08:00:00Z', 7), run('B', '2026-11-06T11:00:00Z', 1)], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
});

test('workflow: runs of other workflows on the commit do not count', async () => {
  const h = harness({ headSha: 'B', labels: ['human-approved'], comments: [codexComment('B')],
    runs: [run('B', '2026-11-06T08:00:00Z', 1, '.github/workflows/ci.yml'), run('B', '2026-11-06T11:00:00Z', 1)], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
});

test('workflow: the status links to this gate run (provenance for the daily audit)', async () => {
  const h = harness({ files: [{ filename: 'README.md', status: 'modified', patch: '+x', additions: 1 }], comments: [codexComment('H')] });
  await h.run();
  assert.equal(h.gate().target_url, 'https://github.com/haynesj1/r/actions/runs/42');
});

test('workflow: a force push back to an older approved-looking commit voids approval', async () => {
  const h = harness({ labels: ['human-approved'], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')],
    timeline: [labelled('2026-11-06T10:00:00Z'), { event: 'head_ref_force_pushed', created_at: '2026-11-06T10:30:00Z' }] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
});

test('workflow: a comment-triggered run decides approval without the label run (no lost approvals)', async () => {
  const h = harness({ event: 'issue_comment', action: 'edited', labels: ['human-approved'], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'success');
});

test('workflow: label added through an app (agent) does not approve', async () => {
  const h = harness({ labels: ['human-approved'], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z', { performed_via_github_app: { slug: 'claude' } })] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
});

test('workflow: docs PR with a clean Codex review passes and is labelled risk:low', async () => {
  const h = harness({ files: [{ filename: 'README.md', status: 'modified', patch: '+x', additions: 1 }], comments: [codexComment('H')] });
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.deepEqual(h.added, ['risk:low']);
});

test('workflow: a person\'s PR touching only docs/features.json is risk:normal, not risk:low as docs (decision 0028)', async () => {
  const h = harness({ files: [{ filename: 'docs/features.json', status: 'modified', patch: '+x', additions: 1 }], comments: [codexComment('H')] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.deepEqual(h.added, ['risk:normal']);
});

test('workflow: a PR touching only docs/vision.json waits for the owner: changed, deleted, or renamed either way (#50)', async () => {
  const V = 'docs/vision.json';
  for (const file of [
    { filename: V, status: 'modified', patch: '+x', additions: 1 },
    { filename: V, status: 'removed', patch: '-x', additions: 0, deletions: 1 },
    { filename: V, previous_filename: 'docs/draft.json', status: 'renamed', additions: 0, deletions: 0 },
    { filename: 'docs/old.json', previous_filename: V, status: 'renamed', additions: 0, deletions: 0 },
  ]) {
    const h = harness({ files: [file], comments: [codexComment('H')] });
    await h.run();
    assert.deepEqual([h.gate().state, h.gate().description], ['pending', `risk:normal: waiting for human-approved — protected path ${V}`], file.status);
    assert.deepEqual(h.added, ['risk:normal'], file.status);
  }
});

test('workflow: Codex findings on the head block; running review waits', async () => {
  const blocked = harness({ comments: [codexComment('H', true)] });
  await blocked.run();
  assert.equal(blocked.gate().state, 'failure');
  const running = harness({ files: [{ filename: 'README.md', status: 'modified', patch: '+x', additions: 1 }], comments: [codexComment('H', null, 'running')] });
  await running.run();
  assert.equal(running.gate().state, 'pending');
});

test('caller only uses triggers that run default-branch code, and calls the gate (Codex P1 #2)', () => {
  const caller = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  const on = caller.slice(caller.indexOf('\non:'), caller.indexOf('\npermissions:'));
  for (const bad of ['pull_request_review', 'workflow_dispatch', '\n  pull_request:', 'workflow_run']) assert.ok(!on.includes(bad), bad);
  // push is allowed only as default-branch pushes of .ops.yml (policy changes) and of specs/**
  // (a spec's approval, read by the pivotal_spec_check trial), which happen only by merging a
  // reviewed PR; any other push trigger is rejected.
  const pushBlock = on.includes('push:') ? on.slice(on.indexOf('\n  push:')).split('\n').filter((l) => /^ {4}\S/.test(l)) : [];
  if (on.includes('push:')) assert.deepEqual(pushBlock, ["    branches: [main, master]", "    paths: ['.ops.yml', 'specs/**']"]);
  assert.ok(on.includes('pull_request_target') && on.includes('issue_comment'));
  assert.match(caller, /uses: haynesj1\/portfolio-gate\/\.github\/workflows\/gate\.yml@main/);
  // Comment runs are filtered to review results, and concurrency sits on the job so a
  // skipped comment run can't cancel a real evaluation (Actions minutes, Nov 2026).
  const job = caller.slice(caller.indexOf('\njobs:'));
  for (const want of ["'review-verdict:v1'", "'codex-review-state:v1'", 'concurrency:', 'cancel-in-progress: true']) assert.ok(job.includes(want), want);
  assert.ok(!caller.slice(0, caller.indexOf('\njobs:')).includes('concurrency:'), 'no workflow-level concurrency');
  // The reusable workflow can only be called, never triggered directly.
  const on2 = yml.slice(yml.indexOf('\non:'), yml.indexOf('\njobs:'));
  assert.deepEqual(on2.split('\n').filter((l) => /^ {0,2}\S/.test(l)), ['on:', '  workflow_call:']);
});

// Where the gate runs (portfolio-ops decision 0015). Evaluated as the caller filter is: the real expressions, run as JavaScript.
test('runner: only the exact value gate-mac moves the gate off GitHub\'s runner', () => {
  const runsOn = /^    runs-on: \$\{\{ (.*) \}\}$/m.exec(yml)[1];
  const pick = (runner) => new Function('inputs', `return (${runsOn});`)({ runner });
  assert.equal(pick('gate-mac'), 'gate-mac');
  for (const other of ['ubuntu-24.04', '', undefined, null, 'self-hosted', 'Gate-Mac', 'gate-mac ', 'macos-latest', 'gate-mac-2']) assert.equal(pick(other), 'ubuntu-24.04', String(other));
  // One optional string input with a hosted default, so a caller that passes nothing still runs.
  const inputs = yml.slice(yml.indexOf('    inputs:'), yml.indexOf('\njobs:'));
  assert.match(inputs, /\n      runner:\n        type: string\n        required: false\n        default: ubuntu-24\.04\n/);
  assert.equal((inputs.match(/^      \w+:$/gm) || []).length, 1);
  // Nothing else in the workflow chooses a runner.
  assert.equal((yml.match(/^\s*runs-on:/gm) || []).length, 1);
});

test('caller: passes the repo variable GATE_RUNNER, and GitHub\'s runner when it is unset', () => {
  const callerYml = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  const expr = /^      runner: \$\{\{ (.*) \}\}$/m.exec(callerYml)[1];
  const pass = (vars) => new Function('vars', `return (${expr.replace(/vars\./g, 'vars?.')});`)(vars);
  assert.equal(pass({ GATE_RUNNER: 'gate-mac' }), 'gate-mac');
  for (const vars of [{}, { GATE_RUNNER: '' }, { GATE_RUNNER: null }]) assert.equal(pass(vars), 'ubuntu-24.04');
  // `with` belongs to the job that calls the gate, right after `uses`.
  assert.match(callerYml, /\n    uses: haynesj1\/portfolio-gate\/\.github\/workflows\/gate\.yml@main\n(?:    #.*\n)*    with:\n      runner: /);
  // This repo's own caller is the same file.
  assert.equal(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'pr-gate.yml'), 'utf8'), callerYml);
});

// The caller's job-level `if` decides which comment events evaluate the gate. Evaluate
// the real expression against real comment bodies: GitHub's syntax here (&&, ||, !,
// !=, 'strings', property paths) is valid JavaScript once contains() is provided.
test('caller comment filter: review results evaluate, other comments are skipped', () => {
  const callerYml = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  const lines = callerYml.split('\n');
  const start = lines.findIndex((l) => /^\s+if: >-$/.test(l));
  const expr = lines.slice(start + 1).filter((l, i, a) => a.slice(0, i + 1).every((x) => /^\s{6}/.test(x))).join(' ');
  const contains = (hay, needle) => String(hay ?? '').toLowerCase().includes(String(needle).toLowerCase());
  // GitHub expressions read a missing property as null; optional chaining does the same here.
  const js = expr.replace(/github(\.\w+)+/g, (m) => m.replace(/\./g, '?.'));
  const run = (github) => Boolean(new Function('github', 'contains', `return (${js});`)(github, contains));
  const onComment = (body, pr = true, from) => run({ event_name: 'issue_comment', event: { issue: pr ? { pull_request: { url: 'x' } } : {}, comment: { body }, ...(from === undefined ? {} : { changes: { body: { from } } }) } });
  const codex = (state) => `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${state} -->\n<details>Codex Review Summary</details>`;
  // Real Codex summaries (Nov 2026 format, no spaces) and other valid spellings.
  assert.equal(onComment(codex('{"code_review":{"commit_sha":"abc","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"status":null}}')), true);
  assert.equal(onComment(codex('{"code_review":{"commit_sha":"abc","has_unresolved_findings":true,"status":"completed"}}')), true);
  assert.equal(onComment(codex('{"code_review": {"commit_sha": "abc", "has_unresolved_findings": false, "status": "completed"}}')), true);
  assert.equal(onComment(codex('{"code_review":{"commit_sha":"abc","has_unresolved_findings":false,"status":"succeeded"}}')), true);
  assert.equal(onComment(codex('{"code_review":{"commit_sha":"abc","has_unresolved_findings":false,"status":"success"}}')), true);
  // Any Codex summary evaluates, whatever its state: the gate's parser decides.
  assert.equal(onComment(codex('{"code_review":{"commit_sha":"abc","has_any_findings":null,"status":"running"}}')), true);
  assert.equal(onComment(codex('{"code_review":{"commit_sha":"abc","status":"completed","has_unresolved_findings":false},"security_review":{"status":"running"}}')), true);
  // Claude reviewer verdicts evaluate.
  assert.equal(onComment('<!-- review-verdict:v1 {"commit_sha":"abc","result":"clear"} -->'), true);
  assert.equal(onComment('<!-- review-verdict:v1 {"commit_sha":"abc","result":"blocking"} -->'), true);
  // A stand-in review (#52) evaluates with the callers already in the app repos: its marker's name holds review-verdict:v1.
  assert.equal(onComment('<!-- standin-review-verdict:v1 {"commit_sha":"abc","result":"clear"} -->\n🤖 Agent'), true);
  assert.equal(onComment('Withdrawn.', true, '<!-- standin-review-verdict:v1 {"commit_sha":"abc","result":"clear"} -->'), true);
  // Check and ruling verdicts (risk:checked tier, #21) evaluate, as does an edit that removes one.
  assert.equal(onComment('Check done.\n<!-- check-verdict:v1 {"commit_sha":"abc","result":"pass"} -->'), true);
  assert.equal(onComment('<!-- ruling-verdict:v1 {"commit_sha":"abc","result":"none-stand"} -->'), true);
  assert.equal(onComment('Withdrawn.', true, '<!-- check-verdict:v1 {"commit_sha":"abc","result":"pass"} -->'), true);
  assert.equal(onComment('Withdrawn.', true, '<!-- ruling-verdict:v1 {"commit_sha":"abc","result":"stands"} -->'), true);
  // A deleted comment: the payload still carries its body, so deleting a verdict evaluates (#21).
  const onDelete = (body) => run({ event_name: 'issue_comment', event: { action: 'deleted', issue: { pull_request: { url: 'x' } }, comment: { body } } });
  assert.equal(onDelete('<!-- check-verdict:v1 {"commit_sha":"abc","result":"pass"} -->'), true);
  assert.equal(onDelete('<!-- ruling-verdict:v1 {"commit_sha":"abc","result":"none-stand"} -->'), true);
  assert.equal(onDelete('<!-- review-verdict:v1 {"commit_sha":"abc","result":"clear"} -->'), true);
  assert.equal(onDelete('Thanks, fixed.'), false);
  const types = /issue_comment:\n(?:\s+#.*\n)*\s+types: \[([^\]]*)\]/.exec(callerYml)[1].split(/,\s*/);
  assert.deepEqual(types, ['created', 'edited', 'deleted']);
  // Ordinary comments, PR summaries and comments on plain issues are skipped.
  assert.equal(onComment('Fixed in the latest push.'), false);
  assert.equal(onComment('<!-- pr-summary:v1 -->\n## Summary for the owner'), false);
  assert.equal(onComment(codex('{"code_review":{"status":"completed"}}'), false), false);
  // An edit that removes a verdict or Codex summary still evaluates, so the gate
  // recomputes; an edit between two ordinary bodies is skipped.
  assert.equal(onComment('Withdrawn: re-reviewing.', true, '<!-- review-verdict:v1 {"commit_sha":"abc","result":"clear"} -->'), true);
  assert.equal(onComment('gone', true, codex('{"code_review":{"status":"completed"}}')), true);
  assert.equal(onComment('Fixed now.', true, 'Fixed in the latest push.'), false);
  // PR events: opened, synchronize and the like always evaluate (see the PR filter test below).
  for (const event_name of ['pull_request_target', 'push']) assert.equal(run({ event_name, event: {} }), true);
  // Issue events evaluate only when they can change the agent-safe tier.
  const onIssue = (action, label, pr = false) => run({ event_name: 'issues', event: { action, label: label ? { name: label } : undefined, issue: pr ? { pull_request: { url: 'x' } } : {} } });
  assert.equal(onIssue('closed'), true);
  assert.equal(onIssue('reopened'), true);
  for (const l of ['ready', 'in-progress', 'pivotal']) { assert.equal(onIssue('labeled', l), true); assert.equal(onIssue('unlabeled', l), true); }
  assert.equal(onIssue('labeled', 'size:S'), false);
  assert.equal(onIssue('labeled', 'human-approved', true), false);
});

// The same real `if` expression, for pull_request_target label changes and edits.
test('caller PR filter: unread label changes and title-only edits are skipped', () => {
  const callerYml = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  const lines = callerYml.split('\n');
  const start = lines.findIndex((l) => /^\s+if: >-$/.test(l));
  const expr = lines.slice(start + 1).filter((l, i, a) => a.slice(0, i + 1).every((x) => /^\s{6}/.test(x))).join(' ');
  const contains = (hay, needle) => String(hay ?? '').toLowerCase().includes(String(needle).toLowerCase());
  const js = expr.replace(/github(\.\w+)+/g, (m) => m.replace(/\./g, '?.'));
  const run = (github) => Boolean(new Function('github', 'contains', `return (${js});`)(github, contains));
  const pr = (action, extra = {}, author = 'octocat') => run({ event_name: 'pull_request_target', event: { action, pull_request: { user: { login: author } }, ...extra } });
  const label = (action, name) => pr(action, name === undefined ? {} : { label: { name } });
  for (const l of ['human-approved', 'review:override', 'review:blocking', 'type:dead-code', 'risk:low', 'risk:agent', 'risk:checked', 'risk:normal']) {
    assert.equal(label('labeled', l), true, `labeled ${l}`);
    assert.equal(label('unlabeled', l), true, `unlabeled ${l}`);
  }
  for (const l of ['queue', 'size:S', 'enhancement']) {
    assert.equal(label('labeled', l), false, `labeled ${l}`);
    assert.equal(label('unlabeled', l), false, `unlabeled ${l}`);
  }
  assert.equal(label('labeled'), true);
  assert.equal(label('unlabeled'), true);
  const edit = (changes, author) => pr('edited', changes === undefined ? {} : { changes }, author);
  assert.equal(edit({ title: { from: 'Old' } }), false);
  assert.equal(edit({ title: { from: '' } }), false);
  assert.equal(edit({ title: { from: 'Old' } }, 'dependabot[bot]'), true);
  assert.equal(edit({ body: { from: '' } }), true);
  assert.equal(edit({ body: { from: 'Closes #3' } }), true);
  assert.equal(edit({ title: { from: 'Old' }, body: { from: '' } }), true);
  assert.equal(edit({ base: { ref: { from: 'main' } } }), true);
  assert.equal(edit({ title: { from: 'Old' }, base: { ref: { from: 'main' } } }), true);
  assert.equal(edit(undefined), true);
  // A payload with no author must evaluate, not skip.
  assert.equal(run({ event_name: 'pull_request_target', event: { action: 'edited', changes: { title: { from: 'Old' } } } }), true);
  assert.equal(run({ event_name: 'pull_request_target', event: { action: 'edited', changes: { title: { from: 'Old' } }, pull_request: { user: {} } } }), true);
  assert.equal(edit({}), true);
  for (const a of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) assert.equal(pr(a), true, a);
});

test('workflow: agent-safe PR passes without approval, reading .ops.yml from the default branch', async () => {
  const h = harness({ headRef: 'claude/7', ops: 'agent_safe: true\n', issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.deepEqual(h.added, ['risk:agent']);
  assert.ok(h.seenRefs.length >= 1 && h.seenRefs.every((r) => r === 'main'));
});

test('workflow: without .ops.yml opt-in the same PR still needs approval', async () => {
  const h = harness({ headRef: 'claude/7', issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.equal(h.gate().description, 'risk:normal: waiting for human-approved \u2014 agent-safe tier not enabled for this repo');
  assert.deepEqual(h.added, ['risk:normal']);
});

test('workflow: an issue event re-evaluates only the open PRs that implement it', async () => {
  const pr = (number, ref, body = '') => ({ number, head: { ref }, body });
  const h = harness({
    event: 'issues', headRef: 'claude/7', ops: 'agent_safe: true\n',
    issue: { number: 7, state: 'open', labels: [{ name: 'ready' }, { name: 'pivotal' }] },
    issueEvent: { action: 'labeled', label: { name: 'pivotal' }, issue: { number: 7 } },
    openPrs: [pr(1, 'claude/7'), pr(2, 'claude/8')],
    comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')],
  });
  await h.run();
  assert.equal(h.written.length, 1);
  assert.equal(h.gate().state, 'pending');
  assert.deepEqual(h.added, ['risk:normal']);
});

test('caller: PR body edits re-evaluate (the linked issue can live in the body)', () => {
  const callerYml = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  assert.match(callerYml, /pull_request_target:\n(\s+#.*\n)*\s+types: \[opened, edited,/);
});

test('workflow: a run that published an agent-safe pass re-checks the issue and withdraws it if it changed (Codex P2)', async () => {
  // The issue gains `pivotal` between this run's first read and its write: the
  // stale pass must be replaced by this same run.
  let reads = 0;
  const h = harness({ headRef: 'claude/7', ops: 'agent_safe: true\n', comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  const before = { number: 7, state: 'open', labels: [{ name: 'ready' }] };
  const after = { number: 7, state: 'open', labels: [{ name: 'ready' }, { name: 'pivotal' }] };
  h.github.rest.issues.get = async () => ({ data: reads++ === 0 ? before : after });
  await h.run();
  const states = h.written.filter((x) => x.context === 'review-gate').map((x) => x.state);
  assert.deepEqual(states, ['success', 'pending']);
  assert.equal(h.gate().state, 'pending');
});

test('workflow: an unchanged issue means one write only', async () => {
  const h = harness({ headRef: 'claude/7', ops: 'agent_safe: true\n', issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  await h.run();
  assert.equal(h.written.filter((x) => x.context === 'review-gate').length, 1);
});

test('workflow: the post-write check also catches a PR body edit that drops the linked issue (Codex P2)', async () => {
  // Branch without an issue number: the link comes from the body, which loses
  // `Closes #7` between this run's first read and its write.
  const h = harness({ headRef: 'claude/fix-login', ops: 'agent_safe: true\n', issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  const base = (body) => ({ data: { state: 'open', draft: false, title: 't', body, user: { login: OWNER }, labels: [], head: { sha: 'H', ref: 'claude/fix-login' }, base: { repo: { default_branch: 'main' } } } });
  let gets = 0;
  h.github.rest.pulls.get = async () => (gets++ === 0 ? base('Closes #7') : base('no link any more'));
  await h.run();
  assert.deepEqual(h.written.filter((x) => x.context === 'review-gate').map((x) => x.state), ['success', 'pending']);
});

test('workflow: the post-write check stops if a newer commit has arrived', async () => {
  const h = harness({ headRef: 'claude/7', ops: 'agent_safe: true\n', issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  const get = h.github.rest.pulls.get; let gets = 0;
  h.github.rest.pulls.get = async (a) => { const r = await get(a); return gets++ === 0 ? r : { data: { ...r.data, head: { ...r.data.head, sha: 'NEW' } } }; };
  await h.run();
  assert.equal(h.written.filter((x) => x.context === 'review-gate').length, 1);
});

test('workflow: after publishing a pass, a review:blocking label added meanwhile wins (Codex P2)', async () => {
  const h = harness({ headRef: 'claude/7', ops: 'agent_safe: true\n', issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  const get = h.github.rest.pulls.get; let gets = 0;
  h.github.rest.pulls.get = async (a) => { const r = await get(a); return gets++ === 0 ? r : { data: { ...r.data, labels: [{ name: 'review:blocking' }] } }; };
  await h.run();
  assert.deepEqual(h.written.filter((x) => x.context === 'review-gate').map((x) => x.state), ['success', 'failure']);
});

test('workflow: a PR that merges while the pass is re-checked keeps its pass (#30)', async () => {
  // Approved and reviewed: the pass is published, auto-merge merges the PR, and the re-read then finds no
  // gate run tied to the PR (GitHub drops the link on merge), so the approval would look stale.
  const h = harness({ labels: ['human-approved'], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z')] });
  let runReads = 0; const listRuns = h.github.rest.actions.listWorkflowRunsForRepo;
  h.github.rest.actions.listWorkflowRunsForRepo = async (a) => (runReads++ === 0 ? listRuns(a) : []);
  const get = h.github.rest.pulls.get; let gets = 0;
  // Reads 1 and 2 (the first gather and the re-read) see it open; the read before a changed result sees it merged.
  h.github.rest.pulls.get = async (a) => { const r = await get(a); return gets++ < 2 ? r : { data: { ...r.data, state: 'closed', merged: true } }; };
  await h.run();
  assert.deepEqual(h.written.filter((x) => x.context === 'review-gate').map((x) => x.state), ['success']);
});

test('workflow: a PR still open when the re-check changes the result gets the new result (#30)', async () => {
  // The same lost adoption time on a PR that is still open: the pass is withdrawn, as before.
  const h = harness({ labels: ['human-approved'], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z')] });
  let runReads = 0; const listRuns = h.github.rest.actions.listWorkflowRunsForRepo;
  h.github.rest.actions.listWorkflowRunsForRepo = async (a) => (runReads++ === 0 ? listRuns(a) : []);
  await h.run();
  assert.deepEqual(h.written.filter((x) => x.context === 'review-gate').map((x) => x.state), ['success', 'pending']);
  assert.match(h.gate().description, /approval predates this commit/);
});

test('workflow: a non-pass result is published once, with no re-check', async () => {
  const h = harness({ comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  let gets = 0; const get = h.github.rest.pulls.get;
  h.github.rest.pulls.get = async (a) => { gets++; return get(a); };
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.equal(gets, 1);
});

test('workflow: a .ops.yml push to the default branch re-evaluates every open PR, agent or not (Codex P2, #26)', async () => {
  const pr = (number, ref) => ({ number, head: { ref }, body: '' });
  const h = harness({ event: 'push', pushRef: 'refs/heads/main', issueEvent: { repository: { default_branch: 'main' } }, headRef: 'claude/7',
    ops: 'agent_safe: false\n', openPrs: [pr(1, 'claude/7'), pr(2, 'feature/x')], comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  await h.run();
  assert.equal(h.written.length, 2);
  assert.equal(h.gate().state, 'pending');
  const other = harness({ event: 'push', pushRef: 'refs/heads/claude/7', issueEvent: { repository: { default_branch: 'main' } }, openPrs: [pr(1, 'claude/7')] });
  await other.run();
  assert.equal(other.written.length, 0);
});

test('workflow: adding a reviewed docs PR\'s file to pivotal_paths withdraws its risk:low pass on the policy push (#26)', async () => {
  const docs = [{ filename: 'docs/guide.md', status: 'modified', patch: '+x', additions: 1, deletions: 0 }];
  const opts = { headRef: 'feature/docs', files: docs, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] };
  const before = harness(opts);
  await before.run();
  assert.equal(before.gate().state, 'success');
  const h = harness({ ...opts, event: 'push', pushRef: 'refs/heads/main', issueEvent: { repository: { default_branch: 'main' } },
    ops: 'pivotal_paths:\n  - docs/\n', openPrs: [{ number: 1, head: { ref: 'feature/docs' }, body: '' }] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.match(h.gate().description, /risk:normal: waiting for human-approved — pivotal path docs\/guide\.md/);
});

test('caller: pushes of .ops.yml or a spec to the default branch trigger the gate', () => {
  const callerYml = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  assert.match(callerYml, /push:\n\s+branches: \[main, master\]\n\s+paths: \['\.ops\.yml', 'specs\/\*\*'\]/);
});

test('workflow: answered Codex findings pass their thread fields through; the PR waits for human-approved (#14)', async () => {
  const codexBot = { login: 'chatgpt-codex-connector[bot]' };
  const reviewComments = [1, 2].flatMap((i) => [
    { id: i, user: codexBot, body: '![P1 Badge](https://img.shields.io/badge/P1-orange) problem', commit_id: 'H', original_commit_id: `C${i}`, created_at: '2026-11-06T09:00:00Z' },
    { id: 100 + i, in_reply_to_id: i, user: { login: OWNER }, body: 'Fixed in C3.', commit_id: 'H', original_commit_id: 'C3', created_at: '2026-11-06T09:30:00Z' },
  ]);
  const waiting = harness({ comments: [codexComment('H', true)], reviewComments, runs: [run('H', '2026-11-06T09:00:00Z')] });
  await waiting.run();
  assert.equal(waiting.gate().state, 'pending');
  assert.equal(waiting.gate().description, 'risk:normal: waiting for human-approved \u2014 reviewer findings answered, not resolved \u2014 agent-safe tier not enabled for this repo');
  const approved = harness({ labels: ['human-approved'], comments: [codexComment('H', true)], reviewComments, runs: [run('H', '2026-11-06T09:00:00Z')], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await approved.run();
  assert.equal(approved.gate().state, 'success');
  assert.equal(approved.gate().description, 'human-approved; reviewer findings answered, not resolved');
  // the same threads with one reply missing stay red
  const open = harness({ comments: [codexComment('H', true)], reviewComments: reviewComments.slice(0, 3), runs: [run('H', '2026-11-06T09:00:00Z')] });
  await open.run();
  assert.equal(open.gate().state, 'failure');
  // a docs PR (risk:low) with every finding answered still fails
  const docs = harness({ files: [{ filename: 'README.md', status: 'modified', patch: '+x', additions: 1 }], comments: [codexComment('H', true)], reviewComments });
  await docs.run();
  assert.equal(docs.gate().state, 'failure');
});

// ---- Dependabot's own commits -------------------------------------------
test('workflow: only commits made and signed by GitHub for Dependabot count as Dependabot\'s', async () => {
  const BOT = 'dependabot[bot]';
  // As GitHub's list of a pull request's commits gives them.
  const GITHUB = { login: 'web-flow' };
  const commit = (login, verified, name = login, committer = GITHUB) => ({ author: login ? { login } : null, committer, commit: { author: { name }, verification: { verified } } });
  const own = commit(BOT, true);
  const cases = [
    ['a verified commit', [own], 'low'],
    ['two verified commits', [own, own], 'low'],
    ['an unverified commit with the login', [commit(BOT, false)], 'normal'],
    ['a name without a login', [commit(null, false, BOT)], 'normal'],
    ['a name without a login, verified', [commit(null, true, BOT)], 'normal'],
    ['another author, verified', [commit(OWNER, true)], 'normal'],
    ['a mix: another author too', [own, commit(OWNER, true)], 'normal'],
    ['a mix: an unverified one too', [own, commit(BOT, false)], 'normal'],
    ['a mix: a name without a login too', [commit(null, false, BOT), own], 'normal'],
    ['no verification', [{ author: { login: BOT }, committer: GITHUB, commit: { author: { name: BOT } } }], 'normal'],
    ['no verified field', [{ author: { login: BOT }, committer: GITHUB, commit: { author: { name: BOT }, verification: {} } }], 'normal'],
    ['verified is not true itself', [commit(BOT, 'true')], 'normal'],
    ['no commit data', [{ author: { login: BOT }, committer: GITHUB }], 'normal'],
    ['another committer', [commit(BOT, true, BOT, { login: OWNER })], 'normal'],
    ['Dependabot as committer', [commit(BOT, true, BOT, { login: BOT })], 'normal'],
    ['no committer', [commit(BOT, true, BOT, null)], 'normal'],
    ['a committer without a login', [commit(BOT, true, BOT, {})], 'normal'],
    ['a mix: another committer too', [own, commit(BOT, true, BOT, { login: OWNER })], 'normal'],
    ['249 commits', Array(249).fill(own), 'low'],
    ['250 commits', Array(250).fill(own), 'normal'],
    ['no commits', [], 'normal'],
  ];
  for (const [name, commits, risk] of cases) {
    const h = harness({ author: BOT, title: 'Bump a from 1.2.3 to 1.2.4', commits, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')],
      files: [{ filename: 'package-lock.json', status: 'modified', patch: '+x', additions: 1 }] });
    await h.run();
    assert.deepEqual(h.added, [`risk:${risk}`], name);
    assert.equal(h.gate().state, risk === 'low' ? 'success' : 'pending', name);
    if (risk === 'normal') assert.match(h.gate().description, /not a pure Dependabot patch bump/, name);
  }
});

// ---- approved copies (#19) ----------------------------------------------
const CALLER = '.github/workflows/pr-gate.yml';
const callerText = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
const approvedFile = JSON.parse(fs.readFileSync(path.join(__dirname, 'approved-copies.json'), 'utf8'));
const HEX_HEAD = 'a'.repeat(40);
const HEX_BASE = 'b'.repeat(40);
const callerPr = (extra = {}) => harness({ headSha: HEX_HEAD, baseSha: HEX_BASE, files: [{ filename: CALLER, status: 'modified', patch: '+x', additions: 1 }],
  comments: [codexComment(HEX_HEAD)], runs: [run(HEX_HEAD, '2026-11-06T09:00:00Z')], ...extra });

test('workflow: the build embeds the hash of this repo\'s caller in the approved list (#19)', () => {
  const g = require('./gate');
  const m = /const APPROVED_COPIES = (.*);$/m.exec(yml);
  const list = JSON.parse(m[1]);
  assert.equal(g.approvedListError(list), null);
  assert.deepEqual(list.blocks, approvedFile.blocks);
  assert.deepEqual(list.files, [{ path: CALLER, sha256: [g.copyHash(callerText)] }]);
});

test('workflow: the approved list holds the shared AGENTS.md block, embedded as listed (#22)', () => {
  const g = require('./gate');
  assert.equal(g.approvedListError(approvedFile), null);
  assert.deepEqual(approvedFile.blocks, [{ path: 'AGENTS.md', start: '<!-- portfolio-ops:common:start -->', end: '<!-- portfolio-ops:common:end -->',
    sha256: ['840897ca65c88d7fcb06ce1ec24de0ba7b7748b981a6e676f6d9f672f5845eeb',
      '0a96eadc069cfcc4d43fbf5e26411bfe00c91c02c348eabcb26049b63d5cc21e'] }]);
  // The built workflow embeds the same list (the build only adds the caller's hash to its file entry).
  const embedded = JSON.parse(/const APPROVED_COPIES = (.*);$/m.exec(yml)[1]);
  const expected = structuredClone(approvedFile);
  expected.files.find((e) => e.path === CALLER).sha256.push(g.copyHash(callerText));
  assert.deepEqual(embedded, expected);
});

test('workflow: a PR that only updates the caller to the approved copy is risk:low, read once at the head SHA (#19)', async () => {
  const h = callerPr({ contents: { [`${HEX_HEAD}:${CALLER}`]: callerText } });
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.equal(h.gate().description, 'risk:low and reviewed');
  assert.deepEqual(h.added, ['risk:low']);
  assert.deepEqual(h.contentReads, [`${HEX_HEAD}:${CALLER}`]);
  // CRLF line endings hash the same.
  const crlf = callerPr({ contents: { [`${HEX_HEAD}:${CALLER}`]: callerText.replace(/\n/g, '\r\n') } });
  await crlf.run();
  assert.deepEqual(crlf.added, ['risk:low']);
  // Review still required: an unfinished review waits.
  const unreviewed = callerPr({ comments: [codexComment(HEX_HEAD, null, 'running')], contents: { [`${HEX_HEAD}:${CALLER}`]: callerText } });
  await unreviewed.run();
  assert.equal(unreviewed.gate().state, 'pending');
  assert.deepEqual(unreviewed.added, ['risk:low']);
});

test('workflow: a near-miss copy of the caller is risk:normal with the protected-path reason (#19)', async () => {
  const WAIT_CALLER = `risk:normal: waiting for human-approved — protected path ${CALLER}`;
  const h = callerPr({ contents: { [`${HEX_HEAD}:${CALLER}`]: `${callerText}# one more line\n` } });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.equal(h.gate().description, WAIT_CALLER);
  assert.deepEqual(h.added, ['risk:normal']);
  // A failed read is not an approved copy, and the run still publishes.
  const failed = callerPr({});
  await failed.run();
  assert.equal(failed.gate().description, WAIT_CALLER);
  // A file over the contents API size limit (no content returned) is not either.
  const big = callerPr({ contents: { [`${HEX_HEAD}:${CALLER}`]: { type: 'file', path: CALLER, encoding: 'none', size: 2_000_000, content: '' } } });
  await big.run();
  assert.equal(big.gate().description, WAIT_CALLER);
  // A head that is not a commit SHA is never read (no fallback to a branch).
  const odd = callerPr({ headSha: 'H', comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], contents: { [`H:${CALLER}`]: callerText } });
  await odd.run();
  assert.deepEqual(odd.contentReads, []);
  assert.deepEqual(odd.added, ['risk:normal']);
});

test('workflow: no content is read unless every changed file is a listed path (#19)', async () => {
  const files = [{ filename: CALLER, status: 'modified', patch: '+x', additions: 1 }, { filename: 'README.md', status: 'modified', patch: '+x', additions: 1 }];
  const h = callerPr({ files, contents: { [`${HEX_HEAD}:${CALLER}`]: callerText } });
  await h.run();
  assert.deepEqual(h.contentReads, []);
  assert.deepEqual(h.added, ['risk:normal']);
  for (const status of ['removed', 'renamed']) {
    const r = callerPr({ files: [{ filename: CALLER, previous_filename: status === 'renamed' ? '.github/workflows/old.yml' : undefined, status, patch: '', additions: 0 }], contents: { [`${HEX_HEAD}:${CALLER}`]: callerText } });
    await r.run();
    assert.deepEqual(r.contentReads, [], status);
    assert.deepEqual(r.added, ['risk:normal'], status);
  }
});

// ---- risk:checked tier and rulings (#21) -----------------------------------
const SENS_OPS = 'agent_safe: true\nsensitive_paths:\n  - "src/auth/**"\n';
const sensFiles = [{ filename: 'src/auth/login.ts', status: 'modified', patch: '+x', additions: 1 }];
const verdict = (kind, sha, result, login = 'github-actions[bot]', at = '2026-11-06T11:00:00Z') => ({ user: { login }, created_at: at, updated_at: at,
  body: `<!-- ${kind}-verdict:v1 {"commit_sha":"${sha}","result":"${result}"} -->\nResult above.` });
const checkedPr = (extra = {}) => harness({ headRef: 'claude/7', ops: SENS_OPS, issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, files: sensFiles,
  runs: [run('H', '2026-11-06T09:00:00Z')], labels: ['risk:normal'], ...extra });

test('workflow: a checked PR with a clean review and a passing check succeeds, labelled risk:checked (#21)', async () => {
  const h = checkedPr({ comments: [codexComment('H'), verdict('check', 'H', 'pass')] });
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.equal(h.gate().description, 'risk:checked: check passed and reviewed — sensitive path src/auth/login.ts');
  assert.deepEqual(h.added, ['risk:checked']);
  assert.deepEqual(h.removed, ['risk:normal']);
  assert.ok(h.seenRefs.length >= 1 && h.seenRefs.every((r) => r === 'main'));
  assert.ok(h.summary.includes('in risk:checked because: sensitive path src/auth/login.ts'), h.summary.join('\n'));
  assert.ok(h.summary.includes('check of this commit: pass'));
  // the owner's account counts too; nothing yet means waiting for the check
  const owner = checkedPr({ comments: [codexComment('H'), verdict('check', 'H', 'pass', OWNER)] });
  await owner.run();
  assert.equal(owner.gate().state, 'success');
  const none = checkedPr({ comments: [codexComment('H')] });
  await none.run();
  assert.equal(none.gate().description, 'risk:checked: waiting for the check of this commit — sensitive path src/auth/login.ts');
});

test('workflow: a checked PR whose check is unclear waits for human-approved (#21)', async () => {
  const h = checkedPr({ comments: [codexComment('H'), verdict('check', 'H', 'unclear', OWNER)] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.equal(h.gate().description, 'risk:checked: check unclear; waiting for human-approved — sensitive path src/auth/login.ts');
  assert.deepEqual(h.added, ['risk:checked']);
  assert.ok(h.summary.includes('check of this commit: unclear'));
  // human-approved on the head passes it
  const ok = checkedPr({ labels: ['human-approved'], timeline: [labelled('2026-11-06T10:00:00Z')], comments: [codexComment('H'), verdict('check', 'H', 'unclear', OWNER)] });
  await ok.run();
  assert.equal(ok.gate().state, 'success');
  // a verdict from another account, or for another commit, is no check
  for (const c of [verdict('check', 'H', 'pass', 'someone'), verdict('check', 'OLD', 'pass')]) {
    const x = checkedPr({ comments: [codexComment('H'), c] });
    await x.run();
    assert.equal(x.gate().description, 'risk:checked: waiting for the check of this commit — sensitive path src/auth/login.ts');
  }
});

test('workflow: checked_tier: false on the default branch keeps such PRs risk:normal (#21)', async () => {
  const h = checkedPr({ ops: `${SENS_OPS}checked_tier: false\n`, labels: [], comments: [codexComment('H'), verdict('check', 'H', 'pass')] });
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.equal(h.gate().description, 'risk:normal: waiting for human-approved — sensitive path src/auth/login.ts');
  assert.deepEqual(h.added, ['risk:normal']);
  assert.ok(h.seenRefs.every((r) => r === 'main'));
  // a PR that edits .ops.yml to turn it back on is still risk:normal (protected path; the default-branch copy is read)
  const self = checkedPr({ ops: `${SENS_OPS}checked_tier: false\n`, labels: [], comments: [codexComment('H'), verdict('check', 'H', 'pass')],
    files: [...sensFiles, { filename: '.ops.yml', status: 'modified', patch: '-checked_tier: false\n+checked_tier: true', additions: 1, deletions: 1 }] });
  await self.run();
  assert.equal(self.gate().description, 'risk:normal: waiting for human-approved — protected path .ops.yml');
});

test('workflow: a checklist or spec file sends an agent PR to the check, not to the owner (decision 0028)', async () => {
  const FJ = { filename: 'docs/features.json', status: 'modified', patch: '-  "done": false\n+  "done": true', additions: 1, deletions: 1 };
  const SPEC = { filename: 'specs/home.md', status: 'modified', patch: '-Status: draft\n+Status: approved', additions: 1, deletions: 1 };
  const pass = [codexComment('H'), verdict('check', 'H', 'pass')];
  const records = (extra = {}) => checkedPr({ ops: 'agent_safe: true\n', files: [...code, FJ], labels: [], comments: pass, ...extra });
  const h = records();
  await h.run();
  assert.deepEqual([h.gate().state, h.gate().description], ['success', 'risk:checked: check passed and reviewed — checklist or spec file docs/features.json']);
  assert.deepEqual(h.added, ['risk:checked']);
  assert.ok(h.summary.includes('in risk:checked because: checklist or spec file docs/features.json'), h.summary.join('\n'));
  const wait = records({ files: [...code, SPEC], comments: [codexComment('H')] });
  await wait.run();
  assert.deepEqual([wait.gate().state, wait.gate().description], ['pending', 'risk:checked: waiting for the check of this commit — checklist or spec file specs/home.md']);
  // a look file alone is no plain document: it waits for the check, under its own name (decision 0034)
  const LOOK = { filename: 'docs/design/rate.md', status: 'added', patch: '+One tap answers.', additions: 1, deletions: 0 };
  const look = records({ files: [LOOK], comments: [codexComment('H')] });
  await look.run();
  assert.deepEqual([look.gate().state, look.gate().description, look.added], ['pending', 'risk:checked: waiting for the check of this commit — look file docs/design/rate.md', ['risk:checked']]);
  // still the owner's: a still-protected path, a marked issue, a person's branch
  const WAIT = 'risk:normal: waiting for human-approved — ';
  for (const [extra, why] of [
    [{ files: [...code, FJ, { filename: 'AGENTS.md', status: 'modified', patch: '+x', additions: 1 }] }, 'protected path AGENTS.md'],
    [{ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'Fixed list: L3' } }, 'fixed list L3: linked issue #7'],
    [{ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }, { name: 'pivotal' }] } }, 'fixed list: linked issue #7'],
    [{ headRef: 'feature/x' }, 'not an agent branch'],
  ]) {
    const x = records(extra);
    await x.run();
    assert.deepEqual([x.gate().state, x.gate().description], ['pending', `${WAIT}${why}`], why);
    assert.deepEqual(x.added, ['risk:normal'], why);
  }
});

test('workflow: a none-stand ruling lets an answered checked PR proceed to its check (#21)', async () => {
  const codexBot = { login: 'chatgpt-codex-connector[bot]' };
  const reviewComments = [
    { id: 1, user: codexBot, body: '![P1 Badge](https://img.shields.io/badge/P1-orange) problem', commit_id: 'H', original_commit_id: 'C1', created_at: '2026-11-06T09:00:00Z' },
    { id: 101, in_reply_to_id: 1, user: { login: OWNER }, body: 'Fixed in C3.', commit_id: 'H', original_commit_id: 'C3', created_at: '2026-11-06T09:30:00Z' },
  ];
  const waiting = checkedPr({ comments: [codexComment('H', true), verdict('check', 'H', 'pass')], reviewComments });
  await waiting.run();
  assert.equal(waiting.gate().description, 'risk:checked: waiting for human-approved — reviewer findings answered, not resolved — sensitive path src/auth/login.ts');
  const ruled = checkedPr({ comments: [codexComment('H', true), verdict('ruling', 'H', 'none-stand', OWNER), verdict('check', 'H', 'pass')], reviewComments });
  await ruled.run();
  assert.equal(ruled.gate().state, 'success');
  assert.equal(ruled.gate().description, 'risk:checked: check passed; no reviewer finding stands — sensitive path src/auth/login.ts');
  const stands = checkedPr({ comments: [codexComment('H', true), verdict('ruling', 'H', 'stands'), verdict('check', 'H', 'pass')], reviewComments });
  await stands.run();
  assert.equal(stands.gate().state, 'failure');
  assert.equal(stands.gate().description, 'Ruling for this commit: a reviewer finding stands');
});

test('workflow: deleting the passing check verdict withdraws the pass (#21)', async () => {
  const passed = checkedPr({ comments: [codexComment('H'), verdict('check', 'H', 'pass')] });
  await passed.run();
  assert.equal(passed.gate().state, 'success');
  // The comment is deleted: the deleted event runs the gate, which no longer lists it.
  const gone = checkedPr({ event: 'issue_comment', action: 'deleted', comments: [codexComment('H')] });
  await gone.run();
  assert.equal(gone.gate().state, 'pending');
  assert.equal(gone.gate().description, 'risk:checked: waiting for the check of this commit — sensitive path src/auth/login.ts');
  // the same for a covering ruling: the answered PR goes back to waiting for human-approved
  const codexBot = { login: 'chatgpt-codex-connector[bot]' };
  const reviewComments = [
    { id: 1, user: codexBot, body: '![P1 Badge](https://img.shields.io/badge/P1-orange) problem', commit_id: 'H', original_commit_id: 'C1', created_at: '2026-11-06T09:00:00Z' },
    { id: 101, in_reply_to_id: 1, user: { login: OWNER }, body: 'Fixed in C3.', commit_id: 'H', original_commit_id: 'C3', created_at: '2026-11-06T09:30:00Z' },
  ];
  const ruled = checkedPr({ comments: [codexComment('H', true), verdict('ruling', 'H', 'none-stand'), verdict('check', 'H', 'pass')], reviewComments });
  await ruled.run();
  assert.equal(ruled.gate().state, 'success');
  const unruled = checkedPr({ event: 'issue_comment', action: 'deleted', comments: [codexComment('H', true), verdict('check', 'H', 'pass')], reviewComments });
  await unruled.run();
  assert.equal(unruled.gate().description, 'risk:checked: waiting for human-approved — reviewer findings answered, not resolved — sensitive path src/auth/login.ts');
});

// ---- #31: trial, a pivotal_paths file whose issue names an approved spec ----
const TRIAL_OPS = 'agent_safe: true\npivotal_spec_check: true\npivotal_paths: ["src/pages/**"]\n';
const pivotalPr = (extra = {}) => harness({ headRef: 'claude/7', ops: TRIAL_OPS, files: [{ filename: 'src/pages/index.astro', status: 'modified', patch: '+x', additions: 1 }],
  issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'Builds specs/home.md.' }, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')], ...extra });

test('workflow: with the trial on, a pivotal file whose issue names an approved spec still waits for human-approved; the spec is read from the default branch for the summary only (#31, ended by decision 0026, #43)', async () => {
  const h = pivotalPr({ contents: { 'main:specs/home.md': '# Home\n\nStatus: approved (27 Nov)\n' } });
  await h.run();
  assert.equal(h.gate().description, 'risk:normal: waiting for human-approved — pivotal path src/pages/index.astro');
  assert.deepEqual(h.contentReads, ['main:specs/home.md']);
  assert.deepEqual(h.added, ['risk:normal']);
  assert.ok(h.summary.includes('spec named by the linked issue: specs/home.md (approved on the default branch)'), h.summary.join('\n'));
  // a passing check no longer passes it; the owner's approval of the head does
  const checked = pivotalPr({ contents: { 'main:specs/home.md': 'Status: approved\n' }, comments: [codexComment('H'), verdict('check', 'H', 'pass')] });
  await checked.run();
  assert.equal(checked.gate().state, 'pending');
  assert.equal(checked.gate().description, 'risk:normal: waiting for human-approved — pivotal path src/pages/index.astro');
  const approved = pivotalPr({ contents: { 'main:specs/home.md': 'Status: approved\n' }, labels: ['human-approved'], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await approved.run();
  assert.equal(approved.gate().state, 'success');
  assert.equal(approved.gate().description, 'human-approved and reviewed');
});

test('workflow: a draft, missing or unnamed spec leaves the pivotal file with the owner (#31)', async () => {
  const WAITING = 'risk:normal: waiting for human-approved — pivotal path src/pages/index.astro';
  const draft = pivotalPr({ contents: { 'main:specs/home.md': 'Status: draft\n' }, comments: [codexComment('H'), verdict('check', 'H', 'pass')] });
  await draft.run();
  assert.equal(draft.gate().description, WAITING);
  const missing = pivotalPr({});
  await missing.run();
  assert.equal(missing.gate().description, WAITING);
  // a spec that exists only at the PR's head is never read
  const onHead = pivotalPr({ contents: { 'H:specs/home.md': 'Status: approved\n' } });
  await onHead.run();
  assert.equal(onHead.gate().description, WAITING);
  assert.deepEqual(onHead.contentReads, ['main:specs/home.md']);
  const unnamed = pivotalPr({ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'No spec.' }, contents: { 'main:specs/home.md': 'Status: approved\n' } });
  await unnamed.run();
  assert.equal(unnamed.gate().description, WAITING);
  assert.deepEqual(unnamed.contentReads, []);
});

test('workflow: without pivotal_spec_check no spec is read and nothing changes (#31)', async () => {
  const h = pivotalPr({ ops: 'agent_safe: true\npivotal_paths: ["src/pages/**"]\n', contents: { 'main:specs/home.md': 'Status: approved\n' } });
  await h.run();
  assert.equal(h.gate().description, 'risk:normal: waiting for human-approved — pivotal path src/pages/index.astro');
  assert.deepEqual(h.contentReads, []);
  // with the key on, a PR that changes no pivotal file reads no spec either
  const other = pivotalPr({ files: code, contents: { 'main:specs/home.md': 'Status: approved\n' } });
  await other.run();
  assert.deepEqual(other.contentReads, []);
  assert.equal(other.gate().description, 'risk:agent (agent-safe) and reviewed');
});

test('caller issue filter: a body edit evaluates only when the issue names a spec before or after it (#31)', () => {
  const callerYml = fs.readFileSync(path.join(__dirname, '..', 'caller', 'pr-gate.yml'), 'utf8');
  assert.match(callerYml, /issues:\n\s+types: \[closed, reopened, labeled, unlabeled, edited\]/);
  const lines = callerYml.split('\n');
  const start = lines.findIndex((l) => /^\s+if: >-$/.test(l));
  const expr = lines.slice(start + 1).filter((l, i, a) => a.slice(0, i + 1).every((x) => /^\s{6}/.test(x))).join(' ');
  const contains = (hay, needle) => String(hay ?? '').toLowerCase().includes(String(needle).toLowerCase());
  const js = expr.replace(/github(\.\w+)+/g, (m) => m.replace(/\./g, '?.'));
  const run = (github) => Boolean(new Function('github', 'contains', `return (${js});`)(github, contains));
  const issue = (action, extra = {}) => run({ event_name: 'issues', event: { action, issue: { body: '' }, ...extra } });
  const edited = (body, from, more = {}) => issue('edited', { issue: { body, ...more }, changes: from === undefined ? { title: { from: 'Old' } } : { body: { from } } });
  // the spec link was added, removed, changed or kept
  assert.equal(edited('Builds specs/home.md.', 'No spec.'), true);
  assert.equal(edited('No spec.', 'Builds specs/home.md.'), true);
  assert.equal(edited('Builds specs/other.md.', 'Builds specs/home.md.'), true);
  assert.equal(edited('Builds specs/home.md. More text.', 'Builds specs/home.md.'), true);
  // no spec named on either side, or the body did not change: skipped (no runner starts)
  assert.equal(edited('Reworded.', 'Worded.'), false);
  assert.equal(edited('Builds specs/home.md.', undefined), false);
  assert.equal(edited('Builds specs/home.md.', ''), true);
  // a pull request is an issue to this event: never evaluated from here
  assert.equal(edited('Builds specs/home.md.', 'x', { pull_request: { url: 'x' } }), false);
  // the earlier issue rules are unchanged
  assert.equal(issue('closed'), true);
  assert.equal(issue('reopened'), true);
  for (const l of ['ready', 'in-progress', 'pivotal']) assert.equal(issue('labeled', { label: { name: l } }), true, l);
  assert.equal(issue('labeled', { label: { name: 'size:S' } }), false);
});

test('workflow: a spec that stops being approved withdraws the pivotal pass on the push of the spec (#31)', async () => {
  // The check passed while the spec was approved; the spec is then set back to draft on the default branch.
  const args = { event: 'push', pushRef: 'refs/heads/main', issueEvent: { repository: { default_branch: 'main' } }, openPrs: [{ number: 1, head: { ref: 'claude/7' }, body: '' }],
    comments: [codexComment('H'), verdict('check', 'H', 'pass')], contents: { 'main:specs/home.md': 'Status: draft\n' } };
  const h = pivotalPr(args);
  await h.run();
  assert.equal(h.gate().state, 'pending');
  assert.equal(h.gate().description, 'risk:normal: waiting for human-approved — pivotal path src/pages/index.astro');
  // and an issue whose body no longer names the spec does the same on the issue event
  const edited = pivotalPr({ event: 'issues', issueEvent: { action: 'edited', issue: { number: 7 } }, openPrs: [{ number: 1, head: { ref: 'claude/7' }, body: '' }],
    issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'No spec any more.' }, comments: [codexComment('H'), verdict('check', 'H', 'pass')], contents: { 'main:specs/home.md': 'Status: approved\n' } });
  await edited.run();
  assert.equal(edited.gate().description, 'risk:normal: waiting for human-approved — pivotal path src/pages/index.astro');
});

// ---- package.json that only changes ordinary scripts (#34) ------------------
const PJ_HEAD = 'c'.repeat(40);
const PJ_PRBASE = 'd'.repeat(40);
const PJ_MERGE = 'e'.repeat(40);
const pjBase = `${JSON.stringify({ name: 'x', scripts: { test: 'node --test a.test.js' }, devDependencies: { a: '1.0.0' } }, null, 2)}\n`;
const pjScripts = `${JSON.stringify({ name: 'x', scripts: { test: 'node --test a.test.js b.test.js' }, devDependencies: { a: '1.0.0' } }, null, 2)}\n`;
const pjDeps = `${JSON.stringify({ name: 'x', scripts: { test: 'node --test a.test.js' }, devDependencies: { a: '2.0.0' } }, null, 2)}\n`;
const pjFile = (filename = 'package.json', extra = {}) => ({ filename, status: 'modified', patch: '-a\n+b', additions: 1, deletions: 1, ...extra });
const pjPr = (extra = {}) => harness({ headSha: PJ_HEAD, baseSha: PJ_PRBASE, mergeBase: PJ_MERGE, headRef: 'claude/7', ops: 'agent_safe: true\n',
  issue: { number: 7, state: 'open', labels: [{ name: 'ready' }] }, files: [pjFile()], comments: [codexComment(PJ_HEAD)], runs: [run(PJ_HEAD, '2026-11-06T09:00:00Z')],
  contents: { [`${PJ_HEAD}:package.json`]: pjScripts, [`${PJ_MERGE}:package.json`]: pjBase }, ...extra });
const PJ_WAIT = 'risk:normal: waiting for human-approved — dependency or package-manager file package.json';

test('workflow: a scripts-only package.json is risk:agent, read by SHA at the head and the merge base, with a summary line (#34)', async () => {
  const h = pjPr();
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.equal(h.gate().description, 'risk:agent (agent-safe) and reviewed');
  assert.deepEqual(h.added, ['risk:agent']);
  // One compare of the PR's base and head SHAs; reads at the head SHA and the merge base, never a branch name.
  assert.deepEqual(h.compares, [`${PJ_PRBASE}...${PJ_HEAD}`]);
  assert.deepEqual(h.contentReads, [`${PJ_HEAD}:package.json`, `${PJ_MERGE}:package.json`]);
  assert.ok(h.summary.includes('package.json: only scripts changed (not a dependency change)'));
});

test('workflow: the re-check after a pass makes no new compare or read (#34)', async () => {
  // The re-check runs (the first pass is published, then everything is gathered again): the issue changes on the
  // second read so the re-check publishes a new result, and still no file is read twice.
  let reads = 0;
  const h = pjPr();
  const before = { number: 7, state: 'open', labels: [{ name: 'ready' }] };
  h.github.rest.issues.get = async () => ({ data: reads++ === 0 ? before : { ...before, labels: [{ name: 'ready' }, { name: 'pivotal' }] } });
  await h.run();
  assert.deepEqual(h.written.filter((x) => x.context === 'review-gate').map((x) => x.state), ['success', 'pending']);
  assert.ok(reads >= 2);
  assert.deepEqual(h.compares, [`${PJ_PRBASE}...${PJ_HEAD}`]);
  assert.deepEqual(h.contentReads, [`${PJ_HEAD}:package.json`, `${PJ_MERGE}:package.json`]);
  // An unchanged pass is re-checked too, with no new calls.
  const same = pjPr();
  let gets = 0; const get = same.github.rest.pulls.get;
  same.github.rest.pulls.get = async (a) => { gets++; return get(a); };
  await same.run();
  assert.equal(gets, 2);
  assert.equal(same.compares.length, 1);
  assert.equal(same.contentReads.length, 2);
});

test('workflow: no package.json changed, or no agent-safe tier, agent branch or issue: nothing is compared or read (#34)', async () => {
  const code34 = pjPr({ files: [{ filename: 'src/app.ts', status: 'modified', patch: '+x', additions: 1 }] });
  await code34.run();
  assert.deepEqual(code34.compares, []);
  assert.deepEqual(code34.contentReads, []);
  assert.deepEqual(code34.added, ['risk:agent']);
  for (const [why, extra] of [['tier off', { ops: 'agent_safe: false\n' }], ['person\'s branch', { headRef: 'feature/x' }], ['no issue', { issue: null }],
    ['lock file only', { files: [pjFile('package-lock.json')] }], ['added', { files: [pjFile('package.json', { status: 'added' })] }],
    ['renamed', { files: [pjFile('package.json', { status: 'renamed', previous_filename: 'old/package.json' })] }], ['empty patch', { files: [pjFile('package.json', { patch: '' })] }]]) {
    const h = pjPr(extra);
    await h.run();
    assert.deepEqual(h.compares, [], why);
    assert.deepEqual(h.contentReads, [], why);
    assert.deepEqual(h.added, ['risk:normal'], why);
  }
});

test('workflow: a failed compare, a failed read, an unusable SHA or a dependency change keeps package.json with the owner (#34)', async () => {
  const cases = [
    ['compare fails', { mergeBase: undefined }, 0],
    ['merge base not a SHA', { mergeBase: 'main' }, 0],
    ['head read fails', { contents: { [`${PJ_MERGE}:package.json`]: pjBase } }, 2],
    ['base read fails', { contents: { [`${PJ_HEAD}:package.json`]: pjScripts } }, 2],
    ['over the size limit', { contents: { [`${PJ_HEAD}:package.json`]: { type: 'file', path: 'package.json', encoding: 'none', size: 2_000_000, content: '' }, [`${PJ_MERGE}:package.json`]: pjBase } }, 2],
    ['a symlink', { contents: { [`${PJ_HEAD}:package.json`]: { type: 'symlink', path: 'package.json', target: 'x' }, [`${PJ_MERGE}:package.json`]: pjBase } }, 2],
    ['a dependency changed', { contents: { [`${PJ_HEAD}:package.json`]: pjDeps, [`${PJ_MERGE}:package.json`]: pjBase } }, 2],
  ];
  for (const [why, extra, nReads] of cases) {
    const h = pjPr(extra);
    await h.run();
    assert.equal(h.gate().description, PJ_WAIT, why);
    assert.deepEqual(h.added, ['risk:normal'], why);
    assert.equal(h.contentReads.length, nReads, why);
    assert.ok(!h.summary.some((l) => /only scripts changed/.test(l)), why);
  }
  // A PR head or base that is not a commit SHA is never compared or read.
  const odd = pjPr({ headSha: 'H', comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')] });
  await odd.run();
  assert.deepEqual(odd.compares, []);
  assert.deepEqual(odd.contentReads, []);
  assert.equal(odd.gate().description, PJ_WAIT);
});

test('workflow: a nested app/package.json is read under its own path; the lock file beside it still holds the PR (#34)', async () => {
  const name = 'app/package.json';
  const h = pjPr({ files: [pjFile(name)], contents: { [`${PJ_HEAD}:${name}`]: pjScripts, [`${PJ_MERGE}:${name}`]: pjBase } });
  await h.run();
  assert.deepEqual(h.added, ['risk:agent']);
  assert.ok(h.summary.includes(`${name}: only scripts changed (not a dependency change)`));
  const lock = pjPr({ files: [pjFile('app/package-lock.json'), pjFile(name)], contents: { [`${PJ_HEAD}:${name}`]: pjScripts, [`${PJ_MERGE}:${name}`]: pjBase } });
  await lock.run();
  assert.equal(lock.gate().description, 'risk:normal: waiting for human-approved — dependency or package-manager file app/package-lock.json');
  assert.deepEqual(lock.contentReads, [`${PJ_HEAD}:${name}`, `${PJ_MERGE}:${name}`]);
});

// ---- S2 (issue #41): an approval survives an update from the base branch ------
const S2A = 'a'.repeat(40); // the head the owner approved
const S2B = 'b'.repeat(40); // the base-branch commit merged in
const S2B2 = '9'.repeat(40); // a later base-branch commit merged in
const S2M = 'c'.repeat(40); // the merge of S2B into S2A: the new head
const S2M2 = 'd'.repeat(40); // the merge of S2B2 into S2M
const S2TIP = 'f'.repeat(40); // the base branch tip
const S2P = '0'.repeat(40); // S2A's parent
const pc = (sha, ...parents) => ({ sha, author: { login: OWNER }, parents: parents.map((p) => ({ sha: p })) });
const s2file = (patch = '@@ -1,1 +1,1 @@\n-a\n+b', extra = {}) => ({ filename: 'src/app.ts', status: 'modified', patch, additions: 1, deletions: 1, changes: 2, ...extra });
const s2raw = (head = 'index 1111111..2222222 100644', name = 'src/app.ts') => `diff --git a/${name} b/${name}\n${head}\n--- a/${name}\n+++ b/${name}\n@@ -1,1 +1,1 @@\n-a\n+b\n`;
const NOT_ON = 'agent-safe tier not enabled for this repo';
const S2_CARRIED = `human-approved and reviewed — ${NOT_ON}; approved at aaaaaaa, since then only updates from main`;
const S2_STALE = `risk:normal: approval predates this commit; remove and re-add human-approved — ${NOT_ON}`;
const S2_BASE = {
  [`${S2B}...${S2TIP}`]: { status: 'ahead', behind_by: 0, ahead_by: 3 },
  [`${S2TIP}...${S2A}`]: { status: 'diverged', files: [s2file()] },
  [`${S2TIP}...${S2M}`]: { status: 'ahead', files: [s2file()] },
};
const S2_RAW = { [`${S2TIP}...${S2A}`]: s2raw('index 1111111..2222222 100644'), [`${S2TIP}...${S2M}`]: s2raw('index 3333333..4444444 100644') };
const s2Pr = (extra = {}) => harness({
  headSha: S2M, labels: ['human-approved'], comments: [codexComment(S2M)], baseTip: S2TIP,
  commits: [pc(S2A, S2P), pc(S2M, S2A, S2B)],
  runs: [run(S2A, '2026-11-06T09:00:00Z'), run(S2M, '2026-11-06T11:00:00Z')],
  timeline: [labelled('2026-11-06T10:00:00Z')],
  compareData: S2_BASE, rawDiffs: S2_RAW,
  ...extra,
});
const ALL_READS = [`${S2B}...${S2TIP}`, `${S2TIP}...${S2M}`, `${S2TIP}...${S2M} (diff)`, `${S2TIP}...${S2A}`, `${S2TIP}...${S2A} (diff)`];

test('workflow S2: an update from main with the same diff keeps the approval, says so, and repeats no read on the re-check', async () => {
  const h = s2Pr();
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.equal(h.gate().sha, S2M);
  assert.equal(h.gate().description, S2_CARRIED);
  // The base tip once; the earlier head's runs once (its own head's runs are read by every gather, as before);
  // one compare per merge (other parent on the base), then a compare and a raw diff per head, all by SHA.
  assert.deepEqual(h.refReads, ['heads/main']);
  assert.deepEqual(h.runReads.filter((s) => s === S2A), [S2A]);
  assert.deepEqual(h.compares, ALL_READS);
  assert.ok(h.summary.some((l) => l.startsWith(`human-approved carried over from ${S2A}: the head since changed only by updates from main`)));
  assert.equal(h.written.filter((x) => x.context === 'review-gate').length, 1);
});

const twoUpdates = (over = {}) => ({
  headSha: S2M2, comments: [codexComment(S2M2)],
  commits: [pc(S2A, S2P), pc(S2M, S2A, S2B), pc(S2M2, S2M, S2B2)],
  runs: [run(S2A, '2026-11-06T09:00:00Z'), run(S2M, '2026-11-06T10:30:00Z'), run(S2M2, '2026-11-06T11:00:00Z')],
  compareData: { ...S2_BASE, [`${S2B2}...${S2TIP}`]: { status: 'identical', behind_by: 0 }, [`${S2TIP}...${S2M2}`]: { files: [s2file()] } },
  rawDiffs: { ...S2_RAW, [`${S2TIP}...${S2M2}`]: s2raw() },
  ...over,
});

test('workflow S2: two updates in a row, from a base branch that is not main; every head on the way has the same diff', async () => {
  const B = 'release/2';
  const h = s2Pr(twoUpdates({ baseRef: B }));
  await h.run();
  assert.equal(h.gate().description, `human-approved and reviewed — ${NOT_ON}; approved at aaaaaaa, since then only updates from ${B}`);
  assert.deepEqual(h.refReads, [`heads/${B}`]);
  // The nearer head (S2M) was adopted after the approval, so the search goes on to S2A.
  assert.deepEqual(h.runReads.filter((s) => s !== S2M2), [S2M, S2A]);
  // Three heads compared: S2M2, S2M and S2A.
  assert.equal(h.compares.filter((c) => c.endsWith('(diff)')).length, 3);
});

test('workflow S2: the head the owner may have seen is held to the same diff (Codex P1: a skipped nearer head)', async () => {
  // S2M is an evil merge with a harmless-looking diff, and the owner labels it at 10:00; S2M2 merges the base
  // again and its diff equals S2A's. Whether S2M's adoption is missing, comes after the label, or cannot be
  // read, S2M's different diff stops the carry.
  const evil = { [`${S2TIP}...${S2M}`]: { files: [s2file('@@ -1,1 +1,1 @@\n-a\n+ok')] } };
  for (const [why, runs] of [
    ['no run found for the nearer head', [run(S2A, '2026-11-06T09:00:00Z'), run(S2M2, '2026-11-06T11:00:00Z')]],
    ['the nearer head adopted seconds after the label', [run(S2A, '2026-11-06T09:00:00Z'), run(S2M, '2026-11-06T10:00:05Z'), run(S2M2, '2026-11-06T11:00:00Z')]],
  ]) {
    const opts = twoUpdates({ runs });
    const h = s2Pr({ ...opts, compareData: { ...opts.compareData, ...evil } });
    await h.run();
    assert.equal(h.gate().description, S2_STALE, why);
    assert.ok(!h.compares.includes(`${S2TIP}...${S2A}`), why);
  }
  // A failed runs read on the nearer head stops before any compare.
  const failed = s2Pr(twoUpdates());
  const list = failed.github.rest.actions.listWorkflowRunsForRepo;
  failed.github.rest.actions.listWorkflowRunsForRepo = async (a) => { if (a.head_sha === S2M) throw Object.assign(new Error('boom'), { status: 502 }); return list(a); };
  await failed.run();
  assert.equal(failed.gate().description, S2_STALE);
  assert.deepEqual(failed.compares, []);
});

test('workflow S2: each fail-closed case keeps "approval predates this commit"', async () => {
  const B = S2_BASE;
  const cases = [
    // [why, harness options, reads made]
    ['a real change: the diff differs', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: [s2file('@@ -1,1 +1,1 @@\n-a\n+c')] } } }, 5],
    ['a merge with hand edits in another file (an evil merge)', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: [s2file(), { ...s2file(), filename: 'src/extra.ts' }] } },
      rawDiffs: { ...S2_RAW, [`${S2TIP}...${S2M}`]: s2raw() + s2raw(undefined, 'src/extra.ts') } }, 5],
    ['conflicts resolved differently by hand', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: [s2file('@@ -1,2 +1,2 @@\n x\n-a\n+b')] } } }, 5],
    ['the merge made the file executable', { rawDiffs: { ...S2_RAW, [`${S2TIP}...${S2M}`]: s2raw('old mode 100644\nnew mode 100755\nindex 3333333..4444444') } }, 5],
    ['the merge swapped the file for a symlink', { rawDiffs: { ...S2_RAW, [`${S2TIP}...${S2M}`]: s2raw('index 3333333..4444444 120000') } }, 5],
    ['the raw diff is unreadable (too large)', { rawDiffs: { ...S2_RAW, [`${S2TIP}...${S2M}`]: null } }, 3],
    ['the raw diff lists fewer files (cut)', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: [s2file(), { ...s2file(), filename: 'src/x.ts' }] } } }, 3],
    ['the other parent is not on the base (a merge of another branch)', { compareData: { ...B, [`${S2B}...${S2TIP}`]: { status: 'diverged', behind_by: 2 } } }, 1],
    ['the base check is inconsistent (diverged)', { compareData: { ...B, [`${S2B}...${S2TIP}`]: { status: 'diverged', behind_by: 0 } } }, 1],
    ['the base check is inconsistent (behind)', { compareData: { ...B, [`${S2B}...${S2TIP}`]: { status: 'ahead', behind_by: 1 } } }, 1],
    ['the base check fails', { compareData: { ...B, [`${S2B}...${S2TIP}`]: null } }, 1],
    ['the earlier diff is unreadable', { compareData: { ...B, [`${S2TIP}...${S2A}`]: null } }, 4],
    ['the head diff is unreadable', { compareData: { ...B, [`${S2TIP}...${S2M}`]: null } }, 2],
    ['300 files: the list may be cut off', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: Array.from({ length: 300 }, (_, i) => ({ ...s2file(), filename: `f${i}` })) } } }, 2],
    ['a missing patch', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: [{ ...s2file(), patch: undefined }] } } }, 2],
    ['a patch cut short', { compareData: { ...B, [`${S2TIP}...${S2M}`]: { files: [s2file('@@ -1,1 +1,1 @@\n-a', { additions: 1, deletions: 1 })] } } }, 2],
    ['the base tip is unreadable', { baseTip: undefined }, 0],
    ['a force push after the earlier head (A rewritten)', { timeline: [labelled('2026-11-06T10:00:00Z'), { event: 'head_ref_force_pushed', created_at: '2026-11-06T09:30:00Z' }] }, 0],
    ['a force push after the approval', { timeline: [labelled('2026-11-06T10:00:00Z'), { event: 'head_ref_force_pushed', created_at: '2026-11-06T10:30:00Z' }] }, 0],
    ['the base branch changed after the earlier head', { timeline: [labelled('2026-11-06T10:00:00Z'), { event: 'base_ref_changed', created_at: '2026-11-06T09:30:00Z' }] }, 0],
    ['the base branch changed after the approval', { timeline: [labelled('2026-11-06T10:00:00Z'), { event: 'base_ref_changed', created_at: '2026-11-06T10:30:00Z' }] }, 0],
    ['approval given before the earlier head was adopted', { timeline: [labelled('2026-11-06T08:00:00Z')] }, 0],
    ['the earlier head was never this PR\'s head', { runs: [run(S2A, '2026-11-06T09:00:00Z', 7), run(S2M, '2026-11-06T11:00:00Z')] }, 0],
    ['a real commit after the update', { headSha: 'e'.repeat(40), comments: [codexComment('e'.repeat(40))], commits: [pc(S2A, S2P), pc(S2M, S2A, S2B), pc('e'.repeat(40), S2M)] }, 0],
    ['merged the wrong way round', { commits: [pc(S2A, S2P), pc(S2M, S2B, S2A)] }, 0],
    ['the other parent is a commit of this PR', { commits: [pc(S2A, S2P), pc(S2B, S2P), pc(S2M, S2A, S2B)] }, 0],
    ['250 PR commits: the list may be cut off', { commits: [...Array.from({ length: 248 }, (_, i) => pc(i.toString(16).padStart(40, 'e'), S2P)), pc(S2A, S2P), pc(S2M, S2A, S2B)] }, 0],
  ];
  for (const [why, extra, nReads] of cases) {
    const h = s2Pr(extra);
    await h.run();
    assert.equal(h.gate().state, 'pending', why);
    assert.equal(h.gate().description, S2_STALE, why);
    assert.equal(h.compares.length, nReads, why);
    assert.ok(!h.summary.some((l) => /carried over/.test(l)), why);
  }
  // A label added through an app, or no approval at all: nothing is read.
  for (const [why, extra] of [['via an app', { timeline: [labelled('2026-11-06T10:00:00Z', { performed_via_github_app: { slug: 'claude' } })] }], ['no label', { labels: [] }]]) {
    const h = s2Pr(extra);
    await h.run();
    assert.equal(h.gate().state, 'pending', why);
    assert.deepEqual([h.refReads, h.compares], [[], []], why);
  }
});

test('workflow S2: an approval of the head itself reads nothing extra', async () => {
  const h = s2Pr({ runs: [run(S2A, '2026-11-06T08:00:00Z'), run(S2M, '2026-11-06T09:00:00Z')] });
  await h.run();
  assert.equal(h.gate().description, 'human-approved and reviewed');
  assert.deepEqual([h.refReads, h.compares], [[], []]);
  assert.ok(h.runReads.every((s) => s === S2M));
});

// ---- #43: the fixed list on the linked issue (decision 0026, answer 6a) ----
const DOCS = [{ filename: 'README.md', status: 'modified', patch: '+x', additions: 1 }];
const markPr = (extra = {}) => harness({ headRef: 'claude/7', ops: 'agent_safe: true\n', files: DOCS, comments: [codexComment('H')], runs: [run('H', '2026-11-06T09:00:00Z')],
  issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'Builds the page.' }, ...extra });
const WAIT43 = 'risk:normal: waiting for human-approved — ';
// From the cut-over on (gate.FIXED_LIST_LABEL_SINCE) unless a time is given.
const pivotalEvent = (event, at = '2026-12-21T08:00:00Z') => ({ event, label: { name: 'pivotal' }, actor: { login: OWNER }, created_at: at });

test('workflow: an unmarked linked issue changes nothing; its history is read and the summary says so (#43)', async () => {
  const h = markPr({ issueEvents: [{ event: 'labeled', label: { name: 'ready' } }] });
  await h.run();
  assert.equal(h.gate().state, 'success');
  assert.deepEqual(h.added, ['risk:low']);
  assert.ok(h.issueEventReads.length >= 1 && h.issueEventReads.every((n) => n === 7));
  assert.ok(h.summary.includes('fixed list: none on linked issue #7'), h.summary.join('\n'));
  // a code change still reaches risk:agent as before
  const agent = markPr({ files: code });
  await agent.run();
  assert.equal(agent.gate().description, 'risk:agent (agent-safe) and reviewed');
  // no linked issue: nothing read, nothing marked
  const none = markPr({ headRef: 'feature/x' });
  await none.run();
  assert.deepEqual([none.gate().state, none.issueEventReads], ['success', []]);
  assert.ok(!none.summary.some((l) => l.startsWith('fixed list')));
});

test('workflow: a linked issue labelled pivotal holds a docs PR for human-approved, with no history read (#43)', async () => {
  const h = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }, { name: 'pivotal' }], body: 'Fixed list: L6' } });
  await h.run();
  assert.deepEqual([h.gate().state, h.gate().description], ['pending', `${WAIT43}fixed list L6: linked issue #7`]);
  assert.deepEqual(h.added, ['risk:normal']);
  assert.deepEqual(h.issueEventReads, []);
  assert.ok(h.summary.includes('fixed list L6: linked issue #7'), h.summary.join('\n'));
  // the line alone marks it too
  const line = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'Intro.\n\n**Fixed list:** L2' } });
  await line.run();
  assert.equal(line.gate().description, `${WAIT43}fixed list L2: linked issue #7`);
  // and the owner's approval of the head passes it
  const approved = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'pivotal' }], body: '' }, labels: ['human-approved'], timeline: [labelled('2026-11-06T10:00:00Z')] });
  await approved.run();
  assert.equal(approved.gate().state, 'success');
});

test('workflow: an old-meaning pivotal label (before the cut-over) is cleared by taking it off; still on, it marks (#43)', async () => {
  const removed = markPr({ issueEvents: [pivotalEvent('labeled', '2026-11-06T08:00:00Z'), pivotalEvent('unlabeled', '2026-12-21T09:00:00Z')] });
  await removed.run();
  assert.deepEqual([removed.gate().state, removed.added], ['success', ['risk:low']]);
  assert.ok(removed.summary.includes('fixed list: none on linked issue #7'), removed.summary.join('\n'));
  const stillOn = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'pivotal' }], body: '' }, issueEvents: [pivotalEvent('labeled', '2026-11-06T08:00:00Z')] });
  await stillOn.run();
  assert.equal(stillOn.gate().description, `${WAIT43}fixed list: linked issue #7`);
  // an event with no readable time counts
  const noTime = markPr({ issueEvents: [pivotalEvent('labeled', undefined), pivotalEvent('unlabeled')].map((e, i) => (i === 0 ? { ...e, created_at: null } : e)) });
  await noTime.run();
  assert.equal(noTime.gate().description, `${WAIT43}fixed list: linked issue #7`);
});

test('workflow: the body is read once per gather; an over-long body marks (#43)', async () => {
  const h = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: 'x'.repeat(70000) } });
  await h.run();
  assert.deepEqual([h.gate().description, h.issueEventReads], [`${WAIT43}fixed list: body of linked issue #7 too long to read`, []]);
  const once = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'ready' }], body: '`Fixed list: L6`' } });
  await once.run();
  assert.equal(once.gate().description, `${WAIT43}fixed list L6: linked issue #7`);
});

test('workflow: taking pivotal off the issue does not clear a mark given from the cut-over on (#43)', async () => {
  const h = markPr({ issueEvents: [pivotalEvent('labeled'), pivotalEvent('unlabeled')] });
  await h.run();
  assert.deepEqual([h.gate().state, h.gate().description], ['pending', `${WAIT43}fixed list: linked issue #7`]);
  assert.deepEqual(h.added, ['risk:normal']);
  // the history is read case-insensitively, as is the label on the issue
  const upper = markPr({ issueEvents: [{ ...pivotalEvent('labeled'), label: { name: 'Pivotal' } }] });
  await upper.run();
  assert.equal(upper.gate().description, `${WAIT43}fixed list: linked issue #7`);
  const now = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'PIVOTAL' }], body: '' } });
  await now.run();
  assert.deepEqual([now.gate().description, now.issueEventReads], [`${WAIT43}fixed list: linked issue #7`, []]);
});

test('workflow: an issue or history that cannot be read marks the PR (#43)', async () => {
  const history = markPr({ issueEvents: null });
  await history.run();
  assert.equal(history.gate().description, `${WAIT43}fixed list: label history of linked issue #7 not readable`);
  // the issue itself (a 404 here: the harness has no issue #8)
  const missing = markPr({ headRef: 'claude/8' });
  await missing.run();
  assert.equal(missing.gate().description, `${WAIT43}fixed list: linked issue #8 not readable`);
  assert.deepEqual(missing.issueEventReads, []);
  // a pull request number is not an issue: nothing to mark
  const pr = markPr({ issue: { number: 7, state: 'open', labels: [{ name: 'pivotal' }], body: 'Fixed list: L6', pull_request: { url: 'x' } } });
  await pr.run();
  assert.equal(pr.gate().state, 'success');
  assert.deepEqual(pr.issueEventReads, []);
});

test('workflow: the mark is read in a repo without agent_safe or .ops.yml, which still read from the default branch only (#43)', async () => {
  for (const ops of [null, 'app: x\n']) {
    const h = markPr({ ops, issueEvents: [pivotalEvent('labeled')] });
    await h.run();
    assert.equal(h.gate().description, `${WAIT43}fixed list: linked issue #7`, String(ops));
    assert.ok(h.seenRefs.every((r) => r === 'main'));
    // unmarked, the docs PR is risk:low as before
    const clean = markPr({ ops });
    await clean.run();
    assert.equal(clean.gate().state, 'success', String(ops));
  }
});

test('workflow: marking the issue withdraws an earlier pass at once on the issue event (#43)', async () => {
  const h = markPr({ event: 'issues', issueEvent: { action: 'labeled', label: { name: 'pivotal' }, issue: { number: 7 } }, openPrs: [{ number: 1, head: { ref: 'claude/7' }, body: '' }],
    issue: { number: 7, state: 'open', labels: [{ name: 'ready' }, { name: 'pivotal' }], body: 'Fixed list: L6' } });
  await h.run();
  assert.deepEqual([h.gate().state, h.gate().description], ['pending', `${WAIT43}fixed list L6: linked issue #7`]);
});

test('workflow: a Claude review stands in while Codex says it is out, read from GitHub\'s own times (#52)', async () => {
  const codexBot = { login: 'chatgpt-codex-connector[bot]' };
  const failed = { ...codexComment('H', true, 'failed'), created_at: '2026-12-19T18:38:59Z', updated_at: '2026-12-19T18:42:46Z' };
  const limit = (at, updated = at) => ({ user: codexBot, created_at: at, updated_at: updated, body: 'You have reached your Codex usage limits for code reviews. You can see your limits in the dashboard.' });
  const said = limit('2026-12-19T18:42:50Z');
  const stood = verdict('standin-review', 'H', 'clear', OWNER, '2026-12-19T18:58:00Z');
  const pr = (comments, extra = {}) => checkedPr({ comments, runs: [run('H', '2026-12-19T18:42:42Z')], ...extra });
  const waiting = pr([failed, said]);
  await waiting.run();
  assert.deepEqual([waiting.gate().state, waiting.gate().description], ['pending', 'Waiting for a completed review of this commit — Codex says its usage limit is reached']);
  assert.ok(waiting.summary.includes('review: missing (Codex says its usage limit is reached)'));
  const checkNext = pr([failed, said, stood], { event: 'issue_comment', action: 'created' });
  await checkNext.run();
  assert.deepEqual([checkNext.gate().state, checkNext.gate().description], ['pending', 'risk:checked: waiting for the check of this commit — sensitive path src/auth/login.ts; Claude review stood in for Codex']);
  const passed = pr([failed, said, stood, verdict('check', 'H', 'pass', OWNER, '2026-12-19T19:10:00Z')]);
  await passed.run();
  assert.deepEqual([passed.gate().state, passed.gate().description], ['success', 'risk:checked: check passed and reviewed — sensitive path src/auth/login.ts; Claude review stood in for Codex']);
  assert.ok(passed.summary.includes('review: clear (Claude review stood in for Codex)'));
  // in portfolio-gate itself none counts (NO_STANDIN_REPOS): the name comes from GitHub's own context
  const own = pr([failed, said, stood, verdict('check', 'H', 'pass', OWNER, '2026-12-19T19:10:00Z')], { repoName: 'portfolio-gate' });
  await own.run();
  assert.deepEqual([own.gate().state, own.gate().description], ['pending', 'Waiting for a completed review of this commit — Codex says its usage limit is reached']);
  // the head arrived after the comment (this PR's first gate run on it), the comment was edited, or a force push came since
  for (const [comments, extra] of [
    [[failed, said, stood], { runs: [run('H', '2026-12-19T18:42:55Z')] }],
    [[failed, said, stood], { runs: [run('H', '2026-12-19T18:42:42Z', 7)] }],
    [[failed, limit('2026-12-19T18:42:50Z', '2026-12-19T18:50:00Z'), stood], {}],
    [[failed, said, stood], { timeline: [{ event: 'head_ref_force_pushed', created_at: '2026-12-19T18:43:00Z' }] }],
  ]) {
    const x = pr(comments, extra);
    await x.run();
    assert.deepEqual([x.gate().state, x.gate().description], ['pending', 'Waiting for a completed review of this commit']);
  }
});

// ---- changes the owner saved in his dashboard (#54) -------------------------
const crypto54 = require('node:crypto');
const SITE54 = crypto54.generateKeyPairSync('ed25519'); // of this run alone
const HEX54 = Buffer.from(SITE54.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
// The built gate as it will be with a key in it: that one line is all that changes.
const LIST54 = /^( *)const EDIT_KEYS = \[.*\];$/m;
const keyed54 = new AsyncFunction('github', 'context', 'core', 'require', body.join('\n').replace(LIST54, (_, room) => `${room}const EDIT_KEYS = ['${HEX54}'];`));
const sum54 = (kind, text) => crypto54.createHash(kind).update(text).digest('hex');
const two54 = (word) => ({ json: `{ "purpose": "${word} – café" }\n`, md: `# ${word} – café\n` });
const line54 = (from, to, ms) => {
  const prints = [from.json, from.md, to.json, to.md].map((t) => sum54('sha256', t)); const at = new Date(ms).toISOString();
  return `Dashboard signature: v1 ${at} ${prints.join(' ')} ${crypto54.sign(null, Buffer.from(['portfolio-ops vision edit v1', 'haynesj1/clear80', at, ...prints].join('\n')), SITE54.privateKey).toString('hex')}`;
};
const NOW54 = Date.parse('2026-12-23T12:00:00Z'); const [A54, B54, X54] = ['A', 'B', 'X'].map(two54);
const TIP54 = 'a'.repeat(40); const FORK54 = 'b'.repeat(40); const HEAD54 = 'c'.repeat(40); const MOVED54 = 'd'.repeat(40);
const VISION54 = ['docs/vision.json', 'docs/vision.md'].map((filename) => ({ filename, status: 'modified', patch: '+x', additions: 1, deletions: 1 }));
const WAITS54 = 'risk:normal: waiting for human-approved — protected path docs/vision.json';
// GitHub with the vision at each commit. `asked`: the variables of each query. `tips`: the default branch at each read, the last one from then on.
function signed54(t, { message = `Change the purpose\n\nDashboard edit: {}\n${line54(A54, B54, NOW54 - 60e3)}`, files = VISION54, tips = [TIP54], at = {}, mode = 0o100644, branch = 'main', graphql, author = OWNER, headRepo = { full_name: `${OWNER}/clear80` }, ...more } = {}) {
  t.mock.timers.reset(); t.mock.timers.enable({ apis: ['Date'], now: NOW54 });
  const texts = { [TIP54]: A54, [FORK54]: A54, [HEAD54]: B54, [MOVED54]: X54, ...at }; const asked = []; const queries = []; let reads = 0;
  const h = harness({ headSha: HEAD54, repoName: 'clear80', files, comments: [codexComment(HEAD54)], mergeBase: FORK54, baseRef: branch, headRef: 'vision-edit/0f3c9a7e-1b2d-4c5e-8f90-000000000001', commits: [{ sha: HEAD54, author: { login: OWNER }, commit: { message } }], ...more });
  const { get } = h.github.rest.pulls; h.github.rest.pulls.get = async (a) => { const r = await get(a); r.data.base.repo.default_branch = branch; r.data.user.login = author; r.data.head.repo = headRepo; return r; };
  h.github.rest.git.getRef = async ({ ref }) => { h.refReads.push(ref); const sha = tips[Math.min(reads, tips.length - 1)]; reads += 1; if (!sha) throw Object.assign(new Error('nf'), { status: 500 }); return { data: { object: { sha } } }; };
  const entry = (text) => ({ mode, oid: sum54('sha1', `blob ${Buffer.byteLength(text)}\0${text}`), object: { text } });
  h.github.graphql = graphql ?? (async (query, { owner, repo, ...oids }) => { queries.push(query); asked.push({ owner, repo, ...oids }); return { repository: Object.fromEntries(Object.entries(oids).map(([k, oid]) => [k, { json: entry(texts[oid].json), md: entry(texts[oid].md) }])) }; });
  return { ...h, asked, queries, said: () => h.summary.find((l) => l.startsWith("signed by Jordan's dashboard")) };
}

test('workflow: a PR that is exactly what the owner saved passes, by files read at three commits and once more after the pass (#54)', async (t) => {
  const h = signed54(t); await h.run(keyed54);
  assert.deepEqual(h.written.map((s) => [s.state, s.description, s.sha]), [['success', "risk:normal: signed by Jordan's dashboard, and reviewed", HEAD54]]);
  assert.deepEqual([h.added, h.removed], [['risk:normal'], []], 'its tier stays, and no human-approved is added'); assert.equal(h.said(), "signed by Jordan's dashboard: yes, 1 saved change(s), and nothing else");
  const vars = { owner: OWNER, repo: 'clear80', tip: TIP54, fork: FORK54, head: HEAD54 }; assert.deepEqual([h.asked, h.refReads, h.compares], [[vars, vars], ['heads/main', 'heads/main'], [`${TIP54}...${HEAD54}`, `${TIP54}...${HEAD54}`]]);
  for (const part of ['json: file(path: "docs/vision.json") { mode oid object { ... on Blob { text } } }', 'md: file(path: "docs/vision.md") { mode oid', 'tip: object(oid: $tip) { ... on Commit {', 'fork: object(oid: $fork)', 'head: object(oid: $head)']) assert.ok(h.queries[0].includes(part), part);
  const master = signed54(t, { branch: 'master' }); await master.run(keyed54); assert.deepEqual([master.gate().state, master.refReads[0]], ['success', 'heads/master'], 'the default branch by its name');
});

test('workflow: without a key, without a signature or with another file nothing more is read, and all is as before (#54)', async (t) => {
  for (const [name, more, built, says] of [
    ['no key', {}, new AsyncFunction('github', 'context', 'core', 'require', body.join('\n').replace(LIST54, 'const EDIT_KEYS = [];')), /has no key/], ['no signature', { message: 'Change the purpose' }, keyed54, null], ['no message', { commits: [{ author: { login: OWNER } }] }, keyed54, null],
    ['another file too', { files: [...VISION54, { filename: 'docs/ideas.json', status: 'modified', patch: '+x', additions: 1 }] }, keyed54, /does more/], ['another base branch', { baseRef: 'develop' }, keyed54, null], ['a line that was changed', { message: line54(A54, B54, NOW54 - 60e3).replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, keyed54, /does not hold/], ['too old', { message: line54(A54, B54, NOW54 - 8 * 864e5) }, keyed54, /days old/],
    // Anybody can read a signature in a public repo and open a PR from a fork with it.
    ['another author, from a fork', { author: 'someone', headRepo: { full_name: 'someone/clear80' } }, keyed54, /not opened by the owner/], ['another author, on a branch of this repo', { author: 'someone' }, keyed54, /not opened by the owner/],
    ['the owner, from a fork', { headRepo: { full_name: `${OWNER}/clear80-1` } }, keyed54, /not in this repo/], ['the head repo is gone', { headRepo: null }, keyed54, /not in this repo/], ['the owner, on another branch', { headRef: 'feature/vision' }, keyed54, /not one for a change/],
  ]) {
    const h = signed54(t, more); if (name === 'another base branch') { const { get } = h.github.rest.pulls; h.github.rest.pulls.get = async (a) => { const r = await get(a); r.data.base.repo.default_branch = 'main'; return r; }; }
    await h.run(built); assert.deepEqual([h.gate().state, h.gate().description, h.asked, h.refReads, h.compares], ['pending', WAITS54, [], [], []], name);
    if (says) assert.match(h.said(), says, name); else if (name !== 'another base branch') assert.equal(h.said(), undefined, name); else assert.match(h.said(), /default branch/);
  }
});

test('workflow: a read that fails, a link, or a vision that moved on: his approval is asked as before (#54)', async (t) => {
  const failed = async () => { throw Object.assign(new Error('Could not resolve file for path docs/vision.md'), { errors: [] }); };
  for (const [name, more, says] of [
    ['the branch', { tips: [null] }, /could not be read/], ['the merge base', { mergeBase: undefined }, /could not be read/], ['the files', { graphql: failed }, /could not be read/], ['an answer with nothing in it', { graphql: async () => ({ repository: null }) }, /could not be read/], ['a commit that is not there', { graphql: async () => ({ repository: { tip: null, fork: null, head: null } }) }, /not ordinary files/],
    ['a link', { mode: 0o120000 }, /not ordinary files/], ['the default branch has another vision', { tips: [MOVED54] }, /has changed on the default branch/], ['other files at the head', { at: { [HEAD54]: X54 } }, /not what the last signature says/],
  ]) { const h = signed54(t, more); await h.run(keyed54); assert.deepEqual([h.written.length, h.gate().state, h.gate().description], [1, 'pending', WAITS54], name); assert.match(h.said(), says, name); }
});

test('workflow: the default branch moves between the pass and the re-check: the pass is taken back (#54)', async (t) => {
  const h = signed54(t, { tips: [TIP54, MOVED54] }); await h.run(keyed54);
  assert.deepEqual(h.written.map((s) => [s.state, s.description]), [['success', "risk:normal: signed by Jordan's dashboard, and reviewed"], ['pending', WAITS54]]); assert.match(h.said(), /has changed on the default branch/);
  // A move that leaves the vision as it is changes nothing.
  const other = signed54(t, { tips: [TIP54, MOVED54], at: { [MOVED54]: A54 } }); await other.run(keyed54); assert.deepEqual(other.written.map((s) => s.state), ['success']);
});

test('the built script stays under 120,000 bytes: GitHub\'s runner gets it as one value, and Linux takes 131,072 at most (#54)', () => {
  assert.equal(body.filter((l) => LIST54.test(l)).length, 1);
  const bytes = Buffer.byteLength(body.join('\n')); assert.ok(bytes > 100000 && bytes < 120000, `${bytes} bytes`);
});
