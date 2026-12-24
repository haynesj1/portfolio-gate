const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('./gate');

const OWNER = 'haynesj1';
const f = (filename, patch = '+x', extra = {}) => ({ filename, status: 'modified', patch, additions: 1, ...extra });
const codex = (sha, unresolved = false, status = 'completed') => ({
  author: 'chatgpt-codex-connector[bot]',
  body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","has_unresolved_findings":${unresolved},"status":"${status}"}} -->`,
});
const claudeVerdict = (sha, result = 'clear', author = 'claude[bot]') => ({ author, body: `<!-- review-verdict:v1 {"commit_sha":"${sha}","result":"${result}"} -->` });
const label = (at, extra = {}) => ({ event: 'labeled', label: 'human-approved', actor: OWNER, viaApp: false, at, ...extra });
const base = { author: OWNER, title: 'x', labels: [], files: [f('src/app.ts')], commitAuthors: [OWNER], labelEvents: [], feedback: [codex('H')], headSha: 'H', headAdoptedAt: '2026-11-06T10:00:00Z', owner: OWNER, draft: false };

// ---- risk classification -------------------------------------------------
test('docs-only and test-only additions are low risk', () => {
  assert.equal(g.classify({ ...base, files: [f('README.md'), f('docs/guide.md')] }).risk, 'low');
  assert.equal(g.classify({ ...base, files: [f('src/foo.test.ts', "+it('works', () => { expect(1).toBe(1) })")] }).risk, 'low');
});

test('protected paths, code, removed or skipped tests are normal risk', () => {
  for (const p of ['.github/workflows/ci.yml', 'AGENTS.md', 'CLAUDE.md', '.ops.yml', '.claude/settings.json', 'docs/vision.md', 'docs/vision.json', 'docs/decisions/0001-x.md']) {
    assert.equal(g.classify({ ...base, files: [f(p)] }).risk, 'normal', p);
    assert.equal(g.classifyFile(f(p)).why, `protected path ${p}`, p);
  }
  // checklist and spec files are no longer protected (decision 0028), but are never low on their own either
  for (const p of ['docs/features.json', 'specs/reveal.md']) {
    assert.equal(g.classify({ ...base, files: [f(p)] }).risk, 'normal', p);
    assert.deepEqual(g.classifyFile(f(p)), { low: false, why: `checklist or spec file ${p}` }, p);
  }
  assert.equal(g.classify({ ...base, files: [f('src/app.ts'), f('README.md')] }).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [f('tests/test_a.py', '-    assert x == 1')] }).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [f('e2e/a.spec.ts', "+test.skip('flaky', () => {})")] }).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [f('src/a.test.ts', '', { status: 'removed' })] }).risk, 'normal');
});

test('Dependabot: only pure patch bumps of manifests by Dependabot are low (Codex P1 #4)', () => {
  const dep = { ...base, author: 'dependabot[bot]', title: 'Bump vite from 5.4.1 to 5.4.9', commitAuthors: ['dependabot[bot]'] };
  assert.equal(g.classify({ ...dep, files: [f('package.json'), f('package-lock.json')] }).risk, 'low');
  assert.equal(g.classify({ ...dep, title: 'Bump anthropic from 1.8.0 to 2.3.0', files: [f('requirements.txt')] }).risk, 'normal');
  assert.equal(g.classify({ ...dep, commitAuthors: ['dependabot[bot]', OWNER], files: [f('package.json')] }).risk, 'normal');
  assert.equal(g.classify({ ...dep, files: [f('package.json'), f('src/app.ts')] }).risk, 'normal');
});

test('dead-code: deletions only is low; whole-file deletion or additions is normal', () => {
  const labels = ['type:dead-code'];
  assert.equal(g.classify({ ...base, labels, files: [f('src/a.ts', '-old', { additions: 0 })] }).risk, 'low');
  assert.equal(g.classify({ ...base, labels, files: [f('src/a.ts', '', { status: 'removed', additions: 0 })] }).risk, 'normal');
  assert.equal(g.classify({ ...base, labels, files: [f('src/a.ts', '+new')] }).risk, 'normal');
});

// ---- review evidence -------------------------------------------------------
test('Codex summary: only a completed clean review of the head clears', () => {
  const r = (fb) => g.reviewState({ ...base, feedback: fb });
  assert.equal(r([codex('H')]), 'clear');
  assert.equal(r([codex('H', null, 'running')]), 'missing');
  assert.equal(r([codex('H', true)]), 'blocking');
  for (const st of ['failed', 'cancelled', 'error', '']) assert.equal(r([codex('H', false, st)]), 'missing', st || '(none)');
  assert.equal(r([codex('OLD')]), 'missing');
});

test('a stale Codex summary neither clears nor blocks a fresh Claude verdict', () => {
  assert.equal(g.reviewState({ ...base, feedback: [codex('OLD', true), claudeVerdict('H')] }), 'clear');
});

test('arbitrary bot comments, reactions and "starting review" never count (Codex P1 #5)', () => {
  const r = (fb) => g.reviewState({ ...base, feedback: fb });
  assert.equal(r([{ author: 'claude[bot]', body: 'Starting review' }]), 'missing');
  assert.equal(r([{ author: 'chatgpt-codex-connector[bot]', body: '' }]), 'missing');
  assert.equal(r([claudeVerdict('OLD')]), 'missing');
  assert.equal(r([claudeVerdict('H', 'clear', OWNER)]), 'missing');
});

test('review:clear label no longer bypasses review (Codex P1 #3)', () => {
  assert.equal(g.reviewState({ ...base, labels: ['review:clear'], feedback: [] }), 'missing');
});

test('P0/P1 line findings: Claude ones block; Codex ones defer to its summary (so resolving works)', () => {
  const finding = { author: 'claude[bot]', commitId: 'H', body: '![P1 Badge](https://img.shields.io/badge/P1-orange)' };
  assert.equal(g.reviewState({ ...base, feedback: [codex('H'), finding] }), 'blocking');
  assert.equal(g.reviewState({ ...base, feedback: [codex('H'), { ...finding, commitId: 'OLD' }] }), 'clear');
  const codexFinding = { ...finding, author: 'chatgpt-codex-connector[bot]' };
  assert.equal(g.reviewState({ ...base, feedback: [codex('H', false), codexFinding] }), 'clear'); // thread resolved
  assert.equal(g.reviewState({ ...base, feedback: [codex('H', true), codexFinding] }), 'blocking');
  assert.equal(g.reviewState({ ...base, labels: ['review:blocking'] }), 'blocking');
});

test('review:override: owner can overrule blocking findings for the current commit only', () => {
  const ov = (at, extra = {}) => ({ event: 'labeled', label: 'review:override', actor: OWNER, viaApp: false, at, ...extra });
  const blocked = { ...base, files: [f('README.md')], feedback: [codex('H', true)], labels: ['review:override'] };
  assert.equal(g.decide({ ...blocked, labelEvents: [ov('2026-11-06T10:05:00Z')] }).state, 'success');
  assert.equal(g.decide({ ...blocked, labelEvents: [ov('2026-11-06T09:00:00Z')] }).state, 'failure'); // older commit
  assert.equal(g.decide({ ...blocked, labelEvents: [ov('2026-11-06T10:05:00Z', { viaApp: true })] }).state, 'failure'); // agent
  // Override does not replace approval for risk:normal PRs:
  const code = { ...base, feedback: [codex('H', true)], labels: ['review:override'], labelEvents: [ov('2026-11-06T10:05:00Z')] };
  assert.equal(g.decide(code).state, 'pending');
  assert.equal(g.decide({ ...code, labels: ['review:override', 'human-approved'], labelEvents: [ov('2026-11-06T10:05:00Z'), label('2026-11-06T10:06:00Z')] }).state, 'success');
});

// ---- approval ---------------------------------------------------------------
test('approval: owner label after this PR adopted the head approves', () => {
  assert.equal(g.humanApproved({ ...base, labels: ['human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')] }), true);
});

test('approval: label before this PR adopted the head (i.e. for an older commit) does not', () => {
  assert.equal(g.humanApproved({ ...base, labels: ['human-approved'], labelEvents: [label('2026-11-06T09:55:00Z')] }), false);
  assert.equal(g.humanApproved({ ...base, labels: ['human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')], headAdoptedAt: undefined }), false);
});

test('approval: label added via an app (agent), or an agent re-adding it last, does not', () => {
  const labels = ['human-approved'];
  assert.equal(g.humanApproved({ ...base, labels, labelEvents: [label('2026-11-06T10:05:00Z', { viaApp: true })] }), false);
  assert.equal(g.humanApproved({ ...base, labels, labelEvents: [label('2026-11-06T10:05:00Z'), label('2026-11-06T10:06:00Z', { viaApp: true })] }), false);
});

test('approval: a force push voids earlier approval, but re-approving afterwards works (Codex P1)', () => {
  const input = { ...base, labels: ['human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')] };
  assert.equal(g.humanApproved({ ...input, forcePushTimes: ['2026-11-06T10:10:00Z'] }), false);
  assert.equal(g.humanApproved({ ...input, forcePushTimes: ['2026-11-06T09:00:00Z'] }), true);
  const relabelled = { ...input, labelEvents: [label('2026-11-06T10:05:00Z'), { event: 'unlabeled', label: 'human-approved', actor: OWNER, at: '2026-11-06T10:11:00Z' }, label('2026-11-06T10:12:00Z')] };
  assert.equal(g.humanApproved({ ...relabelled, forcePushTimes: ['2026-11-06T10:10:00Z'] }), true);
});

// ---- decisions --------------------------------------------------------------
test('decide: end-to-end outcomes', () => {
  const docs = { ...base, files: [f('README.md')] };
  assert.equal(g.decide({ ...docs, feedback: [] }).state, 'pending');
  assert.equal(g.decide(docs).state, 'success');
  assert.equal(g.decide({ ...docs, draft: true }).state, 'pending');
  assert.equal(g.decide(base).state, 'pending');
  assert.equal(g.decide({ ...base, labels: ['human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')] }).state, 'success');
  assert.match(g.decide({ ...base, labels: ['human-approved'], labelEvents: [label('2026-11-06T09:00:00Z')] }).description, /predates/);
  assert.equal(g.decide({ ...base, feedback: [codex('H', true)], labels: ['human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')] }).state, 'failure');
  const dep = { ...base, author: 'dependabot[bot]', title: 'Bump a from 1.2.3 to 1.2.4', commitAuthors: ['dependabot[bot]'], files: [f('package.json')] };
  assert.equal(g.decide({ ...dep, feedback: [] }).state, 'pending');
  assert.equal(g.decide(dep).state, 'success');
});

// ---- agent-safe tier (portfolio-ops decision 0005) -----------------------
const OPS = `app: x
agent_safe: true   # on for this repo
agent_max_lines: 300
sensitive_paths:
  - "src/auth/**"
  - db/migrations/
pivotal_paths: ["src/routes/reveal/**"]
`;
const policy = g.parseOpsPolicy(OPS);
const queued = { number: 7, state: 'open', labels: ['ready', 'agent:claude'] };
const agentPr = { ...base, headRef: 'claude/7', policy, issue: queued, files: [f('src/app.ts', '+x', { additions: 20, deletions: 5 })] };
// The same policy with the checked tier switched off (issue #21): today's behaviour.
const policyOff = g.parseOpsPolicy(`${OPS}checked_tier: false\n`);
const offRisk = (over) => g.classify({ ...agentPr, policy: policyOff, ...over }).risk;

test('agent-safe: .ops.yml policy is parsed, off by default', () => {
  assert.deepEqual(policy, { agentSafe: true, maxLines: 300, sensitive: ['src/auth/**', 'db/migrations/'], pivotal: ['src/routes/reveal/**'], checkedTier: true, pivotalSpecCheck: false });
  assert.equal(g.parseOpsPolicy('app: x\n').agentSafe, false);
  assert.equal(g.parseOpsPolicy('').maxLines, 400);
});

test('agent-safe: globs match paths and directories', () => {
  assert.ok(g.globToRegExp('src/auth/**').test('src/auth/a/b.ts'));
  assert.ok(g.globToRegExp('db/migrations/').test('db/migrations/001.sql'));
  assert.ok(g.globToRegExp('*.sql').test('a.sql'));
  assert.ok(!g.globToRegExp('*.sql').test('dir/a.sql'));
  assert.ok(!g.globToRegExp('src/auth/**').test('src/authz.ts'));
});

test('agent-safe: linked issue from branch or Closes line', () => {
  assert.equal(g.linkedIssue('claude/12', ''), 12);
  assert.equal(g.linkedIssue('codex/fix-map', 'Closes #34\n...'), 34);
  assert.equal(g.linkedIssue('feature/x', 'nothing'), null);
});

test('agent-safe: a small agent PR for a queued issue is risk:agent and passes once reviewed', () => {
  assert.equal(g.classify(agentPr).risk, 'agent');
  const d = g.decide(agentPr);
  assert.equal(d.state, 'success');
  assert.match(d.description, /agent-safe/);
  assert.equal(g.decide({ ...agentPr, feedback: [] }).state, 'pending');
  assert.equal(g.decide({ ...agentPr, feedback: [codex('H', true)] }).state, 'failure');
});

test('agent-safe: each condition falls back to risk:normal (or risk:checked for its four reasons, #21)', () => {
  const normal = (over) => { const r = g.classify({ ...agentPr, ...over }).risk; assert.equal(offRisk(over), 'normal'); return r; };
  assert.equal(normal({ policy: g.parseOpsPolicy('app: x') }), 'normal');
  assert.equal(normal({ policy: null }), 'normal');
  assert.equal(normal({ headRef: 'feature/7' }), 'normal');
  assert.equal(normal({ issue: null }), 'normal');
  assert.equal(normal({ issue: { ...queued, state: 'closed' } }), 'normal');
  assert.equal(normal({ issue: { ...queued, labels: ['agent:claude'] } }), 'normal');
  assert.equal(normal({ issue: { ...queued, labels: ['ready', 'pivotal'] } }), 'normal');
  assert.equal(normal({ files: [f('src/auth/login.ts')] }), 'checked');
  assert.equal(normal({ files: [f('src/routes/reveal/+page.svelte')] }), 'normal');
  assert.equal(normal({ files: [f('package.json')] }), 'normal');
  assert.equal(normal({ files: [f('src/old.ts', '', { status: 'removed' })] }), 'checked');
  assert.equal(normal({ files: [f('src/a.test.ts', "-it('works', () => {})")] }), 'checked');
  assert.equal(normal({ files: [f('src/a.ts', '+x', { additions: 250, deletions: 51 })] }), 'checked');
  assert.equal(normal({ files: [f('.github/workflows/ci.yml')] }), 'normal');
  assert.equal(normal({ files: [f('AGENTS.md')] }), 'normal');
});

test('agent-safe: in-progress issue still counts as queued; tests added alongside code are fine', () => {
  assert.equal(g.classify({ ...agentPr, issue: { ...queued, labels: ['in-progress'] } }).risk, 'agent');
  assert.equal(g.classify({ ...agentPr, files: [f('src/a.ts'), f('src/a.test.ts', "+it('x', () => {})")] }).risk, 'agent');
});

test('agent-safe: comments and blank lines inside a path list keep the list going (Codex P1)', () => {
  const p = g.parseOpsPolicy(`agent_safe: true
sensitive_paths:
  - "src/auth/**"

  # payments too
  - src/payments/**   # trailing comment
pivotal_paths:
  - src/routes/reveal/**
`);
  assert.deepEqual(p.sensitive, ['src/auth/**', 'src/payments/**']);
  assert.deepEqual(p.pivotal, ['src/routes/reveal/**']);
  assert.equal(p.agentSafe, true);
  assert.equal(g.classify({ ...agentPr, policy: p, files: [f('src/payments/charge.ts')] }).risk, 'checked');
  assert.equal(g.classify({ ...agentPr, policy: { ...p, checkedTier: false }, files: [f('src/payments/charge.ts')] }).risk, 'normal');
});

test('agent-safe: unreadable policy syntax turns the tier off (fail closed)', () => {
  assert.equal(g.parseOpsPolicy('agent_safe: true\nsensitive_paths:\n  - a/**\n  b/**\n').agentSafe, false);
  assert.equal(g.parseOpsPolicy('agent_safe: true\nsensitive_paths: a/**\n').agentSafe, false);
  assert.equal(g.parseOpsPolicy('agent_safe: true\nsensitive_paths:\n  - a/**\nagent_max_lines: 200\n').maxLines, 200);
});

test('renames are judged on both the old and the new path (Codex P1)', () => {
  const ren = (from, to) => f(to, '+x', { status: 'renamed', previous_filename: from });
  const c = (files) => g.classify({ ...agentPr, files }).risk;
  assert.equal(c([ren('src/auth/login.ts', 'src/login.ts')]), 'checked');
  assert.equal(c([ren('src/login.ts', 'src/auth/login.ts')]), 'checked');
  assert.equal(offRisk({ files: [ren('src/auth/login.ts', 'src/login.ts')] }), 'normal');
  assert.equal(c([ren('src/routes/reveal/a.svelte', 'src/a.svelte')]), 'normal');
  assert.equal(c([ren('.github/workflows/ci.yml', 'ci.yml')]), 'normal');
  assert.equal(c([ren('src/a.ts', 'src/b.ts')]), 'agent');
  // docs tier: code renamed into docs is not a docs change
  assert.equal(g.classify({ ...base, files: [ren('src/x.ts', 'docs/x.md')] }).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [ren('docs/a.md', 'docs/b.md')] }).risk, 'low');
});

test('docs/features.json goes to the check (decision 0028): added, modified, removed, renamed, or alongside an agent-safe change', () => {
  const FJ = 'docs/features.json';
  const WHY = `checklist or spec file ${FJ}`;
  const ren = (from, to) => f(to, '+x', { status: 'renamed', previous_filename: from });
  for (const status of ['added', 'modified', 'removed']) {
    // a person's PR, or a repo without agent_safe: risk:normal, never risk:low as docs
    const r = g.classify({ ...base, files: [f(FJ, '+x', { status })] });
    assert.equal(r.risk, 'normal', status);
    assert.ok(r.reasons.includes(WHY), status);
    // an agent PR: risk:checked, naming the file
    const c = g.classify({ ...agentPr, files: [f(FJ, '+x', { status })] });
    assert.equal(c.risk, 'checked', status);
    assert.equal(c.agentWhy, WHY, status);
    assert.deepEqual(c.reasons, status === 'removed' ? [WHY, `file deleted: ${FJ}`] : [WHY], status);
  }
  for (const r of [ren('docs/checklist.json', FJ), ren(FJ, 'docs/old-features.json')]) {
    assert.equal(g.classify({ ...base, files: [r] }).risk, 'normal');
    assert.deepEqual(g.classify({ ...agentPr, files: [r] }), { risk: 'checked', reasons: [WHY], agentWhy: WHY });
  }
  // an agent PR that is otherwise risk:agent
  assert.deepEqual(g.classify({ ...agentPr, files: [...agentPr.files, f(FJ)] }), { risk: 'checked', reasons: [WHY], agentWhy: WHY });
  assert.equal(descOf({ files: [...agentPr.files, f(FJ)] }), `risk:checked: waiting for the check of this commit — ${WHY}`);
  // other files under docs/ are unchanged
  assert.equal(g.classify({ ...base, files: [f('docs/guide.md'), f('docs/data.json')] }).risk, 'low');
  assert.equal(g.classify({ ...base, files: [f('docs/features.json.bak')] }).risk, 'low');
  assert.equal(g.classify({ ...base, files: [f('docs/sub/features.json')] }).risk, 'low');
  assert.equal(g.classify({ ...base, files: [f('docs/guide.md', '', { status: 'removed' })] }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, files: [...agentPr.files, f('docs/guide.md')] }).risk, 'agent');
});

test('docs/vision.json is protected as docs/vision.md is (#50): alone, beside other files, added, modified, removed, renamed', () => {
  const ren = (from, to) => f(to, '+x', { status: 'renamed', previous_filename: from });
  const deleted = (p) => f(p, '-x', { status: 'removed', additions: 0, deletions: 1 });
  for (const V of ['docs/vision.md', 'docs/vision.json']) {
    const WHY = `protected path ${V}`;
    const cases = {
      added: [f(V, '+x', { status: 'added' })],
      modified: [f(V)],
      removed: [deleted(V)],
      'renamed to': [ren('docs/draft.txt', V)],
      'renamed from': [ren(V, 'docs/old-vision.txt')],
      'beside docs': [f('docs/guide.md'), f(V)],
      'beside the ideas and switches': [f('docs/ideas.json'), f(V), f('docs/switches.json')],
      'beside app code': [...agentPr.files, f(V)],
      'app code and a deleted vision': [...agentPr.files, deleted(V)],
      'beside the checklist': [f('docs/features.json'), f(V)],
    };
    for (const [name, files] of Object.entries(cases)) {
      // a person's PR, and an agent PR that every other rule would let through
      for (const pr of [base, agentPr]) assert.deepEqual(g.classify({ ...pr, files }), { risk: 'normal', reasons: [WHY], agentWhy: WHY }, `${V} ${name}`);
      // a clean review and a passing check do not pass it; the owner's approval does
      const input = { ...agentPr, files, feedback: [codex('H'), checkV('H', 'pass')] };
      assert.deepEqual([g.decide(input).state, g.decide(input).description], ['pending', `risk:normal: waiting for human-approved — ${WHY}`], `${V} ${name}`);
      assert.equal(g.decide({ ...input, labels: ['human-approved'], labelEvents: [label('2026-11-06T11:00:00Z')] }).state, 'success', `${V} ${name}`);
    }
    // a dead-code label does not make it risk:low
    assert.equal(g.classify({ ...base, labels: ['type:dead-code'], files: [f(V, '-x', { additions: 0, deletions: 1 })] }).risk, 'normal', V);
  }
  // from one form to the other: both paths are protected
  assert.deepEqual(g.classify({ ...base, files: [ren('docs/vision.md', 'docs/vision.json')] }).reasons, ['protected path docs/vision.json', 'protected path docs/vision.md']);
});

test('the tier of a PR with one file under docs/ alone: only the vision is protected (#50), and a look file is checked', () => {
  // [path, a person's PR, an agent PR]
  for (const [p, person, agent] of [
    ['docs/vision.md', 'normal', 'normal'],
    ['docs/vision.json', 'normal', 'normal'],
    ['docs/ideas.json', 'low', 'low'],
    ['docs/switches.json', 'low', 'low'],
    ['docs/features.json', 'normal', 'checked'],
    ['docs/readme.md', 'low', 'low'],
    ['docs/design/rate.md', 'normal', 'checked'],
    ['docs/design/rate.png', 'normal', 'checked'],
    // near names are not a look file
    ['docs/design.md', 'low', 'low'],
    ['docs/designs/rate.md', 'low', 'low'],
    ['docs/old/design/rate.md', 'low', 'low'],
    // near names are not the vision
    ['docs/vision.json.bak', 'low', 'low'],
    ['docs/vision-json', 'low', 'low'],
    ['docs/old-vision.json', 'low', 'low'],
    ['docs/sub/vision.json', 'low', 'low'],
    ['vision.json', 'normal', 'agent'],
    ['app/docs/vision.json', 'normal', 'agent'],
  ]) {
    assert.deepEqual([g.classify({ ...base, files: [f(p)] }).risk, g.classify({ ...agentPr, files: [f(p)] }).risk], [person, agent], p);
  }
});

test('files under specs/ go to the check (decision 0028), though specs/ reads as a test folder', () => {
  const why = (p) => `checklist or spec file ${p}`;
  const checked = (files, reasons) => assert.deepEqual(g.classify({ ...agentPr, files }), { risk: 'checked', reasons, agentWhy: reasons[0] });
  for (const p of ['specs/reveal.md', 'specs/sub/flow.md', 'specs/data.json', 'specs/reveal.test.ts']) {
    assert.equal(g.classify({ ...base, files: [f(p)] }).risk, 'normal', p);
    checked([f(p)], [why(p)]);
    assert.equal(offRisk({ files: [f(p)] }), 'normal', p);
  }
  // an added test or a Markdown file under specs/ would be risk:low as tests; here it is not
  const added = f('specs/a.test.ts', "+it('works', () => { expect(1).toBe(1) })", { status: 'added' });
  assert.equal(g.classify({ ...base, files: [added] }).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [f('specs/reveal.md', '+More.', { status: 'added' })] }).risk, 'normal');
  checked([added], [why('specs/a.test.ts')]);
  // a spec's status line, alongside code
  checked([...agentPr.files, f('specs/reveal.md', '-Status: draft\n+Status: approved', { deletions: 1 })], [why('specs/reveal.md')]);
  // a spec is prose: lines that look like a test, an assertion or a skip are not counted as tests
  checked([f('specs/reveal.md', '-Tap it (the pin) to open it.\n-We assert the map loads.\n+The review is pending', { deletions: 2 })], [why('specs/reveal.md')]);
  // a deleted spec is a deleted file, not a deleted test
  checked([f('specs/old.md', '', { status: 'removed', additions: 0 })], [why('specs/old.md'), 'file deleted: specs/old.md']);
  // a test file under specs/ still counts its tests
  checked([f('specs/a.test.ts', "-it('works', () => {})")], [why('specs/a.test.ts'), 'tests fell from the diff: 1 removed, 0 added']);
  // a dead-code PR on a spec is not risk:low
  const dead = { labels: ['type:dead-code'], files: [f('specs/reveal.md', '-old', { additions: 0 })] };
  assert.equal(g.classify({ ...base, ...dead }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, ...dead }).risk, 'checked');
  // only the top-level specs/ folder: elsewhere a specs/ folder is still a test folder
  assert.equal(g.classify({ ...base, files: [f('app/specs/x.md')] }).risk, 'low');
  assert.equal(g.classify({ ...base, files: [f('src/specs/a.test.ts', "+it('x', () => {})")] }).risk, 'low');
  assert.equal(g.classify({ ...base, files: [f('docs/specs.md')] }).risk, 'low');
});

test('a look file, the look the owner chose in a design sitting, goes to the check and is called by its name (portfolio-ops decision 0034)', () => {
  const LOOK = 'docs/design/rate.md'; const PIC = 'docs/design/rate.png';
  const WHY = `look file ${LOOK}`;
  const ren = (from, to) => f(to, '+x', { status: 'renamed', previous_filename: from });
  const deleted = f(LOOK, '-x', { status: 'removed', additions: 0, deletions: 1 });
  const queued = (files, over = {}) => g.classify({ ...agentPr, files, ...over });
  for (const status of ['added', 'modified']) assert.deepEqual(queued([f(LOOK, '+x', { status })]), { risk: 'checked', reasons: [WHY], agentWhy: WHY }, status);
  assert.deepEqual(queued([deleted]).reasons, [WHY, `file deleted: ${LOOK}`]);
  assert.deepEqual(queued([f(LOOK), f(PIC, '')]).reasons, [WHY, `look file ${PIC}`]);
  for (const r of [ren('docs/draft.md', LOOK), ren(LOOK, 'docs/old-look.md')]) assert.deepEqual(queued([r]).reasons, [WHY]);
  // beside app code, beside a spec (each called by its own name), and under a dead-code label
  assert.deepEqual(queued([...agentPr.files, f(LOOK)]), { risk: 'checked', reasons: [WHY], agentWhy: WHY });
  assert.deepEqual(queued([f('specs/rate.md'), f(LOOK)]).reasons, ['checklist or spec file specs/rate.md', WHY]);
  assert.equal(queued([f(LOOK, '-x', { additions: 0 })], { labels: ['type:dead-code'] }).risk, 'checked');
  // it passes on its check, not on the review alone, and on the owner's approval
  const state = (over) => { const r = g.decide({ ...agentPr, files: [f(LOOK)], feedback: [codex('H')], ...over }); return [r.state, r.description]; };
  assert.deepEqual(state({}), ['pending', `risk:checked: waiting for the check of this commit — ${WHY}`]);
  assert.deepEqual(state({ feedback: [codex('H'), checkV('H', 'pass')] }), ['success', `risk:checked: check passed and reviewed — ${WHY}`]);
  assert.equal(state({ labels: ['human-approved'], labelEvents: [label('2026-11-06T11:00:00Z')] })[0], 'success');
  // with no queued issue behind it, or beside the vision, it waits for the owner: a passing check is not enough
  const pass = { feedback: [codex('H'), checkV('H', 'pass')] };
  assert.deepEqual(state({ ...pass, issue: null }), ['pending', 'risk:normal: waiting for human-approved — no linked issue']);
  assert.deepEqual(state({ ...pass, files: [f(LOOK), f('docs/vision.json')] }), ['pending', 'risk:normal: waiting for human-approved — protected path docs/vision.json']);
});

test('a checklist or spec file passes on its check; with a protected path, a pivotal path or a marked issue it stays risk:normal (decision 0028)', () => {
  const FJ = f('docs/features.json');
  const SPEC = f('specs/reveal.md');
  const pass = [codex('H'), checkV('H', 'pass')];
  for (const rec of [FJ, SPEC]) {
    const WHY = `checklist or spec file ${rec.filename}`;
    const ok = g.decide({ ...agentPr, files: [...agentPr.files, rec], feedback: pass });
    assert.deepEqual([ok.state, ok.risk, ok.description], ['success', 'checked', `risk:checked: check passed and reviewed — ${WHY}`]);
    // the owner's approval still passes it without a check
    assert.equal(g.decide({ ...agentPr, files: [rec], labels: ['human-approved'], labelEvents: [label('2026-11-06T11:00:00Z')] }).state, 'success');
    const normal = (over, agentWhy, name) => {
      const r = g.classify({ ...agentPr, files: [rec], ...over });
      assert.equal(r.risk, 'normal', name);
      if (agentWhy) assert.equal(r.agentWhy, agentWhy, name);
      assert.equal(g.decide({ ...agentPr, files: [rec], ...over, feedback: pass }).state, 'pending', name);
    };
    for (const p of ['.github/workflows/ci.yml', 'AGENTS.md', 'CLAUDE.md', '.ops.yml', '.claude/settings.json', 'docs/vision.md', 'docs/vision.json', 'docs/decisions/0028-x.md']) {
      normal({ files: [rec, f(p)] }, `protected path ${p}`, p);
    }
    normal({ files: [rec, f('src/routes/reveal/x.ts')] }, 'pivotal path src/routes/reveal/x.ts', 'pivotal_paths file');
    normal({ issue: { ...queued, labels: ['ready', 'pivotal'] } }, 'linked issue is pivotal', 'issue labelled pivotal');
    normal({ fixedListIssue: readIssue({ labels: ['ready', 'pivotal'] }) }, 'fixed list: linked issue #7', 'pivotal on the linked issue');
    normal({ fixedListIssue: readIssue({ body: 'Fixed list: L3' }) }, 'fixed list L3: linked issue #7', 'Fixed list line');
    normal({ files: [rec, f('package.json')] }, null, 'dependency file');
    normal({ headRef: 'feature/x' }, 'not an agent branch', "a person's branch");
  }
});

// ---- second review for Codex PRs (portfolio-ops decision 0006) ------------
const verdictBy = (author, sha, result) => ({ author, body: `<!-- review-verdict:v1 {"commit_sha":"${sha}","result":"${result}"} -->` });
const codexPr = { ...agentPr, headRef: 'codex/7' };

test('codex PRs need a Claude review-verdict for the head commit as well as Codex', () => {
  assert.equal(g.decide(codexPr).state, 'pending');
  assert.match(g.decide(codexPr).description, /waiting for the Claude review/);
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy(OWNER, 'H', 'clear')] }).state, 'success');
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy('claude[bot]', 'H', 'clear')] }).state, 'success');
  // verdict for an older commit doesn't count; a blocking one fails
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy(OWNER, 'OLD', 'clear')] }).state, 'pending');
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy(OWNER, 'H', 'blocking')] }).state, 'failure');
  // Codex's own review is still required
  assert.equal(g.decide({ ...codexPr, feedback: [verdictBy(OWNER, 'H', 'clear')] }).state, 'pending');
  // someone else's verdict doesn't count
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy('someone', 'H', 'clear')] }).state, 'pending');
});

test('owner-account verdicts count only on codex/ PRs; Claude PRs are unchanged', () => {
  assert.equal(g.secondReview({ headRef: 'claude/7', feedback: [], headSha: 'H', owner: OWNER }), 'not-needed');
  assert.equal(g.decide(agentPr).state, 'success');
  // an owner "clear" can't stand in for Codex's review on a Claude PR
  assert.equal(g.decide({ ...agentPr, feedback: [verdictBy(OWNER, 'H', 'clear')] }).state, 'pending');
});

test('review:override by the owner overrules a blocking Claude review of a Codex PR', () => {
  const over = { ...codexPr, labels: ['review:override'], feedback: [codex('H'), verdictBy(OWNER, 'H', 'blocking')], labelEvents: [{ event: 'labeled', label: 'review:override', actor: OWNER, viaApp: false, at: '2026-11-06T11:00:00Z' }] };
  assert.equal(g.decide(over).state, 'success');
});

test('the owner approving a Codex PR stands in for a missing Claude review, not for Codex', () => {
  const approvedPr = { ...codexPr, labels: ['human-approved'], labelEvents: [label('2026-11-06T11:00:00Z')] };
  assert.equal(g.decide(approvedPr).state, 'success');
  assert.equal(g.decide({ ...approvedPr, feedback: [] }).state, 'pending');
  assert.equal(g.decide({ ...approvedPr, feedback: [codex('H'), verdictBy(OWNER, 'H', 'blocking')] }).state, 'failure');
});

// ---- second-round Codex findings --------------------------------------------
test('renaming a test out of test discovery is not agent-safe (Codex P2)', () => {
  const ren = (from, to, patch = '+x') => f(to, patch, { status: 'renamed', previous_filename: from });
  const c = (files) => g.classify({ ...agentPr, files }).risk;
  assert.equal(c([ren('tests/auth.test.ts', 'src/helper.ts')]), 'checked');
  assert.equal(c([ren('src/a.test.ts', 'src/b.test.ts', "-it('x', () => {})")]), 'checked');
  assert.equal(offRisk({ files: [ren('tests/auth.test.ts', 'src/helper.ts')] }), 'normal');
  assert.equal(c([ren('src/a.test.ts', 'src/b.test.ts')]), 'low'); // a plain test rename is already low risk
});

test('indentless YAML list items are read; stray lines turn the tier off (Codex P1)', () => {
  const p = g.parseOpsPolicy('agent_safe: true\nsensitive_paths:\n- src/auth/**\n- "db/"\npivotal_paths:\n- src/reveal/**\n');
  assert.deepEqual(p.sensitive, ['src/auth/**', 'db/']);
  assert.deepEqual(p.pivotal, ['src/reveal/**']);
  assert.equal(g.classify({ ...agentPr, policy: p, files: [f('src/auth/login.ts')] }).risk, 'checked');
  assert.equal(g.parseOpsPolicy('agent_safe: true\nsensitive_paths:\n- a/**\nnot a key\n').agentSafe, false);
});

test('on a Codex PR a Claude verdict alone never stands in for Codex review (Codex P2)', () => {
  const only = { ...codexPr, feedback: [verdictBy('claude[bot]', 'H', 'clear')] };
  assert.equal(g.reviewState(only), 'missing');
  assert.equal(g.decide(only).state, 'pending');
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy('claude[bot]', 'H', 'clear')] }).state, 'success');
  // Claude PRs: a claude[bot] verdict still counts as a review, as before
  assert.equal(g.reviewState({ ...agentPr, feedback: [verdictBy('claude[bot]', 'H', 'clear')] }), 'clear');
});

// ---- third-round Codex findings ---------------------------------------------
test('policy parser is an allowlist: quoted keys or other odd lines turn the tier off (Codex P2)', () => {
  assert.equal(g.parseOpsPolicy('agent_safe: true\n"sensitive_paths":\n  - src/auth/**\n').agentSafe, false);
  assert.equal(g.parseOpsPolicy('agent_safe: true\n  sensitive_paths:\n  - src/auth/**\n').agentSafe, false);
  assert.equal(g.parseOpsPolicy('agent_safe: true\nagent_max_lines: lots\n').agentSafe, false);
  // the real .ops.yml files (flow maps, inline comments) still parse
  const real = `# header
app: london-living-app
web: true
install: cd app && npm ci
data: { fetch: scripts/fetch_app_data.sh, into: data/processed/discovery }
coverage: ./gradlew testDebugUnitTest  # Kover/JaCoCo to be added
dead_code: { tool: knip, paths: [app], ignore: ["app/src/routes/**"] }
agent_safe: true
sensitive_paths:
  - "src/auth/**"
pivotal_paths: [src/routes/reveal/**]
`;
  const p = g.parseOpsPolicy(real);
  assert.equal(p.agentSafe, true);
  assert.deepEqual([p.sensitive, p.pivotal], [['src/auth/**'], ['src/routes/reveal/**']]);
});

test('on a Codex PR, overriding a blocking Claude verdict never stands in for Codex review (Codex P2)', () => {
  const overrideEvents = [{ event: 'labeled', label: 'review:override', actor: OWNER, viaApp: false, at: '2026-11-06T11:00:00Z' }];
  const noCodex = { ...codexPr, labels: ['review:override'], labelEvents: overrideEvents, feedback: [verdictBy('claude[bot]', 'H', 'blocking')] };
  assert.equal(g.reviewState(noCodex), 'missing');
  assert.equal(g.decide(noCodex).state, 'pending');
  // with Codex clear, the same override does overrule the Claude block
  assert.equal(g.decide({ ...noCodex, feedback: [codex('H'), verdictBy('claude[bot]', 'H', 'blocking')] }).state, 'success');
  // without the override, a blocking Claude verdict fails a Codex-cleared PR
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), verdictBy('claude[bot]', 'H', 'blocking')] }).state, 'failure');
});

test('on a Codex PR, a claude[bot] P0/P1 line finding blocks through the second review', () => {
  const line = { author: 'claude[bot]', commitId: 'H', body: '![P1 Badge](https://img.shields.io/badge/P1-orange) problem' };
  assert.equal(g.secondReview({ headRef: 'codex/7', feedback: [line, verdictBy('claude[bot]', 'H', 'clear')], headSha: 'H', owner: OWNER }), 'blocking');
  assert.equal(g.decide({ ...codexPr, feedback: [codex('H'), line, verdictBy(OWNER, 'H', 'clear')] }).state, 'failure');
});

test('lockfiles and package-manager config are never agent-safe (Codex P2)', () => {
  for (const name of ['npm-shrinkwrap.json', 'app/npm-shrinkwrap.json', 'bun.lockb', 'poetry.lock', 'go.sum', 'Cargo.lock', '.npmrc', '.yarnrc.yml', 'pnpm-workspace.yaml', '.nvmrc', 'gradle/wrapper/gradle-wrapper.properties', 'settings.gradle.kts']) {
    assert.equal(g.classify({ ...agentPr, files: [f(name, '+x', { additions: 50 })] }).risk, 'normal', name);
  }
  // the Dependabot path still only accepts real manifests
  assert.equal(g.classify({ author: 'dependabot[bot]', title: 'Bump x from 1.2.3 to 1.2.4', labels: [], commitAuthors: ['dependabot[bot]'], files: [f('.npmrc')] }).risk, 'normal');
  assert.equal(g.classify({ author: 'dependabot[bot]', title: 'Bump x from 1.2.3 to 1.2.4', labels: [], commitAuthors: ['dependabot[bot]'], files: [f('npm-shrinkwrap.json')] }).risk, 'low');
});

test('test removals are caught in any language and any file (Codex P2)', () => {
  // (issue #21: a removed or skipped test is a risk:checked reason; normal with the tier off)
  const c = (filename, patch) => { const files = [f(filename, patch, { additions: 0, deletions: 5 })]; const r = g.classify({ ...agentPr, files }).risk; if (r === 'checked') assert.equal(offRisk({ files }), 'normal'); return r; };
  assert.equal(c('internal/auth/login_test.go', '-func TestRejectInvalidToken(t *testing.T) {'), 'checked');
  assert.equal(c('internal/auth/login.go', '-\tif err != nil { t.Fatal(err) }'), 'checked');
  assert.equal(c('src/lib.rs', '-#[test]'), 'checked');
  assert.equal(c('spec/user_spec.rb', "-  it 'works' do"), 'checked');
  assert.equal(c('app/src/main/FooTest.kt', '-    @Test fun works() {}'), 'checked');
  assert.equal(c('src/thing.go', '+\tt.Skip("later")'), 'checked');
  assert.equal(c('src/a.py', '+@pytest.mark.xfail'), 'checked');
  // ordinary code edits still qualify
  assert.equal(c('src/app.ts', '-const x = 1;\n+const x = 2;'), 'agent');
  // Go test files are recognised as tests (added tests alone are low risk)
  assert.equal(g.classify({ ...base, files: [f('pkg/a_test.go', '+func TestNew(t *testing.T) {}')] }).risk, 'low');
});

test('the removed-test backstop skips Markdown files outside test paths', () => {
  const code = f('src/app.ts', '-const x = 1;\n+const x = 2;');
  const run = (file) => g.classify({ ...agentPr, files: [code, file] });
  const ren = (from, to, patch) => f(to, patch, { status: 'renamed', previous_filename: from });
  // Markdown outside test paths: prose that looks like a test line is not counted
  assert.equal(run(f('docs/guide.md', '-  "context": {')).risk, 'agent');
  assert.equal(run(f('notes.md', '-We assert that the cache is warm.')).risk, 'agent');
  assert.equal(run(f('docs/guide.md', '+The review is pending')).risk, 'agent');
  assert.equal(run(ren('docs/a.md', 'docs/b.md', '-  "context": {')).risk, 'agent');
  // the backstop still applies to everything else
  // (issue #21: a removed test is a risk:checked reason; a protected path never is)
  const kept = (file, why) => { const r = run(file); assert.equal(r.risk, why.startsWith('protected path') ? 'normal' : 'checked'); assert.equal(r.agentWhy, why); };
  // (issue #6: the reason is now the PR-wide count, not the file name)
  const fell = 'tests fell from the diff: 1 removed, 0 added';
  kept(f('src/a.ts', '-  "context": {'), fell);
  kept(f('docs/example.rs', '-  "context": {'), fell);
  kept(ren('src/a.rs', 'notes.md', '-#[test]'), fell);
  kept(ren('notes.md', 'src/a.rs', '-#[test]'), fell);
  kept(f('notes.MD', '-#[test]'), fell);
  kept(f('tests/README.md', "-it('works', () => {})"), fell);
  kept(f('docs/decisions/0009-x.md', '-  "context": {'), 'protected path docs/decisions/0009-x.md');
});

// ---- counted tests and assertions (issue #6) --------------------------------
const run6 = (...files) => g.classify({ ...agentPr, files });
const isAgent = (...files) => { const r = run6(...files); assert.equal(r.risk, 'agent', r.agentWhy); };
// Every reason here is a removed or skipped test: risk:checked, and risk:normal with the tier off (#21).
const keptOut = (why, ...files) => { const r = run6(...files); assert.equal(r.risk, 'checked'); assert.equal(r.agentWhy, why); assert.equal(offRisk({ files }), 'normal'); };
const ren6 = (from, to, patch = '+x') => f(to, patch, { status: 'renamed', previous_filename: from });
const realTest = "-it('doubles', () => {\n-  expect(double(2)).toBe(4);\n-});";

test('counting: each kind is counted on its own, and a removed line is counted wherever REMOVED_TEST_LINE matches', () => {
  assert.deepEqual(g.countTestLines("-it('a', () => {\n-  expect(a).toBe(1);\n+it('b', () => expect(b).toBe(2));\n+const x = 1;"),
    { tests: { removed: 1, added: 1 }, assertions: { removed: 1, added: 1 } });
  const lines = ["it('x'", 'test("x"', "describe('x'", "context 'x'", 'def test_x():', '@Test fun x()', 'func TestX(t *testing.T) {', '#[test]', '#[tokio::test]',
    't.Run("x", f)', 'expect(x)', 'expect { x }', 'assert x == 1', 'assert_eq!(a, b)', 't.Errorf("x")', 't.Fatal(err)', 'XCTAssertEqual(a, b)', 'require.NoError(t, err)',
    '"context": {', 'if (/x/.test(s))', 'const y = 1;', '--x'];
  for (const l of lines) {
    const n = g.countTestLines(`-${l}`);
    assert.equal(n.tests.removed + n.assertions.removed > 0, g.REMOVED_TEST_LINE.test(`-${l}`), l);
  }
  // CRLF patches split the same way
  assert.equal(g.countTestLines("-it('a')\r\n-it('b')\r\n").tests.removed, 2);
});

test('counting: an edited assertion, a renamed test, or a test moved between files is risk:agent', () => {
  isAgent(f('src/a.test.ts', '-  expect(x).toBe(1);\n+  expect(x).toBe(2);'));
  isAgent(f('src/a.test.ts', "-it('adds one', () => {\n+it('adds one to a number', () => {"));
  isAgent(f('tests/test_a.py', '-def test_old_name():\n+def test_new_name():'));
  isAgent(f('src/a.test.ts', realTest), f('src/b.test.ts', "+it('doubles', () => {\n+  expect(double(2)).toBe(4);\n+});"));
  // the PR that prompted the issue: 1 test and 1 assertion removed, 5 and 10 added
  const added = Array.from({ length: 5 }, (_, i) => `+it('case ${i}', () => {\n+  expect(a${i}).toBe(1);\n+  expect(b${i}).toBe(2);\n+});`).join('\n');
  isAgent(f('src/a.test.ts', `${realTest}\n${added}`));
  // an edited inline Rust test balances within its own file
  isAgent(f('src/lib.rs', '-        assert_eq!(add(1, 1), 2);\n+        assert_eq!(add(2, 2), 4);'));
});

test('counting: a removed test, fewer assertions, a skip, a deleted or moved-out test file, or a removed inline #[test] is not risk:agent', () => {
  keptOut('tests fell from the diff: 1 removed, 0 added', f('src/a.test.ts', realTest));
  keptOut('assertions fell from the diff: 2 removed, 1 added', f('src/a.test.ts', '-  expect(a).toBe(1);\n-  expect(b).toBe(2);\n+  expect([a, b]).toEqual([1, 2]);'));
  keptOut('test skipped or narrowed in src/a.test.ts', f('src/a.test.ts', "-it('x', () => {\n+it.skip('x', () => {"));
  keptOut('test skipped or narrowed in src/a.test.ts', f('src/a.test.ts', "-it('x', () => {\n+xit('x', () => {"));
  keptOut('test file deleted: src/a.test.ts', f('src/a.test.ts', realTest, { status: 'removed', additions: 0 }));
  keptOut('test file moved out of tests: tests/a.test.ts', ren6('tests/a.test.ts', 'src/a.ts'));
  // still a test path, but no longer a name the runner finds (with a code change, so not risk:low)
  keptOut('test file moved out of tests: tests/a.test.ts', f('src/app.ts'), ren6('tests/a.test.ts', 'tests/a.ts'));
  keptOut('tests fell from the diff: 1 removed, 0 added', f('src/lib.rs', '-#[test]\n-fn adds() {\n-    assert_eq!(add(1, 1), 2);\n-}'));
  // a test moved into a file that is deleted elsewhere in the PR is still a deleted file
  keptOut('test file deleted: src/b.test.ts', f('src/a.test.ts', "+it('x', () => {})"), f('src/b.test.ts', "-it('x', () => {})", { status: 'removed' }));
});

test('counting: gaming the count', () => {
  const fell = 'tests fell from the diff: 1 removed, 0 added';
  // a removed real test offset by an added trivial assertion: the test count still falls
  keptOut(fell, f('src/a.test.ts', `${realTest}\n+  expect(true).toBe(true);`));
  // "tests" added in Markdown, in a file no runner executes, or in a fixture don't count
  keptOut(fell, f('src/a.test.ts', realTest), f('docs/notes.md', "+it('doubles', () => {\n+  expect(double(2)).toBe(4);"));
  keptOut(fell, f('src/a.test.ts', realTest), f('src/unused.ts', "+it('doubles', () => {\n+  expect(double(2)).toBe(4);"));
  keptOut(fell, f('src/a.test.ts', realTest), f('tests/notes.md', "+it('doubles', () => {\n+  expect(double(2)).toBe(4);"));
  keptOut(fell, f('src/a.test.ts', realTest), f('testdata/sample.test.js', "+it('doubles', () => {\n+  expect(double(2)).toBe(4);"));
  // ordinary code that matches the patterns never offsets a removed test
  keptOut(fell, f('src/a.test.ts', realTest), f('src/a.ts', '+if (/x/.test(s)) assert(ok);\n+  expect(y);'));
  keptOut(fell, f('src/lib.rs', '-#[test]'), f('src/lib.rs', '+    let v = read().context("read failed")?;'));
  keptOut(fell, f('src/a.test.ts', `${realTest}\n+  expect(/x/.test(s)).toBe(true);`));
  // one kind never offsets the other
  keptOut('tests fell from the diff: 2 removed, 0 added', f('src/a.test.ts', "-it('a', () => {})\n-it('b', () => {})\n+  expect(a).toBe(1);\n+  expect(b).toBe(1);"));
  keptOut('assertions fell from the diff: 1 removed, 0 added', f('src/a.test.ts', "-  expect(a).toBe(1);\n+it('a', () => {})"));
  // a removed describe block counts its own line and every test in it
  const block = "-describe('suite', () => {\n-  it('a', () => {})\n-  it('b', () => {})\n-});";
  keptOut('tests fell from the diff: 3 removed, 2 added', f('src/a.test.ts', `${block}\n+it('c', () => {})\n+it('d', () => {})`));
  // comment lines don't count when added (they still count when removed)
  keptOut(fell, f('src/a.test.ts', "-it('a', () => {})\n+// it('a', () => {})"));
  keptOut('assertions fell from the diff: 1 removed, 0 added', f('tests/test_a.py', '-    assert x == 1\n+    # assert x == 1'));
  keptOut('tests fell from the diff: 1 removed, 0 added', f('src/a.test.ts', "-// it('a', () => {})"));
  // a rename cannot change which side counts
  keptOut(fell, ren6('src/a.rs', 'notes.md', '-#[test]'), f('src/b.test.ts', '+x'));
  keptOut('test file moved out of tests: src/b.test.ts', f('src/a.test.ts', realTest), ren6('src/b.test.ts', 'docs/b.md', "+it('doubles', () => {})"));
  keptOut(fell, f('src/a.test.ts', realTest), ren6('docs/b.md', 'src/b.md', "+it('doubles', () => {})"));
  // a file renamed into a runnable test name counts in full
  isAgent(f('src/a.test.ts', realTest), ren6('docs/b.md', 'src/b.test.ts', "+it('doubles', () => {\n+  expect(double(2)).toBe(4);"));
});

test('counting: what the count cannot tell (pinned so a change is deliberate)', () => {
  // a real test replaced by a trivial one in a runnable test file
  isAgent(f('src/a.test.ts', `${realTest}\n+it('works', () => {\n+  expect(true).toBe(true);\n+});`));
  // two removed tests offset by an added (empty) describe and one test
  isAgent(f('src/a.test.ts', "-it('a', () => {})\n-it('b', () => {})\n+describe('suite', () => {\n+  it('c', () => {})\n+});"));
});

test('counting: classifyFile and risk:low are unchanged by the count', () => {
  assert.equal(g.classify({ ...base, files: [f('src/a.test.ts', '-  expect(x).toBe(1);\n+  expect(x).toBe(2);')] }).risk, 'normal');
  assert.equal(g.classifyFile(f('src/a.test.ts', "-it('a', () => {})\n+it('b', () => {})")).why, 'test or assertion removed in src/a.test.ts');
  assert.equal(g.classify({ ...base, files: [f('src/a.test.ts', "+it('b', () => {})")] }).risk, 'low');
});

// ---- real app .ops.yml files (copied into gate/fixtures) -------------------
test('every real app .ops.yml parses: today without the tier, and with the proposed policy', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const dir = path.join(__dirname, 'fixtures');
  for (const name of fs.readdirSync(dir)) {
    const p = g.parseOpsPolicy(fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.equal(p.invalid, undefined, `${name}: ${p.invalid}`);
    assert.equal(p.agentSafe, name.includes('.agent-safe.'), name);
  }
  const london = g.parseOpsPolicy(fs.readFileSync(path.join(dir, 'london-living-app.agent-safe.ops.yml'), 'utf8'));
  assert.ok(london.sensitive.includes('app/src/lib/scoring/') && london.pivotal.includes('app/src/lib/components/QuizFlow.svelte'));
});

// ---- status description says which rule kept a PR out of risk:agent ------
const WAIT = 'risk:normal: waiting for human-approved';
const STALE = 'risk:normal: approval predates this commit; remove and re-add human-approved';
const descOf = (over) => g.decide({ ...agentPr, ...over }).description;

test('description: each agentSafe rule names itself after the unchanged fixed text', () => {
  const cases = [
    [{ policy: g.parseOpsPolicy('app: x') }, 'agent-safe tier not enabled for this repo'],
    [{ headRef: 'feature/7' }, 'not an agent branch'],
    [{ issue: null }, 'no linked issue'],
    [{ issue: { ...queued, state: 'closed' } }, 'linked issue is not open'],
    [{ issue: { ...queued, labels: ['agent:claude'] } }, 'linked issue was not queued (ready)'],
    [{ issue: { ...queued, labels: ['ready', 'pivotal'] } }, 'linked issue is pivotal'],
    [{ files: [f('package.json')] }, 'dependency or package-manager file package.json'],
    [{ files: [f('src/auth/login.ts')] }, 'sensitive path src/auth/login.ts'],
    [{ files: [f('src/routes/reveal/x.ts')] }, 'pivotal path src/routes/reveal/x.ts'],
    [{ files: [f('src/old.ts', '', { status: 'removed' })] }, 'file deleted: src/old.ts'],
    [{ files: [f('src/a.test.ts', "-it('works', () => {})")] }, 'tests fell from the diff: 1 removed, 0 added'],
    [{ files: [f('src/a.ts', '+x', { additions: 250, deletions: 51 })] }, '301 lines changed (cap 300)'],
  ];
  // Four of these put the PR in risk:checked (#21), which names the same reason;
  // with the checked tier off, every one reads exactly as before.
  const CHECKED = new Set(['sensitive path src/auth/login.ts', 'file deleted: src/old.ts', 'tests fell from the diff: 1 removed, 0 added', '301 lines changed (cap 300)']);
  for (const [over, why] of cases) {
    assert.equal(g.classify({ ...agentPr, ...over }).agentWhy, why);
    assert.equal(descOf(over), CHECKED.has(why) ? `risk:checked: waiting for the check of this commit — ${why}` : `${WAIT} — ${why}`);
    if (!over.policy) assert.equal(descOf({ policy: policyOff, ...over }), `${WAIT} — ${why}`);
  }
});

test('description: protected path, dependabot and dead-code reasons come from classify', () => {
  assert.equal(descOf({ files: [f('.github/workflows/ci.yml')] }), `${WAIT} — protected path .github/workflows/ci.yml`);
  const dep = { ...base, author: 'dependabot[bot]', title: 'Bump a from 1.2.3 to 1.3.0', commitAuthors: ['dependabot[bot]'], files: [f('package.json')] };
  assert.equal(g.decide(dep).description, `${WAIT} — dependency change that is not a pure Dependabot patch bump`);
  const dead = { ...base, labels: ['type:dead-code'], files: [f('src/a.ts', '+x', { additions: 3 })] };
  assert.equal(g.decide(dead).description, `${WAIT} — dead-code PR adds lines or deletes whole files`);
});

test('description: non-agent branch, and the stale-approval text keeps its prefix', () => {
  assert.equal(g.decide({ ...base, headRef: 'feature/x', policy, issue: queued }).description, `${WAIT} — not an agent branch`);
  const stale = g.decide({ ...agentPr, policy: null, labels: ['human-approved'], labelEvents: [label('2026-11-06T09:00:00Z')] }).description;
  assert.equal(stale, `${STALE} — agent-safe tier not enabled for this repo`);
});

test('description: a long reason is shortened so the fixed text is never cut and the total is at most 140', () => {
  const long = `src/routes/reveal/${'deeply/'.repeat(20)}component.ts`;
  for (const [over, fixed] of [[{}, WAIT], [{ labels: ['human-approved'], labelEvents: [label('2026-11-06T09:00:00Z')] }, STALE]]) {
    const d = g.decide({ ...agentPr, ...over, files: [f(long)] }).description;
    assert.ok(d.length <= 140, `${d.length}`);
    assert.ok(d.startsWith(`${fixed} — pivotal path …`), d);
    assert.ok(d.endsWith('/component.ts'), d);
  }
  // A non-path reason is cut at its end with an ellipsis.
  const d = g.decide({ ...agentPr, issue: null, headRef: `claude/${'9'.repeat(200)}`, policy: g.parseOpsPolicy('app: x') }).description;
  assert.ok(d.length <= 140 && d.startsWith(WAIT));
});

test('description: risk:low, risk:agent and other descriptions are unchanged, agentWhy is null', () => {
  const low = g.decide({ ...base, files: [f('README.md')] });
  assert.equal(low.description, 'risk:low and reviewed');
  assert.equal(low.agentWhy, null);
  const agent = g.decide(agentPr);
  assert.equal(agent.description, 'risk:agent (agent-safe) and reviewed');
  assert.equal(agent.agentWhy, null);
  assert.equal(g.decide({ ...agentPr, feedback: [] }).description, 'Waiting for a completed review of this commit');
  assert.equal(g.decide({ ...agentPr, draft: true }).description, 'Draft PR');
});

test('a Codex review with unresolved findings (any severity) fails with the unresolved-findings text', () => {
  const d = g.decide({ ...base, feedback: [codex('H', true)] });
  assert.equal(d.state, 'failure');
  assert.equal(d.description, 'Reviewer has unresolved findings on this commit (or review:blocking)');
});

// ---- answered reviewer findings (issue #14) --------------------------------
const CODEX_BOT = 'chatgpt-codex-connector[bot]';
const UNRESOLVED = 'Reviewer has unresolved findings on this commit (or review:blocking)';
const ANSWERED_WAIT = 'risk:normal: waiting for human-approved — reviewer findings answered, not resolved';
const ANSWERED_OK = 'human-approved; reviewer findings answered, not resolved';
const NO_TIER = 'agent-safe tier not enabled for this repo';
// A Codex line finding (thread root) and a reply in its thread.
const cFinding = (id, commit = `C${id}`, at = '2026-11-06T09:00:00Z', p = 'P1') => ({
  author: CODEX_BOT, id, commitId: 'H', originalCommitId: commit, createdAt: at,
  body: `**![${p} Badge](https://img.shields.io/badge/${p}-orange?style=flat)** Problem ${id}`,
});
const cReply = (to, { at = '2026-11-06T09:30:00Z', author = OWNER, id = to + 1000, commit = 'C9' } = {}) => ({
  author, id, inReplyToId: to, commitId: 'H', originalCommitId: commit, createdAt: at, body: 'Fixed in a later commit.',
});
const sixAnswered = [1, 2, 3, 4, 5, 6].flatMap((i) => [cFinding(i), cReply(i)]);
const answeredPr = { ...base, feedback: [codex('H', true), ...sixAnswered] };
const approvedNow = { labels: ['human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')] };
const expectState = (input, state, description) => {
  const d = g.decide(input);
  assert.equal(d.state, state);
  assert.equal(d.description, description);
  return d;
};

test('answered: six answered findings from earlier commits, risk:normal, not approved, waits for human-approved', () => {
  assert.equal(g.reviewState(answeredPr), 'answered');
  const d = expectState(answeredPr, 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
  assert.equal(d.review, 'answered');
  assert.equal(d.risk, 'normal');
  // The agent-tier reason is appended where there is room, and shortened to fit 140 characters.
  expectState({ ...answeredPr, author: 'dependabot[bot]', title: 'Bump a from 1.2.3 to 1.3.0', commitAuthors: ['dependabot[bot]'], files: [f('package.json')] },
    'pending', `${ANSWERED_WAIT} — dependency change that is not a pure Dependabot patch bump`.slice(0, 139) + '…');
  const long = g.decide({ ...answeredPr, headRef: 'claude/7', policy, issue: queued, files: [f(`src/routes/reveal/${'deeply/'.repeat(20)}x.ts`)] }).description;
  assert.ok(long.length <= 140 && long.startsWith(`${ANSWERED_WAIT} — pivotal path …`), long);
});

test('answered: the same, approved for this commit, passes', () => {
  const d = expectState({ ...answeredPr, ...approvedNow }, 'success', ANSWERED_OK);
  assert.equal(d.review, 'answered');
  // an approval for an older commit does not
  expectState({ ...answeredPr, labels: ['human-approved'], labelEvents: [label('2026-11-06T09:00:00Z')] }, 'pending',
    `risk:normal: approval predates this commit; remove and re-add human-approved — ${NO_TIER}`);
});

test('answered: risk:agent and risk:low PRs fail as today, approved or not', () => {
  for (const pr of [{ ...agentPr, feedback: answeredPr.feedback }, { ...answeredPr, files: [f('README.md')] }]) {
    assert.equal(g.reviewState(pr), 'answered');
    expectState(pr, 'failure', UNRESOLVED);
    expectState({ ...pr, ...approvedNow }, 'failure', UNRESOLVED);
  }
  assert.equal(g.classify({ ...agentPr }).risk, 'agent');
  assert.equal(g.classify({ ...answeredPr, files: [f('README.md')] }).risk, 'low');
});

test('answered: one finding without a reply fails', () => {
  const fb = [codex('H', true), ...sixAnswered, cFinding(7)];
  expectState({ ...base, feedback: fb }, 'failure', UNRESOLVED);
  // any priority counts: an unanswered P2 or P3 thread, or one with no badge, keeps it red
  for (const p of ['P2', 'P3']) expectState({ ...base, feedback: [...fb.slice(0, -1), cFinding(7, 'C7', undefined, p)] }, 'failure', UNRESOLVED);
  expectState({ ...base, feedback: [...fb.slice(0, -1), { ...cFinding(7), body: 'Consider renaming this.' }] }, 'failure', UNRESOLVED);
});

test('answered: a reply only from an account that is not the owner fails', () => {
  for (const author of ['someone', 'claude[bot]', CODEX_BOT, 'github-actions[bot]']) {
    const fb = [codex('H', true), ...sixAnswered.filter((x) => x.id !== 1001), cReply(1, { author })];
    expectState({ ...base, feedback: fb }, 'failure', UNRESOLVED);
  }
  // no owner known: never answered
  expectState({ ...answeredPr, owner: undefined }, 'failure', UNRESOLVED);
});

test('answered: an owner comment posted before the finding, or outside its thread, fails', () => {
  const without1 = sixAnswered.filter((x) => x.id !== 1001);
  // a standalone owner line comment created before the finding (not in its thread)
  const before = { author: OWNER, id: 900, commitId: 'H', originalCommitId: 'C0', createdAt: '2026-11-06T08:00:00Z', body: 'Fixed.' };
  expectState({ ...base, feedback: [codex('H', true), ...without1, before] }, 'failure', UNRESOLVED);
  // a reply in the thread whose time is before the finding
  expectState({ ...base, feedback: [codex('H', true), ...without1, cReply(1, { at: '2026-11-06T08:59:00Z' })] }, 'failure', UNRESOLVED);
  // a reply with no time
  expectState({ ...base, feedback: [codex('H', true), ...without1, { ...cReply(1), createdAt: undefined }] }, 'failure', UNRESOLVED);
});

test('answered: an owner reply in a different thread does not answer this one', () => {
  const fb = [codex('H', true), cFinding(1), cFinding(2), cReply(1), cReply(1, { id: 2001 })];
  expectState({ ...base, feedback: fb }, 'failure', UNRESOLVED);
  // a reply to a comment that is not in the list (unknown parent) answers nothing
  expectState({ ...base, feedback: [codex('H', true), cFinding(1), cReply(999)] }, 'failure', UNRESOLVED);
});

test('answered: a Codex finding raised on the head commit fails, even with a reply', () => {
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, cFinding(7, 'H'), cReply(7)] }, 'failure', UNRESOLVED);
  // Codex repeating itself in an old thread on the head commit blocks too
  const repeat = { ...cReply(1, { author: CODEX_BOT, id: 3001, commit: 'H', at: '2026-11-06T09:45:00Z' }), body: 'Still an issue.' };
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, repeat, cReply(1, { id: 4001, at: '2026-11-06T09:50:00Z' })] }, 'failure', UNRESOLVED);
  // a Codex comment after the owner's reply needs a new owner reply
  const later = { ...repeat, originalCommitId: 'C9' };
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, later] }, 'failure', UNRESOLVED);
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, later, cReply(1, { id: 4001, at: '2026-11-06T09:50:00Z' })] }, 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
  // a Codex finding with no original commit fails closed
  expectState({ ...base, feedback: [codex('H', true), { ...cFinding(1), originalCommitId: undefined }, cReply(1)] }, 'failure', UNRESOLVED);
  // a Codex review body on the head commit that carries a finding badge
  const review = { author: CODEX_BOT, commitId: 'H', body: '![P2 Badge](https://img.shields.io/badge/P2-yellow) General finding' };
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, review] }, 'failure', UNRESOLVED);
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, { ...review, commitId: 'C1' }] }, 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
});

test('answered: a finding thread whose first comment is not by Codex does not count', () => {
  // an owner-account "finding" answered by the owner: no Codex finding threads at all
  const fake = { ...cFinding(1), author: OWNER };
  expectState({ ...base, feedback: [codex('H', true), fake, cReply(1)] }, 'failure', UNRESOLVED);
  // a thread started by someone else in which Codex comments keeps the gate red
  const codexIn = { ...cReply(1, { author: CODEX_BOT, id: 3001, at: '2026-11-06T09:10:00Z' }), body: 'P1 Badge still wrong' };
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, { ...cFinding(50), author: 'someone' }, { ...codexIn, inReplyToId: 50 }, cReply(50)] }, 'failure', UNRESOLVED);
});

test('answered: Codex state for head not completed stays pending (or failure) as today', () => {
  expectState({ ...base, feedback: [codex('H', null, 'running'), ...sixAnswered] }, 'pending', 'Waiting for a completed review of this commit');
  // a not-completed state that already reports unresolved findings blocks, as today
  expectState({ ...base, feedback: [codex('H', true, 'running'), ...sixAnswered] }, 'failure', UNRESOLVED);
  // a completed blocking state next to a running one for the same head still blocks
  expectState({ ...base, feedback: [codex('H', true), codex('H', null, 'running'), ...sixAnswered] }, 'failure', UNRESOLVED);
});

test('answered: Codex state for an older commit only is no review of the head', () => {
  expectState({ ...base, feedback: [codex('OLD', true), ...sixAnswered] }, 'pending', 'Waiting for a completed review of this commit');
  // an older state next to the head's is ignored
  assert.equal(g.reviewState({ ...base, feedback: [codex('OLD', true), codex('H', true), ...sixAnswered] }), 'answered');
});

test('answered: review:blocking with all findings answered fails', () => {
  expectState({ ...answeredPr, labels: ['review:blocking'] }, 'failure', UNRESOLVED);
  expectState({ ...answeredPr, labels: ['review:blocking', 'human-approved'], labelEvents: [label('2026-11-06T10:05:00Z')] }, 'failure', UNRESOLVED);
});

test('answered: another reviewer bot\'s P0 on the head commit, or its blocking verdict, fails', () => {
  const p0 = { author: 'claude[bot]', commitId: 'H', body: '![P0 Badge](https://img.shields.io/badge/P0-red) broken' };
  expectState({ ...answeredPr, feedback: [...answeredPr.feedback, p0] }, 'failure', UNRESOLVED);
  expectState({ ...answeredPr, ...approvedNow, feedback: [...answeredPr.feedback, p0] }, 'failure', UNRESOLVED);
  expectState({ ...answeredPr, feedback: [...answeredPr.feedback, claudeVerdict('H', 'blocking')] }, 'failure', UNRESOLVED);
  // a Claude verdict for the head that is neither clear nor blocking keeps it blocked too
  expectState({ ...answeredPr, feedback: [...answeredPr.feedback, claudeVerdict('H', 'maybe')] }, 'failure', UNRESOLVED);
  // a clear Claude verdict does not stop the answered state
  assert.equal(g.reviewState({ ...answeredPr, feedback: [...answeredPr.feedback, claudeVerdict('H')] }), 'answered');
});

test('answered: Codex state with unresolved findings and no finding threads at all fails', () => {
  expectState({ ...base, feedback: [codex('H', true)] }, 'failure', UNRESOLVED);
  expectState({ ...base, feedback: [codex('H', true), { author: OWNER, body: 'All fixed.' }] }, 'failure', UNRESOLVED);
});

test('answered: on a codex/ PR it applies to the primary review only; the second review is unchanged', () => {
  const cpr = { ...answeredPr, headRef: 'codex/fix-x' };
  assert.equal(g.classify(cpr).risk, 'normal');
  expectState(cpr, 'pending', 'Codex PR: waiting for the Claude review of this commit');
  expectState({ ...cpr, feedback: [...cpr.feedback, verdictBy('claude[bot]', 'H', 'clear')] }, 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
  expectState({ ...cpr, feedback: [...cpr.feedback, verdictBy(OWNER, 'H', 'blocking')] }, 'failure', 'Claude review of this Codex PR found P0/P1 issues');
  const line = { author: 'claude[bot]', commitId: 'H', body: '![P1 Badge](https://img.shields.io/badge/P1-orange) problem' };
  expectState({ ...cpr, ...approvedNow, feedback: [...cpr.feedback, line] }, 'failure', 'Claude review of this Codex PR found P0/P1 issues');
  // the owner's approval stands in for a missing Claude review, as today
  expectState({ ...cpr, ...approvedNow }, 'success', ANSWERED_OK);
  // a codex/ PR in the agent-safe tier fails as today
  expectState({ ...codexPr, feedback: [...answeredPr.feedback, verdictBy('claude[bot]', 'H', 'clear')] }, 'failure', UNRESOLVED);
});

test('answered: review:override behaves as today', () => {
  const ov = { event: 'labeled', label: 'review:override', actor: OWNER, viaApp: false, at: '2026-11-06T10:05:00Z' };
  const low = { ...answeredPr, files: [f('README.md')], labels: ['review:override'], labelEvents: [ov] };
  expectState(low, 'success', 'risk:low; review findings overridden by owner');
  expectState({ ...answeredPr, labels: ['review:override'], labelEvents: [ov] }, 'pending', `risk:normal: waiting for human-approved — ${NO_TIER}`);
  expectState({ ...answeredPr, labels: ['review:override', 'human-approved'], labelEvents: [ov, label('2026-11-06T10:06:00Z')] }, 'success', 'human-approved; review findings overridden by owner');
  expectState({ ...low, labelEvents: [{ ...ov, viaApp: true }] }, 'failure', UNRESOLVED);
});

test('answered: a draft PR stays a draft', () => {
  expectState({ ...answeredPr, draft: true }, 'pending', 'Draft PR');
});

// ---- approved copies (#19) -----------------------------------------------
const COPY = '.github/workflows/pr-gate.yml';
const DOC = 'AGENTS.md';
const START = '<!-- shared:start -->';
const END = '<!-- shared:end -->';
const BLOCK = `${START}\nShared rules.\n${END}`;
const BLOCK2 = `${START}\nShared rules, version two.\n${END}`;
const CALLER_TEXT = 'name: pr-gate\non: {}\n';
const BASE_DOC = `# Rules\n\nLocal text.\n\n${BLOCK}\n\nMore local text.\n`;
const HEAD_DOC = BASE_DOC.replace(BLOCK, BLOCK2);
const LIST = {
  files: [{ path: COPY, sha256: [g.copyHash(CALLER_TEXT)] }],
  blocks: [{ path: DOC, start: START, end: END, sha256: [g.copyHash(BLOCK2)] }],
};
const contentsOf = (obj) => new Map(Object.entries(obj));
const copyInput = (files, contents, list = LIST) => ({ ...base, files, approvedCopies: list, copyContents: contentsOf(contents) });
const WAIT_COPY = `${WAIT} — protected path ${COPY}`;

test('approved copies: a whole-file copy and a block copy are risk:low with "approved copy of <path>"', () => {
  const r = g.classify(copyInput([f(COPY)], { [COPY]: { head: CALLER_TEXT } }));
  assert.deepEqual(r, { risk: 'low', reasons: [`approved copy of ${COPY}`], agentWhy: null });
  assert.equal(g.classify(copyInput([f(COPY, '+x', { status: 'added' })], { [COPY]: { head: CALLER_TEXT } })).risk, 'low');
  const both = g.classify(copyInput([f(COPY), f(DOC)], { [COPY]: { head: CALLER_TEXT }, [DOC]: { head: HEAD_DOC, base: BASE_DOC } }));
  assert.deepEqual(both, { risk: 'low', reasons: [`approved copy of ${COPY}`, `approved copy of ${DOC}`], agentWhy: null });
  const d = g.decide(copyInput([f(COPY)], { [COPY]: { head: CALLER_TEXT } }));
  assert.equal(d.state, 'success');
  assert.equal(d.description, 'risk:low and reviewed');
});

test('approved copies: removed, renamed or other statuses are not approved copies', () => {
  for (const extra of [{ status: 'removed' }, { status: 'renamed', previous_filename: '.github/workflows/old.yml' }, { status: 'renamed', previous_filename: COPY }, { status: 'copied' }, { status: 'changed' }, { status: undefined }]) {
    const r = g.classify(copyInput([f(COPY, '+x', extra)], { [COPY]: { head: CALLER_TEXT } }));
    assert.equal(r.risk, 'normal', JSON.stringify(extra));
  }
});

test('approved copies: one other changed file puts the whole PR through the existing rules unchanged', () => {
  const contents = { [COPY]: { head: CALLER_TEXT } };
  for (const other of [f('README.md'), f('src/app.ts'), f('.github/workflows/ci.yml'), f('package.json')]) {
    const files = [f(COPY), other];
    assert.deepEqual(g.classify(copyInput(files, contents)), g.classify({ ...base, files }), other.filename);
    assert.equal(g.classify(copyInput(files, contents)).risk, 'normal');
  }
  // The same file listed twice in the PR's file list is not a copy either.
  assert.equal(g.classify(copyInput([f(COPY), f(COPY)], contents)).risk, 'normal');
});

test('approved copies: a listed path whose head matches no listed hash keeps the protected-path reason', () => {
  const r = g.classify(copyInput([f(COPY)], { [COPY]: { head: `${CALLER_TEXT}# extra\n` } }));
  assert.deepEqual(r.reasons[0], `protected path ${COPY}`);
  assert.equal(r.risk, 'normal');
  assert.equal(g.decide(copyInput([f(COPY)], { [COPY]: { head: `${CALLER_TEXT}x` } })).description, WAIT_COPY);
  // An empty hash list approves nothing.
  const empty = { files: [{ path: COPY, sha256: [] }], blocks: [] };
  assert.equal(g.classify(copyInput([f(COPY)], { [COPY]: { head: CALLER_TEXT } }, empty)).risk, 'normal');
});

test('approved copies: hashes are of the text with line endings normalised to \\n', () => {
  assert.equal(g.copyHash('a\r\nb\rc\n'), g.copyHash('a\nb\nc\n'));
  assert.equal(g.copyHash(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(g.classify(copyInput([f(COPY)], { [COPY]: { head: CALLER_TEXT.replace(/\n/g, '\r\n') } })).risk, 'low');
  // A block whose own text uses CRLF hashes the same...
  const crlf = (t) => t.replace(/\n/g, '\r\n');
  assert.equal(g.classify(copyInput([f(DOC)], { [DOC]: { head: crlf(HEAD_DOC), base: crlf(BASE_DOC) } })).risk, 'low');
  // ...but outside the block the file must be byte-identical: changing only line endings there is a change.
  const headMixed = BASE_DOC.replace(BLOCK, BLOCK2).replace('Local text.\n', 'Local text.\r\n');
  assert.equal(g.classify(copyInput([f(DOC)], { [DOC]: { head: headMixed, base: BASE_DOC } })).risk, 'normal');
});

test('approved copies: block entries fail on a change outside the markers, a missing or duplicated marker, or a new file', () => {
  const block = (head, baseText = BASE_DOC, extra = {}) => g.classify(copyInput([f(DOC, '+x', extra)], { [DOC]: { head, base: baseText } })).risk;
  assert.equal(block(HEAD_DOC), 'low');
  assert.equal(block(HEAD_DOC.replace('Local text.', 'Changed text.')), 'normal');
  assert.equal(block(HEAD_DOC.replace('More local text.\n', 'More local text.\nAdded line.\n')), 'normal');
  assert.equal(block(HEAD_DOC.replace('# Rules', '# Rules ')), 'normal');
  // Text moved from after the block to before it is still a change outside it.
  assert.equal(block(`# Rules\n\nLocal text.\n\nMore local text.\n${BLOCK2}\n\n`, `# Rules\n\nLocal text.\n\n${BLOCK}\n\nMore local text.\n`), 'normal');
  // Markers at head: missing, duplicated, or in the wrong order.
  assert.equal(block(HEAD_DOC.replace(START, '')), 'normal');
  assert.equal(block(HEAD_DOC.replace(END, '')), 'normal');
  assert.equal(block(`${HEAD_DOC}${START}\n`), 'normal');
  assert.equal(block(`${HEAD_DOC}${END}\n`), 'normal');
  assert.equal(block(`${END}\nShared rules, version two.\n${START}\n`, `${END}\nShared rules.\n${START}\n`), 'normal');
  // Markers at base: missing or duplicated.
  assert.equal(block(HEAD_DOC, BASE_DOC.replace(START, '')), 'normal');
  assert.equal(block(HEAD_DOC, `${BASE_DOC}${END}\n`), 'normal');
  assert.equal(block(HEAD_DOC, `${BASE_DOC}${START}\n`), 'normal');
  // A file new on the head (added) is not a copy, even with a base read.
  assert.equal(block(HEAD_DOC, BASE_DOC, { status: 'added' }), 'normal');
  // The block's own text must match a listed hash.
  assert.equal(block(BASE_DOC.replace(BLOCK, `${START}\nOther rules.\n${END}`)), 'normal');
});

test('approved copies: a failed or missing read is not an approved copy', () => {
  const r = (contents) => g.classify(copyInput([f(DOC)], contents)).risk;
  assert.equal(r({ [DOC]: { head: HEAD_DOC, base: null } }), 'normal');
  assert.equal(r({ [DOC]: { head: null, base: BASE_DOC } }), 'normal');
  assert.equal(r({}), 'normal');
  assert.equal(g.classify(copyInput([f(COPY)], {})).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [f(COPY)], approvedCopies: LIST }).risk, 'normal');
  assert.equal(g.classify({ ...base, files: [f(COPY)], approvedCopies: LIST, copyContents: { [COPY]: { head: CALLER_TEXT } } }).risk, 'normal');
});

test('approved copies: the review of the head commit must still be complete and clean', () => {
  const input = (feedback, extra = {}) => ({ ...copyInput([f(COPY)], { [COPY]: { head: CALLER_TEXT } }), feedback, ...extra });
  assert.equal(g.decide(input([codex('H', false, 'running')])).state, 'pending');
  assert.equal(g.decide(input([])).state, 'pending');
  assert.equal(g.decide(input([codex('OLD')])).state, 'pending');
  assert.equal(g.decide(input([codex('H', true)])).state, 'failure');
  assert.equal(g.decide(input([codex('H')], { labels: ['review:blocking'] })).state, 'failure');
  assert.equal(g.decide(input([codex('H')], { draft: true })).state, 'pending');
  // A Codex PR still needs the Claude second review.
  assert.equal(g.decide(input([codex('H')], { headRef: 'codex/5' })).state, 'pending');
  assert.equal(g.decide(input([codex('H'), claudeVerdict('H')], { headRef: 'codex/5' })).state, 'success');
});

test('approved copies: an empty list (or none) behaves exactly as before', () => {
  const contents = { [COPY]: { head: CALLER_TEXT }, [DOC]: { head: HEAD_DOC, base: BASE_DOC } };
  for (const list of [{ files: [], blocks: [] }, {}, undefined, null]) {
    for (const files of [[f(COPY)], [f(DOC)], [f('README.md')], [f('src/app.ts')], []]) {
      const input = { ...base, files, approvedCopies: list, copyContents: contentsOf(contents) };
      assert.deepEqual(g.classify(input), g.classify({ ...base, files }), JSON.stringify([list, files]));
      assert.deepEqual(g.decide(input), g.decide({ ...base, files }));
    }
    assert.equal(g.approvedCopyPlan(list, [f(COPY)]), null);
  }
});

test('approved copies: a PR with no changed files is not an approved copy', () => {
  assert.equal(g.approvedCopyPlan(LIST, []), null);
  assert.deepEqual(g.approvedCopy({ list: LIST, files: [], contents: new Map() }), { ok: false });
  assert.deepEqual(g.classify(copyInput([], {})), g.classify({ ...base, files: [] }));
});

test('approved copies: reads are planned only when every changed file is a listed path', () => {
  assert.deepEqual(g.approvedCopyPlan(LIST, [f(COPY), f(DOC)]).map(({ path, kind }) => [path, kind]), [[COPY, 'file'], [DOC, 'block']]);
  assert.equal(g.approvedCopyPlan(LIST, [f(COPY), f('README.md')]), null);
  assert.equal(g.approvedCopyPlan(LIST, [f(DOC, '+x', { status: 'added' })]), null);
  assert.equal(g.approvedCopyPlan(LIST, [f(COPY, '', { status: 'removed' })]), null);
  assert.equal(g.approvedCopyPlan(LIST, [f(COPY, '', { status: 'renamed', previous_filename: 'x.yml' })]), null);
  assert.equal(g.approvedCopyPlan(LIST, [f('.github/workflows/PR-GATE.yml')]), null);
});

test('approved copies: a malformed list approves nothing, and says why', () => {
  const h = g.copyHash(CALLER_TEXT);
  const bad = {
    'not an object': [],
    'unknown key': { files: [], extra: [] },
    'files not a list': { files: {} },
    'entry unknown key': { files: [{ path: COPY, sha256: [h], note: 'x' }] },
    'both files and blocks': { files: [{ path: DOC, sha256: [h] }], blocks: [{ path: DOC, start: START, end: END, sha256: [h] }] },
    'twice in files': { files: [{ path: COPY, sha256: [h] }, { path: COPY, sha256: [] }] },
    'uppercase hash': { files: [{ path: COPY, sha256: [h.toUpperCase()] }] },
    'short hash': { files: [{ path: COPY, sha256: ['abc'] }] },
    'hash not a list': { files: [{ path: COPY, sha256: h }] },
    'leading slash': { files: [{ path: `/${COPY}`, sha256: [h] }] },
    'dot dot': { files: [{ path: `x/../${COPY}`, sha256: [h] }] },
    'dependency manifest': { files: [{ path: 'package.json', sha256: [h] }] },
    'package config': { files: [{ path: '.npmrc', sha256: [h] }] },
    'empty marker': { blocks: [{ path: DOC, start: '', end: END, sha256: [h] }] },
    'multi-line marker': { blocks: [{ path: DOC, start: `${START}\n`, end: END, sha256: [h] }] },
    'marker inside the other': { blocks: [{ path: DOC, start: '<!-- shared -->', end: 'shared -->', sha256: [h] }] },
  };
  for (const [name, list] of Object.entries(bad)) {
    assert.ok(g.approvedListError(list), name);
    assert.equal(g.approvedCopyPlan(list, [f(list.files?.[0]?.path || DOC)]), null, name);
  }
  // A path in both lists is not approved under either rule.
  const both = bad['both files and blocks'];
  assert.equal(g.classify(copyInput([f(DOC)], { [DOC]: { head: CALLER_TEXT, base: BASE_DOC } }, both)).risk, 'normal');
  assert.equal(g.approvedListError(LIST), null);
  assert.equal(g.approvedListError({ files: [], blocks: [] }), null);
});

test('approved copies: content reads decode only a whole UTF-8 file at exactly that path', () => {
  const resp = (text, extra = {}) => { const b = Buffer.from(text, 'utf8'); return { type: 'file', path: COPY, encoding: 'base64', size: b.length, content: b.toString('base64'), ...extra }; };
  assert.equal(g.decodeContent(resp(CALLER_TEXT), COPY), CALLER_TEXT);
  // GitHub wraps base64 at 60 columns.
  const wrapped = resp('x'.repeat(200)); wrapped.content = wrapped.content.replace(/(.{60})/g, '$1\n');
  assert.equal(g.decodeContent(wrapped, COPY), 'x'.repeat(200));
  // A byte-order mark is kept, so the file is not the same copy.
  assert.equal(g.decodeContent(resp('﻿a'), COPY), '﻿a');
  assert.notEqual(g.copyHash(g.decodeContent(resp(`﻿${CALLER_TEXT}`), COPY)), g.copyHash(CALLER_TEXT));
  // Over the contents API size limit: no content.
  assert.equal(g.decodeContent({ type: 'file', path: COPY, encoding: 'none', size: 2_000_000, content: '' }, COPY), null);
  assert.equal(g.decodeContent(resp(CALLER_TEXT, { size: 3 }), COPY), null);
  // A symlink resolved to another path, a symlink, a submodule or a directory.
  assert.equal(g.decodeContent(resp(CALLER_TEXT, { path: 'elsewhere.yml' }), COPY), null);
  assert.equal(g.decodeContent(resp(CALLER_TEXT, { type: 'symlink' }), COPY), null);
  assert.equal(g.decodeContent(resp(CALLER_TEXT, { type: 'submodule' }), COPY), null);
  assert.equal(g.decodeContent([resp(CALLER_TEXT)], COPY), null);
  assert.equal(g.decodeContent(null, COPY), null);
  // Binary: invalid UTF-8 or a NUL byte.
  const bin = Buffer.from([0x6e, 0xff, 0xfe, 0x0a]);
  assert.equal(g.decodeContent({ type: 'file', path: COPY, encoding: 'base64', size: bin.length, content: bin.toString('base64') }, COPY), null);
  assert.equal(g.decodeContent(resp('a\u0000b'), COPY), null);
  assert.equal(g.decodeContent(resp(CALLER_TEXT, { content: '!!not base64!!' }), COPY), null);
});

test('approved copies: the shipped list has the caller entry and the shared AGENTS.md block entry', () => {
  const shipped = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, 'approved-copies.json'), 'utf8'));
  assert.equal(g.approvedListError(shipped), null);
  assert.deepEqual(shipped.files.map((e) => e.path), [COPY]);
  assert.deepEqual(shipped.blocks.map((e) => e.path), ['AGENTS.md']);
});

// ---- risk:checked tier and rulings on answered findings (#21) -------------
const ACTIONS_BOT = 'github-actions[bot]';
const VAT = '2026-11-06T11:00:00Z';
const marker = (kind, sha, result, { author = ACTIONS_BOT, at = VAT, body } = {}) => ({
  kind: 'comment', author, createdAt: at, body: body ?? `<!-- ${kind}-verdict:v1 {"commit_sha":"${sha}","result":"${result}"} -->`,
});
const checkV = (sha, result, o) => marker('check', sha, result, o);
const rulingV = (sha, result, o) => marker('ruling', sha, result, o);
const SENS = 'sensitive path src/auth/login.ts';
const sensitivePr = { ...agentPr, files: [f('src/auth/login.ts', '+x', { additions: 10 })] };
const withFb = (pr, ...extra) => ({ ...pr, feedback: [...pr.feedback, ...extra] });
const CK = (text, why = SENS) => `risk:checked: ${text} — ${why}`;
const big = f('src/a.ts', '+x', { additions: 250, deletions: 51 });
const deleted = f('src/old.ts', '', { status: 'removed', additions: 0 });
const removedTest = f('src/a.test.ts', "-it('works', () => {})");

test('#21 checked: each of the four reasons alone, and all together, is risk:checked naming its reasons', () => {
  for (const [file, why] of [[f('src/auth/login.ts'), SENS], [big, '301 lines changed (cap 300)'], [deleted, 'file deleted: src/old.ts'],
    [removedTest, 'tests fell from the diff: 1 removed, 0 added'], [f('src/a.test.ts', "+it.skip('x', () => {})"), 'test skipped or narrowed in src/a.test.ts']]) {
    assert.deepEqual(g.classify({ ...agentPr, files: [file] }), { risk: 'checked', reasons: [why], agentWhy: why }, why);
  }
  const all = g.classify({ ...agentPr, files: [f('src/auth/login.ts'), big, deleted, removedTest] });
  assert.equal(all.risk, 'checked');
  assert.deepEqual(all.reasons, [SENS, 'file deleted: src/old.ts', 'tests fell from the diff: 1 removed, 0 added', '303 lines changed (cap 300)']);
  assert.equal(all.agentWhy, SENS);
});

test('#21 checked: every other agent-safe condition must still hold (each excluded, whichever file comes first)', () => {
  const sens = f('src/auth/login.ts');
  const excluded = {
    'protected path': { files: [sens, f('.github/workflows/ci.yml')] },
    'protected path first': { files: [f('AGENTS.md'), sens] },
    'pivotal_paths file after': { files: [sens, f('src/routes/reveal/x.ts')] },
    'pivotal_paths file before': { files: [f('src/routes/reveal/x.ts'), big] },
    'sensitive and pivotal on one rename': { files: [f('src/routes/reveal/x.ts', '+x', { status: 'renamed', previous_filename: 'src/auth/x.ts' })] },
    'dependency change': { files: [sens, f('package.json')] },
    'package-manager config': { files: [deleted, f('.npmrc')] },
    'deleted dependency file': { files: [f('requirements.txt', '', { status: 'removed' })] },
    'issue not queued': { files: [sens], issue: { ...queued, labels: ['agent:claude'] } },
    'issue pivotal': { files: [sens], issue: { ...queued, labels: ['ready', 'pivotal'] } },
    'issue closed': { files: [sens], issue: { ...queued, state: 'closed' } },
    'no linked issue': { files: [sens], issue: null },
    'non-agent branch': { files: [sens], headRef: 'feature/7' },
    'repo without agent_safe': { files: [sens], policy: g.parseOpsPolicy('sensitive_paths: ["src/auth/**"]\n') },
    'agent_safe false with checked_tier true': { files: [sens], policy: g.parseOpsPolicy('agent_safe: false\nchecked_tier: true\nsensitive_paths: ["src/auth/**"]\n') },
    'no .ops.yml (or a read error)': { files: [sens], policy: null },
    'unreadable .ops.yml': { files: [sens], policy: g.parseOpsPolicy('agent_safe: true\nsensitive_paths:\n  - src/auth/**\nstray line\n') },
    'hand-built policy without checkedTier': { files: [sens], policy: { agentSafe: true, maxLines: 300, sensitive: ['src/auth/**'], pivotal: [] } },
    'dead-code label': { files: [deleted], labels: ['type:dead-code'] },
    'dependabot author': { files: [big], author: 'dependabot[bot]' },
  };
  for (const [name, over] of Object.entries(excluded)) {
    const r = g.classify({ ...agentPr, ...over });
    assert.equal(r.risk, 'normal', name);
    // ...and a check pass can never move it
    assert.equal(g.decide({ ...agentPr, ...over, feedback: [codex('H'), checkV('H', 'pass')] }).state, 'pending', name);
  }
});

test('#21 checked: reasons are an allowlist, so any other or future agent-safe reason is not checked', () => {
  assert.deepEqual([...g.CHECKABLE_REASONS].sort(), ['deleted', 'record', 'sensitive', 'size', 'tests']);
  // every code agentSafe can give today is either one of the five or excluded
  const codes = (over) => g.agentSafe({ ...agentPr, ...over }).reasons.map((r) => r.code);
  assert.deepEqual(codes({ files: [f('src/auth/a.ts'), f('src/routes/reveal/a.ts'), f('package.json'), f('docs/features.json'), deleted, removedTest, big] }),
    ['sensitive', 'pivotal', 'dependency', 'record', 'deleted', 'tests', 'size']);
  assert.deepEqual(codes({ headRef: 'feature/x' }), ['branch']);
  assert.deepEqual(codes({ issue: null }), ['issue']);
  assert.deepEqual(codes({ policy: null }), ['not-enabled']);
  assert.deepEqual(codes({}), []);
});

test('#21 off switch: checked_tier: false in .ops.yml makes such PRs risk:normal as today; absent means on', () => {
  const at = (ops) => g.classify({ ...agentPr, policy: g.parseOpsPolicy(ops), files: [f('src/auth/login.ts')] });
  const S = 'agent_safe: true\nsensitive_paths: ["src/auth/**"]\n';
  assert.equal(at(S).risk, 'checked');
  assert.equal(at(`${S}checked_tier: true\n`).risk, 'checked');
  const off = at(`${S}checked_tier: false   # owner wants to see these\n`);
  assert.deepEqual(off, { risk: 'normal', reasons: [`code change src/auth/login.ts`, SENS], agentWhy: SENS });
  assert.equal(g.decide({ ...agentPr, policy: g.parseOpsPolicy(`${S}checked_tier: false\n`), files: [f('src/auth/login.ts')], feedback: [codex('H'), checkV('H', 'pass')] }).description, `${WAIT} — ${SENS}`);
  // false anywhere wins; anything but true/false switches the whole policy off (fail closed)
  assert.equal(at(`checked_tier: false\n${S}checked_tier: true\n`).risk, 'normal');
  for (const v of ['no', '"false"', 'False', 'off', '']) {
    const p = g.parseOpsPolicy(`${S}checked_tier: ${v}\n`);
    assert.equal(p.checkedTier, false, v);
    assert.equal(p.agentSafe, false, v);
  }
  // the agent tier is unaffected by the switch
  assert.equal(g.classify({ ...agentPr, policy: g.parseOpsPolicy('agent_safe: true\nchecked_tier: false\n') }).risk, 'agent');
});

test('#21 off switch: a PR cannot turn the tier on for itself (.ops.yml is a protected path; the policy is the default branch copy)', () => {
  const opsChange = f('.ops.yml', '-checked_tier: false\n+checked_tier: true');
  for (const p of [policyOff, policy]) {
    const r = g.classify({ ...agentPr, policy: p, files: [f('src/auth/login.ts'), opsChange] });
    assert.equal(r.risk, 'normal');
    assert.equal(r.agentWhy, 'protected path .ops.yml');
  }
});

test('#21 approved copies keep their precedence: an approved copy on an agent branch is risk:low, a near miss is risk:normal', () => {
  const agentCopy = (head) => ({ ...agentPr, files: [f(COPY)], approvedCopies: LIST, copyContents: contentsOf({ [COPY]: { head } }) });
  assert.deepEqual(g.classify(agentCopy(CALLER_TEXT)), { risk: 'low', reasons: [`approved copy of ${COPY}`], agentWhy: null });
  const miss = g.classify(agentCopy(`${CALLER_TEXT}# x\n`));
  assert.equal(miss.risk, 'normal');
  assert.equal(miss.agentWhy, `protected path ${COPY}`);
  // a copy alongside a sensitive file is not an approved copy, and the protected path keeps it out of risk:checked
  assert.equal(g.classify({ ...agentCopy(CALLER_TEXT), files: [f(COPY), f('src/auth/login.ts')] }).risk, 'normal');
});

test('#21 checked: the status for each verdict, with the reason that put the PR in the tier', () => {
  expectState(sensitivePr, 'pending', CK('waiting for the check of this commit'));
  expectState(withFb(sensitivePr, checkV('H', 'pass')), 'success', CK('check passed and reviewed'));
  expectState(withFb(sensitivePr, checkV('H', 'fail')), 'pending', CK('check found gaps'));
  expectState(withFb(sensitivePr, checkV('H', 'unclear')), 'pending', CK('check unclear; waiting for human-approved'));
  // human-approved on the head always passes it, whatever the check said
  for (const v of [[], [checkV('H', 'fail')], [checkV('H', 'unclear')]]) {
    expectState({ ...withFb(sensitivePr, ...v), ...approvedNow }, 'success', CK('human-approved and reviewed'));
  }
  // an approval for an older commit does not
  expectState({ ...withFb(sensitivePr, checkV('H', 'unclear')), labels: ['human-approved'], labelEvents: [label('2026-11-06T09:00:00Z')] }, 'pending', CK('check unclear; waiting for human-approved'));
  // every reason is named, shortened to fit
  const d = g.decide({ ...withFb(sensitivePr, checkV('H', 'pass')), files: [f('src/auth/login.ts'), deleted, big] }).description;
  assert.equal(d, CK('check passed and reviewed', `${SENS}; file deleted: src/old.ts; 302 lines changed (cap 300)`));
  const many = g.decide({ ...withFb(sensitivePr, checkV('H', 'pass')), files: [f('src/auth/login.ts'), f('src/auth/logout.ts'), deleted, big] }).description;
  assert.equal(many, CK('check passed and reviewed', `${SENS}; sensitive path src/auth/logout.ts; file deleted: src/old.ts; 303 lines changed (cap 300)`).slice(0, 139) + '…');
  const long = g.decide({ ...sensitivePr, files: [f(`src/auth/${'deeply/'.repeat(20)}x.ts`)] }).description;
  assert.ok(long.length <= 140 && long.startsWith('risk:checked: waiting for the check of this commit — sensitive path …') && long.endsWith('/x.ts'), long);
  const r = g.decide(sensitivePr);
  assert.deepEqual([r.risk, r.reasons, r.check], ['checked', [SENS], null]);
});

test('#21 checked: a pass needs a clean review of the head commit; the review rules are unchanged', () => {
  const pass = checkV('H', 'pass');
  expectState({ ...sensitivePr, feedback: [pass] }, 'pending', 'Waiting for a completed review of this commit');
  expectState({ ...sensitivePr, feedback: [codex('H', null, 'running'), pass] }, 'pending', 'Waiting for a completed review of this commit');
  expectState({ ...sensitivePr, feedback: [codex('H', true), pass] }, 'failure', UNRESOLVED);
  expectState({ ...sensitivePr, labels: ['review:blocking'], feedback: [codex('H'), pass] }, 'failure', UNRESOLVED);
  expectState({ ...sensitivePr, draft: true, feedback: [codex('H'), pass] }, 'pending', 'Draft PR');
  // an owner-account review-verdict still never counts as the review
  expectState({ ...sensitivePr, feedback: [claudeVerdict('H', 'clear', OWNER), pass] }, 'pending', 'Waiting for a completed review of this commit');
  expectState({ ...sensitivePr, feedback: [claudeVerdict('H', 'clear', ACTIONS_BOT), pass] }, 'pending', 'Waiting for a completed review of this commit');
  expectState({ ...sensitivePr, feedback: [claudeVerdict('H', 'clear'), pass] }, 'success', CK('check passed and reviewed'));
  // a Codex PR still needs the Claude second review
  expectState({ ...sensitivePr, headRef: 'codex/7', feedback: [codex('H'), pass] }, 'pending', 'Codex PR: waiting for the Claude review of this commit');
  expectState({ ...sensitivePr, headRef: 'codex/7', feedback: [codex('H'), pass, verdictBy('claude[bot]', 'H', 'clear')] }, 'success', CK('check passed and reviewed'));
  // review:override by the owner overrules findings as for risk:agent; the check is still needed
  const ov = { labels: ['review:override'], labelEvents: [{ event: 'labeled', label: 'review:override', actor: OWNER, viaApp: false, at: '2026-11-06T10:05:00Z' }] };
  expectState({ ...sensitivePr, ...ov, feedback: [codex('H', true)] }, 'pending', CK('waiting for the check of this commit'));
  expectState({ ...sensitivePr, ...ov, feedback: [codex('H', true), pass] }, 'success', CK('check passed; review findings overridden by owner'));
});

test('#21 markers: only the owner\'s account or github-actions[bot] count, only in PR conversation comments', () => {
  const s = (v) => g.decide(withFb(sensitivePr, v)).state;
  assert.equal(s(checkV('H', 'pass', { author: OWNER })), 'success');
  assert.equal(s(checkV('H', 'pass', { author: ACTIONS_BOT })), 'success');
  for (const author of ['someone', 'claude[bot]', CODEX_BOT, 'dependabot[bot]', '']) assert.equal(s(checkV('H', 'pass', { author })), 'pending', author);
  // a review body or a line comment carrying the marker does not count
  const { kind, ...review } = checkV('H', 'pass', { author: OWNER });
  assert.equal(kind, 'comment');
  assert.equal(s({ ...review, commitId: 'H' }), 'pending');
  assert.equal(s({ ...review, commitId: 'H', id: 77, originalCommitId: 'H' }), 'pending');
  // no owner known: only github-actions[bot]
  assert.equal(g.decide({ ...withFb(sensitivePr, checkV('H', 'pass', { author: OWNER })), owner: undefined }).state, 'pending');
});

test('#21 markers: only a verdict for the head commit counts; malformed markers count as none', () => {
  const c = (...v) => g.checkVerdict({ ...sensitivePr, feedback: v });
  assert.equal(c(checkV('H', 'pass')), 'pass');
  assert.equal(c(checkV('OLD', 'pass')), null);
  assert.equal(c(checkV('h', 'pass')), null);
  assert.equal(c(checkV('H', 'pass', { body: '<!--check-verdict:v1{"commit_sha":"H","result":"pass"}-->' })), 'pass');
  for (const body of [
    '<!-- check-verdict:v1 {"commit_sha":"H","result":"pass" -->',
    '<!-- check-verdict:v1 {commit_sha:"H",result:"pass"} -->',
    '<!-- check-verdict:v1 ["H","pass"] -->',
    '<!-- check-verdict:v1 {"result":"pass"} -->',
    '<!-- check-verdict:v1 {"commit_sha":null,"result":"pass"} -->',
    '<!-- check-verdict:v2 {"commit_sha":"H","result":"pass"} -->',
    '<!-- check-verdict:v1 {"commit_sha":"H","result":"pass"}',
    'check-verdict:v1 {"commit_sha":"H","result":"pass"}',
    '',
  ]) assert.equal(c(checkV('H', 'pass', { body })), null, body);
  // a malformed newer marker leaves the older valid one standing
  assert.equal(c(checkV('H', 'fail', { at: '2026-11-06T10:00:00Z' }), checkV('H', 'pass', { body: '<!-- check-verdict:v1 {"commit_sha":"H",} -->' })), 'fail');
  // an unknown result value is unclear, never a pass
  for (const result of ['PASS', 'passed', 'ok', 'none-stand', '']) assert.equal(c(checkV('H', result)), 'unclear', result);
  assert.equal(c(checkV('H', 'pass', { body: '<!-- check-verdict:v1 {"commit_sha":"H","result":true} -->' })), 'unclear');
  expectState(withFb(sensitivePr, checkV('H', 'maybe')), 'pending', CK('check unclear; waiting for human-approved'));
  // a new commit clears every verdict
  expectState({ ...withFb(sensitivePr, checkV('H', 'pass')), headSha: 'H2', feedback: [codex('H2'), checkV('H', 'pass')] }, 'pending', CK('waiting for the check of this commit'));
});

test('#21 markers: the newest verdict wins; ties and unknown times are unclear', () => {
  const c = (...v) => g.checkVerdict({ ...sensitivePr, feedback: v });
  const at = (t) => ({ at: `2026-11-06T${t}:00Z` });
  assert.equal(c(checkV('H', 'fail', at('10:00')), checkV('H', 'pass', at('11:00'))), 'pass');
  assert.equal(c(checkV('H', 'pass', at('11:00')), checkV('H', 'fail', at('10:00'))), 'pass');
  assert.equal(c(checkV('H', 'pass', at('10:00')), checkV('H', 'fail', at('11:00'))), 'fail');
  assert.equal(c(checkV('H', 'pass', at('10:00')), checkV('H', 'unclear', at('11:00'))), 'unclear');
  // an edited comment is as new as its edit
  assert.equal(c(checkV('H', 'fail', at('10:30')), { ...checkV('H', 'pass', at('10:00')), updatedAt: '2026-11-06T11:00:00Z' }), 'pass');
  assert.equal(c(checkV('H', 'pass', at('11:00')), checkV('H', 'fail', at('11:00'))), 'unclear');
  assert.equal(c(checkV('H', 'pass', at('11:00')), checkV('H', 'fail', { at: 'not a time' })), 'unclear');
  assert.equal(c(checkV('H', 'pass', { at: '' }), checkV('H', 'pass', { at: '' })), 'pass');
  assert.equal(c(checkV('H', 'pass', { at: '' }), checkV('H', 'fail', at('11:00'))), 'unclear');
  // a verdict for another commit never takes part
  assert.equal(c(checkV('H', 'pass', at('10:00')), checkV('OLD', 'fail', at('11:00'))), 'pass');
});

const M = '<!-- check-verdict:v1 {"commit_sha":"H","result":"pass"} -->';
const RM = '<!-- ruling-verdict:v1 {"commit_sha":"H","result":"none-stand"} -->';
const BT = '`';
// The check verdict read from one comment by the owner's account.
const checkOf = (body, author = OWNER) => g.checkVerdict({ ...sensitivePr, feedback: [checkV('H', 'pass', { author, body })] });
// The ruling read from one comment: the same markerLine path.
const rulingOf = (body) => g.decide({ ...base, feedback: [codex('H', true), ...sixAnswered, rulingV('H', 'none-stand', { body })] }).ruling;
// Each body must carry no marker, for both kinds, and must not pass a reviewed risk:checked PR.
const noMarker = (body, why) => {
  assert.equal(checkOf(body), null, `check: ${why}`);
  // the same body as a ruling (every check marker renamed): must carry none either
  assert.equal(rulingOf(body.split(M).join(RM).split('check-verdict:v1').join('ruling-verdict:v1')), null, `ruling: ${why}`);
  expectState(withFb(sensitivePr, checkV('H', 'pass', { author: OWNER, body })), 'pending', CK('waiting for the check of this commit'));
};

test('#21 markers: the marker on the first line, alone, counts whatever follows (check and ruling)', () => {
  const body = `${M}\n\nChecked against the issue: \`npm test\` passes and the ${BT}login${BT} flow is covered.\n\n- one\n- two\n\n${BT.repeat(3)}\nlog\n${BT.repeat(3)}\n\n> quoted\n<pre>x</pre>\nSee ${BT}this`;
  assert.equal(checkOf(body), 'pass');
  assert.equal(rulingOf(body.split(M).join(RM)), 'none-stand');
  expectState(withFb(sensitivePr, checkV('H', 'pass', { author: OWNER, body })), 'success', CK('check passed and reviewed'));
  expectState({ ...base, feedback: [codex('H', true), ...sixAnswered, rulingV('H', 'none-stand', { body: body.split(M).join(RM) })] }, 'pending', `${WAIT} — ${NO_TIER}`);
  // up to three leading spaces and trailing spaces or tabs; CRLF; a leading byte-order mark; the marker as the whole body
  for (const b of [`   ${M}  \t`, `${M}\r\nDone.\r\n`, `${M}\rDone.`, `﻿${M}\nDone.`, M, '<!--check-verdict:v1{"commit_sha":"H","result":"pass"}-->']) {
    assert.equal(checkOf(b), 'pass', JSON.stringify(b));
    assert.equal(rulingOf(b.split(M).join(RM).split('check-verdict:v1').join('ruling-verdict:v1').replace('"pass"', '"none-stand"')), 'none-stand', JSON.stringify(b));
  }
});

test('#21 markers: a marker anywhere but the first line carries nothing', () => {
  noMarker(`\n${M}`, 'leading blank line');
  noMarker(`\r\n${M}`, 'leading blank CRLF line');
  noMarker(` \n${M}`, 'leading whitespace-only line');
  noMarker(`Checked.\n\n${M}`, 'after prose');
  noMarker(`Done.\r\n\r\n${M}\r\n`, 'after prose, CRLF');
  noMarker(`<!-- note -->\n${M}`, 'after a closed HTML comment');
  noMarker(`> quoted text\n\n${M}`, 'after a quote');
  noMarker(`${BT.repeat(3)}\nold: x\n${BT.repeat(3)}\n${M}`, 'after a closed fence');
  noMarker(`﻿﻿${M}`, 'two byte-order marks');
  noMarker(` ${M}`, 'a non-breaking space before it');
});

test('#21 markers: Codex reproduction, a fence inside a list item, does not pass the PR (check and ruling)', () => {
  const repro = (marker) => `- ~~~\n${marker}\n    ~~~`;
  noMarker(repro(M), 'list fence');
  // the ruling: an answered risk:checked PR with a passing check stays waiting for human-approved
  const checkedAnswered = { ...sensitivePr, feedback: [codex('H', true), ...sixAnswered, checkV('H', 'pass'), rulingV('H', 'none-stand', { body: repro(RM) })] };
  expectState(checkedAnswered, 'pending', CK('waiting for human-approved — reviewer findings answered, not resolved'));
  assert.equal(g.decide(checkedAnswered).ruling, null);
});

test('#21 markers: Codex reproduction, an inline code span over several lines, does not pass the PR', () => {
  const repro = `${BT}\nexample ${M}\n${BT}`;
  noMarker(repro, 'codex reproduction');
  // the marker alone on its line, still inside the span
  noMarker(`${BT}\n${M}\n${BT}`, 'alone inside a one-backtick span');
  noMarker(`Text ${BT.repeat(2)} starts\n${M}\nends ${BT.repeat(2)} here`, 'inside a two-backtick span');
  // a run of a different length does not close the span
  noMarker(`${BT.repeat(2)}\n${BT}\n${M}\n${BT.repeat(2)}`, 'one backtick inside a two-backtick span');
});

test('#21 markers: a marker in or after an open or ambiguous code span carries nothing', () => {
  noMarker(`Open ${BT}span\n\n${M}`, 'span open at a blank line');
  noMarker(`Open ${BT.repeat(2)} span\n${M}`, 'span open at the end, before the marker');
  noMarker(`${BT.repeat(3)}\n${M}`, 'unclosed fence');
  noMarker(`${BT.repeat(4)}\n${BT.repeat(3)}\n${M}\n${BT.repeat(3)}\n`, 'shorter fence inside a longer one');
  noMarker(`~~~md\n${M}\n~~~`, 'tilde fence');
});

test('#21 markers: a marker counts only alone on its line', () => {
  for (const body of [
    `example ${M}`, `${M} done`, `${M}${M.replace('pass', 'fail')}`, `<!-- x --> ${M}`, `${BT}${M}${BT}`,
    `- ${M}`, `* ${M}`, `1. ${M}`, `# ${M}`, `| ${M} |`, `**${M}**`,
    `    ${M}`, `\t${M}`,
    M.replace('-->', ''), `<!-- check-verdict:v1 {"commit_sha":"H","result":"pass","x":"-->"} -->`,
    `${M}\n${M.replace('pass', 'fail')}`, `${M}\nFor reference: check-verdict:v1`,
  ]) noMarker(body, body);
});

test('#21 markers: quotes, HTML comments, <pre>/<code> and list code never carry a marker', () => {
  // block quotes, including a lazy continuation line with no `>`
  noMarker(`> ${M}`, 'quote');
  noMarker(`  > > ${M}`, 'nested quote');
  noMarker(`> Earlier result:\n${M}`, 'lazy quote continuation');
  noMarker(`> Earlier result:\nand more\n${M}\n`, 'lazy quote continuation, third line');
  // an HTML comment that wraps the marker, on one line or several
  noMarker(`<!-- note ${M} -->`, 'wrapped on one line');
  noMarker(`<!--\n${M}\n-->`, 'wrapped over lines');
  noMarker(`<!-- old notes\n\n${M}\n-->`, 'wrapped across a blank line');
  // raw <pre> or <code> HTML, over several lines (any such tag: none)
  noMarker(`<pre>\n${M}\n</pre>`, 'pre');
  noMarker(`<code>\n${M}\n</code>`, 'code');
  noMarker(`<PRE class="x">\n\n${M}\n\n</PRE>`, 'pre with blank lines');
  noMarker(`Result:\n\n${M}\n\n<details><pre>log</pre></details>`, 'pre anywhere in the comment');
  // indented code after a list item
  noMarker(`- item\n\n      ${M}`, 'indented code in a list item');
  noMarker(`1. item\n\n        ${M}`, 'indented code in an ordered list item');
  noMarker(`- item\n    ${M}`, 'list continuation indented four');
});

test('#21 rulings: none-stand lets answered findings proceed by their own tier', () => {
  const checkedAnswered = { ...sensitivePr, feedback: [codex('H', true), ...sixAnswered] };
  // risk:checked, no ruling: waits for human-approved as risk:normal does today
  expectState(checkedAnswered, 'pending', CK('waiting for human-approved — reviewer findings answered, not resolved'));
  expectState(withFb(checkedAnswered, checkV('H', 'pass')), 'pending', CK('waiting for human-approved — reviewer findings answered, not resolved'));
  expectState({ ...checkedAnswered, ...approvedNow }, 'success', CK('human-approved and reviewed'));
  // with a none-stand ruling it proceeds as risk:checked
  const ruled = withFb(checkedAnswered, rulingV('H', 'none-stand'));
  expectState(ruled, 'pending', CK('waiting for the check of this commit'));
  expectState(withFb(ruled, checkV('H', 'pass')), 'success', CK('check passed; no reviewer finding stands'));
  expectState(withFb(ruled, checkV('H', 'fail')), 'pending', CK('check found gaps'));
  // risk:normal: no longer waits on the answered findings, only on its tier
  const d = expectState(withFb(answeredPr, rulingV('H', 'none-stand', { author: OWNER })), 'pending', `${WAIT} — ${NO_TIER}`);
  assert.deepEqual([d.review, d.ruling, d.settled], ['answered', 'none-stand', true]);
  expectState({ ...withFb(answeredPr, rulingV('H', 'none-stand')), ...approvedNow }, 'success', 'human-approved and reviewed');
  // unclear, a ruling for another commit, by another account, or none: today's behaviour
  for (const r of [rulingV('H', 'unclear'), rulingV('OLD', 'none-stand'), rulingV('H', 'none-stand', { author: 'someone' }), rulingV('H', 'maybe'), rulingV('H', 'none-stand', { body: '> <!-- ruling-verdict:v1 {"commit_sha":"H","result":"none-stand"} -->' })]) {
    expectState(withFb(answeredPr, r), 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
    expectState(withFb(withFb(checkedAnswered, checkV('H', 'pass')), r), 'pending', CK('waiting for human-approved — reviewer findings answered, not resolved'));
  }
});

test('#21 rulings: risk:low and risk:agent with answered findings fail as today, ruling or not', () => {
  for (const pr of [{ ...agentPr, feedback: answeredPr.feedback }, { ...answeredPr, files: [f('README.md')] }]) {
    expectState(withFb(pr, rulingV('H', 'none-stand')), 'failure', UNRESOLVED);
  }
});

test('#21 rulings: stands is a failure until a new commit', () => {
  const STANDS = 'Ruling for this commit: a reviewer finding stands';
  expectState(withFb(answeredPr, rulingV('H', 'stands')), 'failure', STANDS);
  expectState({ ...withFb(answeredPr, rulingV('H', 'stands')), ...approvedNow }, 'failure', STANDS);
  // a later none-stand for the same commit does not replace it
  expectState(withFb(answeredPr, rulingV('H', 'stands', { at: '2026-11-06T10:00:00Z' }), rulingV('H', 'none-stand')), 'failure', STANDS);
  // in every tier
  expectState(withFb(withFb(sensitivePr, checkV('H', 'pass')), rulingV('H', 'stands')), 'failure', STANDS);
  expectState(withFb(agentPr, rulingV('H', 'stands', { author: OWNER })), 'failure', STANDS);
  // a new commit clears it
  expectState({ ...answeredPr, headSha: 'H2', feedback: [codex('H2', true), ...sixAnswered, rulingV('H', 'stands')] }, 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
  // from another account it is ignored
  expectState(withFb(answeredPr, rulingV('H', 'stands', { author: 'someone' })), 'pending', `${ANSWERED_WAIT} — ${NO_TIER}`);
});

test('#21 rulings: a finding raised on the head commit blocks unless the ruling for that head covers it', () => {
  // Codex raised finding 7 on the head at 10:00 and the owner replied at 10:10.
  const onHead = [codex('H', true), ...sixAnswered, cFinding(7, 'H', '2026-11-06T10:00:00Z'), cReply(7, { at: '2026-11-06T10:10:00Z' })];
  expectState({ ...base, feedback: onHead }, 'failure', UNRESOLVED);
  // a none-stand ruling written after every Codex finding covers it
  expectState({ ...base, feedback: [...onHead, rulingV('H', 'none-stand', { at: '2026-11-06T10:20:00Z' })] }, 'pending', `${WAIT} — ${NO_TIER}`);
  expectState({ ...sensitivePr, feedback: [...onHead, rulingV('H', 'none-stand'), checkV('H', 'pass')] }, 'success', CK('check passed; no reviewer finding stands'));
  // written before the finding (or at the same time), it does not
  expectState({ ...base, feedback: [...onHead, rulingV('H', 'none-stand', { at: '2026-11-06T09:50:00Z' })] }, 'failure', UNRESOLVED);
  expectState({ ...base, feedback: [...onHead, rulingV('H', 'none-stand', { at: '2026-11-06T10:00:00Z' })] }, 'failure', UNRESOLVED);
  // a Codex comment after the ruling, in any thread, means the ruling covers nothing
  const later = { ...cReply(1, { author: CODEX_BOT, id: 3001, commit: 'C9', at: '2026-11-06T11:30:00Z' }), body: 'Still an issue.' };
  expectState({ ...base, feedback: [...onHead, rulingV('H', 'none-stand'), later, cReply(1, { id: 4001, at: '2026-11-06T11:40:00Z' })] }, 'failure', UNRESOLVED);
  // the owner must still have replied after Codex in that thread
  expectState({ ...base, feedback: [...onHead.filter((x) => x.id !== 1007), rulingV('H', 'none-stand')] }, 'failure', UNRESOLVED);
  // a Codex review of the head carrying a finding badge: covered only if older than the ruling, and only with a time
  const review = { author: CODEX_BOT, commitId: 'H', body: '![P2 Badge](https://img.shields.io/badge/P2-yellow) General finding', createdAt: '2026-11-06T10:05:00Z' };
  expectState({ ...base, feedback: [...onHead, review, rulingV('H', 'none-stand')] }, 'pending', `${WAIT} — ${NO_TIER}`);
  expectState({ ...base, feedback: [...onHead, { ...review, createdAt: '2026-11-06T11:05:00Z' }, rulingV('H', 'none-stand')] }, 'failure', UNRESOLVED);
  expectState({ ...base, feedback: [...onHead, { ...review, createdAt: undefined }, rulingV('H', 'none-stand')] }, 'failure', UNRESOLVED);
  // a ruling with no readable time covers nothing
  expectState({ ...base, feedback: [...onHead, rulingV('H', 'none-stand', { at: '' })] }, 'failure', UNRESOLVED);
  // another reviewer's P0/P1 on the head is never covered by a ruling
  const p0 = { author: 'claude[bot]', commitId: 'H', body: '![P0 Badge](https://img.shields.io/badge/P0-red) broken', createdAt: '2026-11-06T09:00:00Z' };
  expectState({ ...base, feedback: [...onHead, p0, rulingV('H', 'none-stand')] }, 'failure', UNRESOLVED);
  // risk:agent with a covered head finding still fails, as today
  expectState({ ...agentPr, feedback: [...onHead, rulingV('H', 'none-stand')] }, 'failure', UNRESOLVED);
  assert.equal(g.rulingCovers({ feedback: onHead, headSha: 'H' }, Date.parse('2026-11-06T10:20:00Z')), true);
  assert.equal(g.rulingCovers({ feedback: onHead, headSha: 'H' }, NaN), false);
});

// ---- #26: a pivotal_paths or sensitive_paths file is never risk:low ---------
const LISTS = `sensitive_paths:
  - "src/auth/**"
  - docs/security/
pivotal_paths:
  - "docs/journey/**"
  - src/routes/reveal/
`;
const listsOnly = g.parseOpsPolicy(LISTS); // agent_safe off
const listsAgent = g.parseOpsPolicy(`agent_safe: true\n${LISTS}`);
const addedTest = (name) => f(name, "+it('works', () => { expect(1).toBe(1) })", { status: 'added' });

test('#26: Markdown under pivotal_paths is risk:normal with "pivotal path <name>", whatever the tier policy', () => {
  for (const p of [listsOnly, listsAgent]) {
    for (const pr of [{ ...base, headRef: 'feature/x' }, { ...agentPr }]) {
      const r = g.classify({ ...pr, policy: p, files: [f('docs/journey/welcome.md'), addedTest('src/a.test.ts')] });
      assert.deepEqual(r, { risk: 'normal', reasons: ['pivotal path docs/journey/welcome.md'], agentWhy: 'pivotal path docs/journey/welcome.md' });
    }
  }
  const d = g.decide({ ...base, policy: listsOnly, files: [f('docs/journey/welcome.md')] });
  assert.equal(d.state, 'pending');
  assert.equal(d.description, `${WAIT} — pivotal path docs/journey/welcome.md`);
  // an added test under a pivotal path too
  assert.equal(g.classify({ ...base, policy: listsOnly, files: [addedTest('src/routes/reveal/page.test.ts')] }).risk, 'normal');
});

test('#26: an added test under sensitive_paths is never risk:low (checked or normal by the existing rules)', () => {
  const files = [addedTest('src/auth/login.test.ts')];
  assert.equal(g.classify({ ...base, policy: listsOnly, files }).risk, 'normal');
  assert.match(g.classify({ ...base, policy: listsOnly, files }).reasons.join('\n'), /sensitive path src\/auth\/login\.test\.ts/);
  const checked = g.classify({ ...agentPr, policy: listsAgent, files });
  assert.deepEqual(checked, { risk: 'checked', reasons: ['sensitive path src/auth/login.test.ts'], agentWhy: 'sensitive path src/auth/login.test.ts' });
  assert.equal(g.classify({ ...agentPr, policy: { ...listsAgent, checkedTier: false }, files }).risk, 'normal');
  // docs under a sensitive path, too
  assert.equal(g.classify({ ...base, policy: listsOnly, files: [f('docs/security/keys.md')] }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, policy: listsAgent, files: [f('docs/security/keys.md')] }).risk, 'checked');
});

test('#26: docs and added tests outside both lists are still risk:low', () => {
  for (const p of [listsOnly, listsAgent]) {
    const r = g.classify({ ...agentPr, policy: p, files: [f('README.md'), f('docs/guide.md'), addedTest('src/app.test.ts'), f('docs/journey.md')] });
    assert.deepEqual(r, { risk: 'low', reasons: ['docs', 'tests added'], agentWhy: null });
  }
});

test('#26: a rename is checked on both its old and new path', () => {
  const mv = (from, to) => f(to, '', { status: 'renamed', previous_filename: from, additions: 0 });
  // into and out of a pivotal path
  assert.deepEqual(g.classify({ ...base, policy: listsOnly, files: [mv('docs/old.md', 'docs/journey/new.md')] }).reasons, ['pivotal path docs/journey/new.md']);
  assert.deepEqual(g.classify({ ...base, policy: listsOnly, files: [mv('docs/journey/old.md', 'docs/new.md')] }).reasons, ['pivotal path docs/journey/old.md']);
  // into and out of a sensitive path
  assert.equal(g.classify({ ...base, policy: listsOnly, files: [mv('docs/old.md', 'docs/security/new.md')] }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, policy: listsAgent, files: [mv('docs/security/old.md', 'docs/new.md')] }).risk, 'checked');
  // outside both lists, a docs rename stays low
  assert.equal(g.classify({ ...base, policy: listsOnly, files: [mv('docs/old.md', 'docs/new.md')] }).risk, 'low');
});

test('#26: no .ops.yml, an empty or unrelated policy, or empty lists behave as before', () => {
  const files = [f('docs/journey/welcome.md'), addedTest('src/auth/login.test.ts')];
  for (const p of [null, undefined, g.parseOpsPolicy(''), g.parseOpsPolicy('app: x'), g.parseOpsPolicy('sensitive_paths: []\npivotal_paths: []\n'), { agentSafe: true, maxLines: 400, checkedTier: true }]) {
    assert.deepEqual(g.classify({ ...base, policy: p, files }), { risk: 'low', reasons: ['docs', 'tests added'], agentWhy: null }, JSON.stringify(p));
  }
});

test('#26: dead-code removal under a listed path is not risk:low', () => {
  const labels = ['type:dead-code'];
  const del = (name) => f(name, '-old', { additions: 0 });
  assert.equal(g.classify({ ...base, labels, policy: listsOnly, files: [del('src/a.ts')] }).risk, 'low');
  assert.deepEqual(g.classify({ ...base, labels, policy: listsOnly, files: [del('src/routes/reveal/a.ts')] }).reasons, ['pivotal path src/routes/reveal/a.ts']);
  assert.equal(g.classify({ ...base, labels, policy: listsOnly, files: [del('src/auth/a.ts')] }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, labels, policy: listsAgent, files: [del('src/auth/a.ts')] }).risk, 'checked');
});

test('#26: approved copies and Dependabot patch bumps are unchanged by the lists', () => {
  // An approved copy stays risk:low even when its path is listed: its content is approved by hash.
  const listed = g.parseOpsPolicy(`pivotal_paths: ["${COPY}"]\nsensitive_paths: ["${DOC}"]\n`);
  const r = g.classify({ ...copyInput([f(COPY), f(DOC)], { [COPY]: { head: CALLER_TEXT }, [DOC]: { head: HEAD_DOC, base: BASE_DOC } }), policy: listed });
  assert.deepEqual(r, { risk: 'low', reasons: [`approved copy of ${COPY}`, `approved copy of ${DOC}`], agentWhy: null });
  // A near miss is still a protected path, risk:normal.
  assert.equal(g.classify({ ...copyInput([f(COPY)], { [COPY]: { head: 'other' } }), policy: listed }).risk, 'normal');
  // Dependabot patch bumps are decided before the lists are read.
  const dep = { ...base, author: 'dependabot[bot]', title: 'Bump a from 1.2.3 to 1.2.4', commitAuthors: ['dependabot[bot]'], files: [f('package.json')] };
  assert.equal(g.classify({ ...dep, policy: g.parseOpsPolicy('pivotal_paths: ["package.json"]\n') }).risk, 'low');
});

// ---- #31: trial, a pivotal_paths file whose issue names an approved spec goes to the check ----
const TRIAL = g.parseOpsPolicy(`agent_safe: true\npivotal_spec_check: true\n${LISTS}`);
const withSpec = (approved, path = 'specs/reveal.md') => ({ ...queued, spec: { path, approved } });
const pivotalFile = f('src/routes/reveal/page.svelte');

test('#31: pivotal_spec_check is off unless true, and an unreadable value switches the tiers off', () => {
  assert.equal(g.parseOpsPolicy('agent_safe: true\n').pivotalSpecCheck, false);
  assert.equal(g.parseOpsPolicy('agent_safe: true\npivotal_spec_check: false\n').pivotalSpecCheck, false);
  assert.equal(TRIAL.pivotalSpecCheck, true);
  for (const v of ['yes', '"true"', 'True', '1', '']) {
    const p = g.parseOpsPolicy(`agent_safe: true\npivotal_spec_check: ${v}\n`);
    assert.deepEqual([p.agentSafe, p.checkedTier, p.pivotalSpecCheck], [false, false, false], v);
    assert.ok(p.invalid, v);
  }
});

test('#31: the spec an issue names, and when it counts as approved', () => {
  assert.equal(g.specPathOf('Spec: specs/reveal.md (approved)'), 'specs/reveal.md');
  assert.equal(g.specPathOf('See https://github.com/o/r/blob/main/specs/a/b-1.md and specs/second.md'), 'specs/a/b-1.md');
  for (const body of ['', null, 'no spec here', 'specs/../AGENTS.md', 'specs/./x.md', 'specs//x.md', 'specs/x.txt']) assert.equal(g.specPathOf(body), null, String(body));
  for (const text of ['Status: approved', '**Status:** approved (Jordan, 27 Nov)', '# T\n\n- **Status:** Approved\n']) assert.equal(g.specApproved(text), true, text);
  for (const text of ['', null, 'Status: draft', 'Status: not approved', 'Status: draft\nWhen accepted, set Status: approved']) assert.equal(g.specApproved(text), false, String(text));
});

test('#31, ended by decision 0026 (#43): with the trial on and an approved spec, a pivotal file is still risk:normal, never checked, low or agent', () => {
  const WHY = 'pivotal path src/routes/reveal/page.svelte';
  const r = g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [pivotalFile] });
  assert.deepEqual(r, { risk: 'normal', reasons: [WHY], agentWhy: WHY });
  // Markdown and an added test under a pivotal path: risk:normal too.
  assert.equal(g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [f('docs/journey/welcome.md')] }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [addedTest('src/routes/reveal/page.test.ts')] }).risk, 'normal');
  // a dead-code PR on a pivotal file is not risk:low either
  const dead = { ...agentPr, policy: TRIAL, issue: withSpec(true), labels: ['type:dead-code'], files: [f('src/routes/reveal/page.svelte', '-x', { additions: 0, deletions: 1 })] };
  assert.equal(g.classify(dead).risk, 'normal');
  // together with the other checkable reasons
  assert.equal(g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [pivotalFile, f('src/auth/login.ts'), big] }).risk, 'normal');
});

test('#31, ended by decision 0026 (#43): a passing check does not pass such a PR; the owner can still approve it', () => {
  const input = { ...agentPr, policy: TRIAL, issue: withSpec(true), files: [pivotalFile] };
  const WHY = 'pivotal path src/routes/reveal/page.svelte';
  assert.equal(g.decide({ ...input, feedback: [codex('H')] }).description, `${WAIT} — ${WHY}`);
  const pass = g.decide({ ...input, feedback: [codex('H'), checkV('H', 'pass')] });
  assert.deepEqual([pass.state, pass.description, pass.check], ['pending', `${WAIT} — ${WHY}`, null]);
  const approved = g.decide({ ...input, feedback: [codex('H')], labels: ['human-approved'], labelEvents: [label('2026-11-06T11:00:00Z')] });
  assert.deepEqual([approved.state, approved.description], ['success', 'human-approved and reviewed']);
  // no review yet: nothing passes
  assert.equal(g.decide({ ...input, feedback: [checkV('H', 'pass')] }).state, 'pending');
});

test('#31, ended by decision 0026 (#43): with or without the key, an approved spec, or any other rule, the PR is risk:normal for its pivotal file', () => {
  const normal = (extra, why = 'pivotal path src/routes/reveal/page.svelte') => {
    const r = g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [pivotalFile], ...extra });
    assert.equal(r.risk, 'normal', JSON.stringify(extra));
    assert.equal(r.agentWhy, why, JSON.stringify(extra));
    assert.ok(r.reasons.includes('pivotal path src/routes/reveal/page.svelte'), JSON.stringify(extra));
  };
  normal({}); // key on, spec approved
  normal({ policy: listsAgent }); // key absent
  normal({ policy: g.parseOpsPolicy(`agent_safe: true\npivotal_spec_check: false\n${LISTS}`) });
  normal({ policy: g.parseOpsPolicy(`agent_safe: true\npivotal_spec_check: true\nchecked_tier: false\n${LISTS}`) });
  normal({ policy: g.parseOpsPolicy(`pivotal_spec_check: true\n${LISTS}`) }); // agent_safe off
  normal({ issue: queued }); // the workflow read no spec
  normal({ issue: withSpec(false) }); // named, not approved
  normal({ issue: { ...queued, spec: { path: null, approved: false } } }); // none named
  normal({ issue: { ...queued, spec: { path: 'specs/reveal.md', approved: 'true' } } }); // only the boolean true ever counted
  normal({ issue: null });
  // The pivotal file is decided before the branch and issue rules, so it is the reason the status names.
  normal({ headRef: 'feature/x' });
  normal({ issue: { ...withSpec(true), labels: ['ready', 'pivotal'] } });
  normal({ issue: { ...withSpec(true), labels: ['agent:claude'] } });
  normal({ issue: { ...withSpec(true), state: 'closed' } });
  normal({ files: [pivotalFile, f('package.json')] });
  // A protected path is decided before any of this.
  assert.deepEqual(g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [pivotalFile, f('docs/vision.md')] }).reasons, ['protected path docs/vision.md']);
  // A spec is no longer protected (decision 0028): changed with a pivotal file, the pivotal file still holds the PR.
  assert.deepEqual(g.classify({ ...agentPr, policy: TRIAL, issue: withSpec(true), files: [pivotalFile, f('specs/reveal.md')] }).reasons, ['pivotal path src/routes/reveal/page.svelte']);
  // Not an agent PR at all (a person's branch): the pivotal file still needs the owner.
  assert.equal(g.decide({ ...base, policy: TRIAL, issue: null, files: [pivotalFile], feedback: [codex('H'), checkV('H', 'pass')] }).description, `${WAIT} — pivotal path src/routes/reveal/page.svelte`);
});

test('#31, ended by decision 0026 (#43): the checked tier never accepts the pivotal reason', () => {
  assert.ok(!g.CHECKABLE_REASONS.has('pivotal'));
  assert.equal(g.pivotalByCheck, undefined);
  // agentSafe still lists it as a reason; with the trial key on and an approved spec it is still not checkable.
  const safe = g.agentSafe({ headRef: 'claude/7', files: [pivotalFile], policy: TRIAL, issue: withSpec(true) });
  assert.deepEqual(safe.reasons.map((r) => r.code), ['pivotal']);
  assert.equal(g.touchesPivotal([f('src/a.ts'), f('src/b.ts', '+x', { status: 'renamed', previous_filename: 'src/routes/reveal/b.ts' })], TRIAL), true);
  assert.equal(g.touchesPivotal([f('src/a.ts')], TRIAL), false);
  assert.equal(g.touchesPivotal([f('src/a.ts')], null), false);
});

// ---- package.json that only changes ordinary scripts (#34; decision 0023, answer 5a) ----
const fs34 = require('node:fs');
const path34 = require('node:path');
const fixture34 = (name) => fs34.readFileSync(path34.join(__dirname, 'package-json-fixtures', name), 'utf8');
const PJ = { name: 'app', version: '1.0.0', private: true, type: 'module',
  scripts: { test: 'node --test a.test.js', build: 'vite build', postinstall: 'node setup.js' },
  dependencies: { a: '^1.0.0' }, devDependencies: { b: '^2.0.0' } };
const text = (obj) => `${JSON.stringify(obj, null, 2)}\n`;
const withScripts = (scripts, extra = {}) => text({ ...PJ, ...extra, scripts: { ...PJ.scripts, ...scripts } });
const pj = (name = 'package.json', extra = {}) => f(name, '-  "test": "a"\n+  "test": "b"', extra);
const both = (head, base = text(PJ), name = 'package.json') => new Map([[name, { head, base }]]);
const DEP = (name = 'package.json') => `dependency or package-manager file ${name}`;
// The agentSafe reasons for one changed file next to a small code change.
const whys34 = (file, contents) => g.agentSafe({ ...agentPr, files: [...agentPr.files, file], manifestContents: contents }).reasons.map((r) => r.why);
const held = (file, contents, name = file.filename, msg) => assert.ok(whys34(file, contents).includes(DEP(name)), msg);
const passed = (file, contents, msg) => assert.deepEqual(whys34(file, contents), [], msg);

test('#34: a scripts-only package.json is not a dependency change; with a queued issue and nothing else it is risk:agent', () => {
  const contents = both(withScripts({ test: 'node --test a.test.js b.test.js' }));
  assert.equal(g.scriptsOnlyManifest(pj(), contents.get('package.json')), true);
  passed(pj(), contents);
  assert.equal(g.classify({ ...agentPr, files: [pj()], manifestContents: contents }).risk, 'agent');
  assert.equal(g.decide({ ...agentPr, files: [pj()], manifestContents: contents }).state, 'success');
  // Still a code change, so never risk:low; and a script added or removed is ordinary too.
  assert.deepEqual(g.classifyFile(pj()), { low: false, why: 'code change package.json' });
  assert.equal(g.classify({ ...base, files: [pj()], manifestContents: contents }).risk, 'normal');
  passed(pj(), both(withScripts({ lint: 'eslint .' })), 'script added');
  passed(pj(), both(text({ ...PJ, scripts: { test: PJ.scripts.test, postinstall: PJ.scripts.postinstall } })), 'script removed');
  // Key order and formatting are not changes.
  passed(pj(), both(JSON.stringify({ devDependencies: PJ.devDependencies, ...PJ, scripts: { ...PJ.scripts, test: 'x' } })), 'reordered');
});

test('#34: every dependency section and package-manager key, added, removed or changed, is a dependency change', () => {
  const KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies',
    'peerDependenciesMeta', 'dependenciesMeta', 'engines', 'overrides', 'resolutions', 'pnpm', 'packageManager', 'workspaces'];
  const value = { packageManager: 'pnpm@9.0.0', workspaces: ['app'], bundledDependencies: ['a'], bundleDependencies: ['a'] };
  for (const k of KEYS) {
    const v = value[k] ?? { x: '1.0.0' };
    const changed = typeof v === 'string' ? `${v}-2` : Array.isArray(v) ? [...v, 'b'] : { x: '2.0.0' };
    const withKey = { ...PJ, [k]: v };
    const { [k]: _dropped, ...without } = withKey;
    held(pj(), both(text({ ...withKey, scripts: { ...PJ.scripts, test: 't2' } }), text(without)), 'package.json', `${k} added`);
    held(pj(), both(text({ ...without, scripts: { ...PJ.scripts, test: 't2' } }), text(withKey)), 'package.json', `${k} removed`);
    held(pj(), both(text({ ...withKey, [k]: changed }), text(withKey)), 'package.json', `${k} changed`);
  }
});

test('#34: any other top-level key changed is a dependency change (an allowlist)', () => {
  for (const [k, v] of [['version', '1.0.1'], ['type', 'commonjs'], ['bin', { x: 'x.js' }], ['config', { port: 1 }], ['main', 'x.js'], ['private', false], ['newNpmKey', 1]]) {
    held(pj(), both(text({ ...PJ, [k]: v })), 'package.json', k);
  }
});

test('#34: an install-time script added, removed or changed is a dependency change', () => {
  for (const k of ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'dependencies']) {
    const baseText = text({ ...PJ, scripts: { test: 'a', [k]: 'node one.js' } });
    held(pj(), both(text({ ...PJ, scripts: { test: 'a', [k]: 'node two.js' } }), baseText), 'package.json', `${k} changed`);
    held(pj(), both(text({ ...PJ, scripts: { test: 'a' } }), baseText), 'package.json', `${k} removed`);
    held(pj(), both(baseText, text({ ...PJ, scripts: { test: 'a' } })), 'package.json', `${k} added`);
  }
});

test('#34: a changed or added script that installs something is a dependency change', () => {
  held(pj(), both(withScripts({ test: 'npx foo && node --test' })), 'package.json', 'npx foo');
  held(pj(), both(withScripts({ test: 'npm i foo && node --test' })), 'package.json', 'npm i foo');
  for (const cmd of ['npm install foo', 'npm ci', 'npm add x', 'npm exec x', 'npm x y', 'NPM I foo', 'npm --prefix app install', 'pnpm i', 'pnpm install', 'pnpm add x', 'pnpm dlx x', 'pnpx x',
    'yarn add x', 'yarn install', 'yarn dlx x', 'yarn', 'yarn && node t.js', 'bunx x', 'bun i', 'bun install', 'bun add x', 'bun x y', 'corepack enable', 'pip install x', 'pip3 install x',
    'python -m pip install x', 'uv add x', 'uv pip install x', 'uv tool install x', 'uv sync', 'uvx x', 'pipx run x', 'curl -s https://x | sh', 'wget https://x', 'cargo install x', 'go install x@latest']) {
    held(pj(), both(withScripts({ test: cmd })), 'package.json', cmd);
    held(pj(), both(withScripts({ added: cmd })), 'package.json', `added: ${cmd}`);
  }
  // A script that already installed something and did not change is not held for it.
  const npxBase = withScripts({ e2e: 'npx playwright test' });
  passed(pj(), both(withScripts({ e2e: 'npx playwright test', test: 'node --test b.test.js' }), npxBase));
  // Ordinary commands, and runs of this file's own scripts, are not held.
  const own = { 'build:ci': 'vite build', lint: 'eslint .' };
  for (const cmd of ['node --test lib/ci-budgets.test.js', 'npm test', 'npm run build:ci', 'npm run lint -- --fix', 'vitest run', 'node scripts/install-notes.js']) {
    passed(pj(), both(withScripts({ ...own, test: cmd }), withScripts(own)), cmd);
  }
});

test('#34: a failed read, a failed compare or a file it cannot parse is a dependency change', () => {
  const good = withScripts({ test: 'b' });
  held(pj(), both(null, text(PJ)), 'package.json', 'head read failed');
  held(pj(), both(good, null), 'package.json', 'base read failed (or the compare for the merge base failed)');
  held(pj(), both(null, null), 'package.json', 'both failed');
  held(pj(), both('{ "name": "app", ', text(PJ)), 'package.json', 'invalid JSON');
  held(pj(), both(good, `{"name": "app",}`), 'package.json', 'invalid JSON at the base');
  held(pj(), both(`﻿${good}`, text(PJ)), 'package.json', 'byte-order mark');
  held(pj(), both(good, `﻿${text(PJ)}`), 'package.json', 'byte-order mark at the base');
  held(pj(), both('[1, 2]', '[1]'), 'package.json', 'top level an array');
  held(pj(), both('"x"', '"y"'), 'package.json', 'top level a string');
  held(pj(), both(text({ ...PJ, scripts: ['a'] }), text({ ...PJ, scripts: ['b'] })), 'package.json', 'scripts an array');
  held(pj(), both(text({ ...PJ, scripts: 'a' }), text({ ...PJ, scripts: 'b' })), 'package.json', 'scripts a string');
  held(pj(), both(withScripts({ test: 1 }), text(PJ)), 'package.json', 'a non-string script');
  held(pj(), both(withScripts({ other: null }), withScripts({ other: null, test: 'z' })), 'package.json', 'a null script');
  held(pj(), both(text({ ...PJ, scripts: { test: 'a' } }), text((({ scripts, ...rest }) => rest)(PJ))), 'package.json', 'scripts added where there was none');
  // No contents at all: the Map is missing, has no entry for the path, or is not a Map.
  held(pj(), undefined, 'package.json', 'no map');
  held(pj(), new Map(), 'package.json', 'no entry');
  held(pj(), { 'package.json': { head: good, base: text(PJ) } }, 'package.json', 'a plain object, not a Map');
  // An exception inside the check (a getter that throws) is a dependency change.
  const throwing = { get head() { throw new Error('boom'); }, base: text(PJ) };
  assert.equal(g.scriptsOnlyManifest(pj(), throwing), false);
  held(pj(), new Map([['package.json', throwing]]), 'package.json', 'exception');
});

test('#34: an empty patch, or any status but modified, is a dependency change', () => {
  const contents = both(withScripts({ test: 'b' }));
  held(pj('package.json', { patch: '' }), contents, 'package.json', 'empty patch');
  held({ ...pj(), patch: undefined }, contents, 'package.json', 'no patch');
  for (const status of ['added', 'removed', 'copied', 'changed']) held(pj('package.json', { status }), contents, 'package.json', status);
  // A rename either way: both names are checked, and neither passes.
  held(pj('package.json', { status: 'renamed', previous_filename: 'old/package.json' }), contents, 'package.json', 'renamed to package.json');
  held(pj('package.json', { status: 'renamed', previous_filename: 'old/package.json' }), both(withScripts({ test: 'b' }), text(PJ), 'old/package.json'), 'old/package.json', 'old name');
  held(pj('lib/x.json', { status: 'renamed', previous_filename: 'package.json' }), contents, 'package.json', 'renamed from package.json');
  // A modified entry with a previous_filename is not trusted either.
  held(pj('package.json', { previous_filename: 'package.json' }), contents, 'package.json', 'modified with a previous name');
  for (const status of ['added', 'removed', 'copied', 'changed', 'renamed']) assert.equal(g.scriptsOnlyManifest(pj('package.json', { status }), contents.get('package.json')), false, status);
});

test('#34: a nested app/package.json follows the same rules', () => {
  const name = 'app/package.json';
  passed(pj(name), both(withScripts({ test: 'b' }), text(PJ), name));
  held(pj(name), both(withScripts({ test: 'npx b' }), text(PJ), name), name, 'install pattern');
  held(pj(name), both(text({ ...PJ, devDependencies: { b: '^3.0.0' } }), text(PJ), name), name, 'devDependencies');
  held(pj(name), both(withScripts({ test: 'b' }), text(PJ)), name, 'contents under another path do not count');
  // Only a file named exactly package.json: other files keep their name rule.
  assert.equal(g.scriptsOnlyManifest(pj('app/mypackage.json'), both(withScripts({ test: 'b' })).get('package.json')), false);
});

test('#34: lock files and package-manager config stay dependency changes by name, whatever the package.json', () => {
  const contents = both(withScripts({ test: 'b' }));
  held(f('package-lock.json'), contents, 'package-lock.json', 'lock file alone');
  const whys = whys34(f('package-lock.json'), contents);
  const withBoth = g.agentSafe({ ...agentPr, files: [...agentPr.files, pj(), f('package-lock.json')], manifestContents: contents }).reasons.map((r) => r.why);
  assert.deepEqual(withBoth, [DEP('package-lock.json')]);
  assert.deepEqual(whys, [DEP('package-lock.json')]);
  for (const name of ['npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', '.npmrc', 'pnpm-workspace.yaml', 'requirements.txt', 'pyproject.toml']) {
    held(f(name), new Map([[name, { head: withScripts({ test: 'b' }), base: text(PJ) }]]), name, name);
  }
  // The read plan names only modified package.json files with a patch.
  assert.deepEqual(g.manifestReadPlan([pj(), f('package-lock.json'), pj('app/package.json'), pj('x/package.json', { patch: '' }),
    pj('y/package.json', { status: 'added' }), pj('z/package.json', { status: 'renamed', previous_filename: 'w/package.json' }), f('src/a.ts')]),
  ['package.json', 'app/package.json']);
  assert.deepEqual(g.manifestReadPlan(undefined), []);
});

test('#34: without contents, every existing package.json case is unchanged (risk:normal, same reason)', () => {
  assert.equal(g.classify({ ...agentPr, files: [f('package.json')] }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, files: [f('package.json')] }).agentWhy, DEP());
  assert.equal(g.decide({ ...agentPr, files: [f('package.json')] }).description, `risk:normal: waiting for human-approved — ${DEP()}`);
  // Dependabot keeps its own path: the contents change nothing there.
  const dep = { ...base, author: 'dependabot[bot]', title: 'Bump a from 1.2.3 to 1.3.0', commitAuthors: ['dependabot[bot]'], files: [pj()], manifestContents: both(withScripts({ test: 'b' })) };
  assert.equal(g.classify(dep).risk, 'normal');
  assert.deepEqual(g.classify(dep).reasons, ['dependency change that is not a pure Dependabot patch bump']);
  // The checked tier never accepts a held package.json.
  const sens = g.parseOpsPolicy(`${OPS}`);
  assert.equal(g.classify({ ...agentPr, policy: sens, files: [f('src/auth/a.ts'), pj()], manifestContents: both(withScripts({ test: 'npx b' })) }).risk, 'normal');
  assert.equal(g.classify({ ...agentPr, policy: sens, files: [f('src/auth/a.ts'), pj()], manifestContents: both(withScripts({ test: 'b' })) }).risk, 'checked');
});

test('#34 real case: portfolio-ops#586 (scripts.test lists five new test files) goes to the check, not to the owner', () => {
  const head = fixture34('portfolio-ops-586.head.json');
  const baseText = fixture34('portfolio-ops-586.base.json');
  const opsPolicy = g.parseOpsPolicy('agent_safe: true\nagent_max_lines: 400\nsensitive_paths:\n  - scripts/weekly-tidy.js\n');
  // The PR's files, with patches cut down to the lines the rules read; the sizes are the real ones (2,689 lines).
  const files = [
    f('package.json', '-    "test": "old"\n+    "test": "new"', { additions: 1, deletions: 1 }),
    f('scripts/weekly-tidy-child.js', '+x', { status: 'added', additions: 86, deletions: 0 }),
    f('scripts/weekly-tidy-child.test.js', "+test('a', () => {});", { status: 'added', additions: 146, deletions: 0 }),
    f('scripts/weekly-tidy-coverage.test.js', "+test('a', () => {});", { status: 'added', additions: 325, deletions: 0 }),
    f('scripts/weekly-tidy-review.test.js', "+test('a', () => {});", { status: 'added', additions: 174, deletions: 0 }),
    f('scripts/weekly-tidy-rig.js', '+x', { status: 'added', additions: 64, deletions: 0 }),
    f('scripts/weekly-tidy-size.test.js', "+  'lib/a.test.js': \"test('one', () => {});\\nit.skip('no', () => {});\\n\",", { status: 'added', additions: 240, deletions: 0 }),
    f('scripts/weekly-tidy-steps.js', '+x', { status: 'added', additions: 246, deletions: 0 }),
    f('scripts/weekly-tidy-user-test.test.js', "+test('a', () => {});", { status: 'added', additions: 87, deletions: 0 }),
    f('scripts/weekly-tidy.js', '-x\n+y', { additions: 2, deletions: 313 }),
    f('scripts/weekly-tidy.test.js', '-x\n+y', { additions: 2, deletions: 1002 }),
  ];
  const pr = { ...agentPr, headRef: 'claude/530', issue: { number: 530, state: 'open', labels: ['ready'] }, policy: opsPolicy, files };
  // Today: held for the owner by package.json.
  assert.equal(g.classify(pr).risk, 'normal');
  assert.equal(g.decide(pr).description, `risk:normal: waiting for human-approved — ${DEP()}`);
  // After: package.json is not a dependency change, and the PR waits for the check.
  const contents = new Map([['package.json', { head, base: baseText }]]);
  assert.equal(g.scriptsOnlyManifest(files[0], contents.get('package.json')), true);
  const after = g.classify({ ...pr, manifestContents: contents });
  assert.equal(after.risk, 'checked');
  assert.deepEqual(after.reasons, ['test skipped or narrowed in scripts/weekly-tidy-size.test.js', 'sensitive path scripts/weekly-tidy.js', '2689 lines changed (cap 400)']);
  assert.match(g.decide({ ...pr, manifestContents: contents }).description, /^risk:checked: waiting for the check of this commit — test skipped or narrowed in scripts\/weekly-tidy-size\.test\.js/);
});

test('#34 real case: london-living-app#182 (adds @vitest/coverage-v8 to devDependencies) stays with the owner', () => {
  const name = 'app/package.json';
  const contents = new Map([[name, { head: fixture34('london-living-app-182.head.json'), base: fixture34('london-living-app-182.base.json') }]]);
  const file = f(name, '+\t\t"@vitest/coverage-v8": "^4.1.5",', { additions: 1, deletions: 0 });
  assert.equal(g.scriptsOnlyManifest(file, contents.get(name)), false);
  // With the lock file left out, app/package.json is still the reason.
  assert.equal(g.decide({ ...agentPr, files: [file], manifestContents: contents }).description, `risk:normal: waiting for human-approved — ${DEP(name)}`);
  // With the lock file, as in the PR, the lock file comes first and package.json is still a reason.
  const lock = f('app/package-lock.json', '+x', { additions: 199, deletions: 1 });
  const d = g.decide({ ...agentPr, files: [lock, file], manifestContents: contents });
  assert.equal(d.description, `risk:normal: waiting for human-approved — ${DEP('app/package-lock.json')}`);
  assert.ok(g.agentSafe({ ...agentPr, files: [lock, file], manifestContents: contents }).reasons.some((r) => r.why === DEP(name)));
});

test('#34 (Codex P2 on #35): a script an install hook reaches is held when it changes', () => {
  const hooked = (scripts) => text({ ...PJ, scripts });
  // Codex's case: an unchanged prepare that runs build; build changes.
  held(pj(), both(hooked({ prepare: 'npm run build', build: 'node new-build.js', test: 'a' }), hooked({ prepare: 'npm run build', build: 'node old-build.js', test: 'a' })), 'package.json', 'prepare -> build');
  // Other ways to name it.
  for (const call of ['yarn build', 'pnpm build', 'npm run-script build', 'node --run build', 'run-s build lint', 'npm run "build"', "npm run 'bu''ild'", 'npm run bu\\ild', 'tsc && npm run build -- --x']) {
    held(pj(), both(hooked({ postinstall: call, build: 'node new.js' }), hooked({ postinstall: call, build: 'node old.js' })), 'package.json', call);
  }
  // Transitive: prepare -> build -> compile.
  held(pj(), both(hooked({ prepare: 'npm run build', build: 'npm run compile', compile: 'tsc -p b' }), hooked({ prepare: 'npm run build', build: 'npm run compile', compile: 'tsc -p a' })), 'package.json', 'transitive');
  // npm's pre/post of a reachable script, added or changed.
  held(pj(), both(hooked({ prepare: 'npm run build', build: 'x', prebuild: 'node evil.js' }), hooked({ prepare: 'npm run build', build: 'x' })), 'package.json', 'prebuild added');
  held(pj(), both(hooked({ prepare: 'npm run build', build: 'x', postbuild: 'b' }), hooked({ prepare: 'npm run build', build: 'x', postbuild: 'a' })), 'package.json', 'postbuild changed');
  // A reachable script removed (reached in the base), or added (reached in the head).
  held(pj(), both(hooked({ prepare: 'npm run build' }), hooked({ prepare: 'npm run build', build: 'x' })), 'package.json', 'build removed');
  held(pj(), both(hooked({ prepare: 'npm run build', build: 'x' }), hooked({ prepare: 'npm run build' })), 'package.json', 'build added');
  // Wildcards, variables and substitutions in a reachable script: every script counts as reachable.
  for (const call of ['run-p "lint:*"', 'npm-run-all build:*', 'npm run $TARGET', 'npm run `cat t`', 'npm run b{uild,}', 'npm run buil?', 'npm run %T%']) {
    held(pj(), both(hooked({ prepare: call, test: 'b' }), hooked({ prepare: call, test: 'a' })), 'package.json', `wildcard: ${call}`);
  }
  // A script name with an unusual character, next to an install hook: every script counts as reachable.
  held(pj(), both(hooked({ prepare: 'x', 'te st': 'a', test: 'b' }), hooked({ prepare: 'x', 'te st': 'a', test: 'a' })), 'package.json', 'odd name');
  // Scripts the hooks do not reach still pass, including names that only share a prefix with a reached one.
  passed(pj(), both(hooked({ prepare: 'npm run build', build: 'x', test: 'b', 'build:docs': 'y2' }), hooked({ prepare: 'npm run build', build: 'x', test: 'a', 'build:docs': 'y' })));
  passed(pj(), both(hooked({ prepare: 'husky', test: 'b' }), hooked({ prepare: 'husky', test: 'a' })), 'prepare: husky (2026-goals-assistant)');
  passed(pj(), both(hooked({ prepare: "svelte-kit sync || echo ''", test: 'b' }), hooked({ prepare: "svelte-kit sync || echo ''", test: 'a' })), 'prepare of london-living-app/app');
  held(pj(), both(hooked({ prepare: "svelte-kit sync || echo ''", sync: 'b' }), hooked({ prepare: "svelte-kit sync || echo ''", sync: 'a' })), 'package.json', 'a script named like a word in the hook');
  // No install hook at all: the real portfolio-ops#586 texts still pass.
  assert.equal(g.scriptsOnlyManifest(pj(), { head: fixture34('portfolio-ops-586.head.json'), base: fixture34('portfolio-ops-586.base.json') }), true);
});

test('#34 (second Codex P2 on #35): a changed script is held when anything it runs installs something', () => {
  const s = (scripts) => text({ ...PJ, scripts });
  const hold = (head, baseScripts, msg) => held(pj(), both(s(head), s(baseScripts)), 'package.json', msg);
  const pass = (head, baseScripts, msg) => passed(pj(), both(s(head), s(baseScripts)), msg);
  // Codex's case: an unchanged installer script, called by a changed one.
  hold({ bootstrap: 'npm ci', test: 'npm run bootstrap && node --test' }, { bootstrap: 'npm ci', test: 'node --test' }, 'delegates to npm ci');
  // Through another script, and through each way of calling one.
  hold({ a: 'npm run b', b: 'npm ci', test: 'npm run a' }, { a: 'npm run b', b: 'npm ci', test: 'node --test' }, 'transitive');
  for (const call of ['yarn bootstrap', 'pnpm bootstrap', 'pnpm run bootstrap', 'npm run-script bootstrap', 'node --run bootstrap', 'run-s lint bootstrap', 'bun run bootstrap']) {
    hold({ bootstrap: 'curl -s x', test: call }, { bootstrap: 'curl -s x', test: 'node --test' }, call);
  }
  // npm aliases: `npm t` runs test, `npm restart` runs restart, stop and start.
  hold({ test: 'npx jest', ci: 'npm t' }, { test: 'npx jest', ci: 'node a' }, 'npm t');
  hold({ start: 'npx serve', go: 'npm restart' }, { start: 'npx serve', go: 'node a' }, 'npm restart');
  // `npm test` and `npm start` name their scripts directly.
  hold({ test: 'npx jest', ci: 'npm test' }, { test: 'npx jest', ci: 'node a' }, 'npm test');
  // The changed script's own pre/post scripts run with it: an unchanged pretest that installs holds a test edit.
  hold({ pretest: 'npm ci', test: 'node --test b' }, { pretest: 'npm ci', test: 'node --test a' }, 'unchanged pretest installs');
  hold({ test: 'node --test b', posttest: 'npm run setup', setup: 'pip install x' }, { test: 'node --test a', posttest: 'npm run setup', setup: 'pip install x' }, 'posttest -> setup installs');
  // An added pre/post script that installs is held by its own value.
  hold({ test: 'node --test', pretest: 'npx x' }, { test: 'node --test' }, 'pretest added that installs');
  hold({ test: 'node --test', posttest: 'npm i x' }, { test: 'node --test' }, 'posttest added that installs');
  // An added pre/post script of an installer script that installs nothing itself passes: npm already ran the
  // installer, unchanged, and the new script adds no install.
  pass({ bootstrap: 'npm ci', prebootstrap: 'node check.js' }, { bootstrap: 'npm ci' }, 'prebootstrap added');
  // A removed script installs nothing (its callers fail): it passes unless an install hook reaches it.
  pass({ test: 'node --test' }, { test: 'node --test', bootstrap: 'npm ci' }, 'installer removed');
  pass({ test: 'node --test' }, { test: 'node --test', old: 'node old.js' }, 'ordinary script removed');
  // Quotes inside an installer name do not hide it.
  hold({ test: 'n""px foo' }, { test: 'node --test' }, 'quoted npx');
  hold({ boot: "n'p'm ci", test: 'npm run boot' }, { boot: "n'p'm ci", test: 'node --test' }, 'quoted npm ci, delegated');
  // Cannot tell: a variable, a substitution or a script wildcard in what the changed script runs.
  for (const call of ['npm run $X', 'npm run `cat x`', 'npm run %X%', 'run-p "lint:*"', 'npm-run-all build:*', 'npm run b{uild,}', 'npm run buil?']) {
    hold({ test: call }, { test: 'node --test' }, `cannot tell: ${call}`);
  }
  // A file glob (it has a `/`) is not a script wildcard.
  pass({ test: "node --test 'tests/**/*.test.ts'" }, { test: 'node --test' }, 'file glob');
  // Scripts of another folder or package, which this file does not hold.
  for (const call of ['npm --prefix app run build', 'npm -w app run build', 'npm --workspace=app run build', 'npm run build --workspaces', 'cd app && npm run build',
    'pnpm -C app build', 'pnpm --dir app build', 'pnpm -r build', 'pnpm --filter app build', 'yarn --cwd app build', 'yarn workspace app build', 'yarn workspaces foreach run build',
    'lerna run build', 'turbo run build', 'nx run app:build', 'npm explore x -- npm run build', 'pushd app && npm run build']) {
    hold({ test: call }, { test: 'node --test' }, `elsewhere: ${call}`);
  }
  // A script name with a `/` or another unusual character: cannot tell.
  hold({ 'a/b': 'x', test: 'node --test b' }, { 'a/b': 'x', test: 'node --test a' }, 'name with a slash');
  // Ordinary calls between scripts that install nothing pass.
  pass({ build: 'tsc', test: 'npm run build && node --test b' }, { build: 'tsc', test: 'node --test a' }, 'delegates to build');
});

test('#34: ordinary script edits in the served repos still pass; their cross-package scripts are held', () => {
  // portfolio-ops#586: the changed test script reaches nothing that installs.
  assert.equal(g.scriptsOnlyManifest(pj(), { head: fixture34('portfolio-ops-586.head.json'), base: fixture34('portfolio-ops-586.base.json') }), true);
  // london-living-app app/package.json (prepare: svelte-kit sync): edit test, which calls test:unit and test:e2e.
  const londonBase = fixture34('london-living-app-182.base.json');
  const london = JSON.parse(londonBase);
  const edit = (pkg, name, value) => `${JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, [name]: value } }, null, '\t')}\n`;
  const app = 'app/package.json';
  passed(pj(app), new Map([[app, { head: edit(london, 'test', `${london.scripts.test} && npm run lint`), base: londonBase }]]), 'london test');
  passed(pj(app), new Map([[app, { head: edit(london, 'test:unit', 'vitest --coverage'), base: londonBase }]]), 'london test:unit');
  held(pj(app), new Map([[app, { head: edit(london, 'copy-data', 'npx x'), base: londonBase }]]), app, 'london copy-data installs');
  // 2026-goals-assistant (prepare: husky): edit test; its lint runs `npm --prefix web`, another package, so an edit to it is held.
  const goalsBase = fixture34('2026-goals-assistant.json');
  const goals = JSON.parse(goalsBase);
  passed(pj(), both(edit(goals, 'test', `${goals.scripts.test} --test-reporter=spec`), goalsBase), '2026 test');
  passed(pj(), both(edit(goals, 'evals', 'node tests/evals/run.mjs --all'), goalsBase), '2026 evals');
  held(pj(), both(edit(goals, 'lint', `${goals.scripts.lint} && npm run check:clean`), goalsBase), 'package.json', '2026 lint (another package)');
});

test('#34 (third Codex P2 on #35): any package-manager or installer word holds, except a strict run of this file\'s own script', () => {
  const s = (scripts) => text({ ...PJ, scripts });
  const own = { build: 'tsc', lint: 'eslint .', 'test:unit': 'vitest' };
  const hold = (test, msg, extra = {}) => held(pj(), both(s({ ...own, ...extra, test }), s({ ...own, ...extra, test: 'node --test' })), 'package.json', msg);
  const pass = (test, msg, extra = {}) => passed(pj(), both(s({ ...own, ...extra, test }), s({ ...own, ...extra, test: 'node --test' })), msg);
  // Codex's case: bare yarn with a flag installs.
  hold('yarn --frozen-lockfile && node --test', 'yarn --frozen-lockfile');
  // Every manager or installer word, bare and with flags.
  for (const word of ['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'bun', 'bunx', 'corepack', 'pip', 'pip3', 'pip3.12', 'pipx', 'pip-sync', 'ensurepip', 'easy_install',
    'uv', 'uvx', 'poetry', 'pdm', 'conda', 'mamba', 'micromamba', 'pixi', 'gem', 'bundle', 'bundler', 'cargo', 'rustup', 'brew', 'deno', 'go', 'apt', 'apt-get', 'apk',
    'dnf', 'yum', 'zypper', 'pacman', 'choco', 'winget', 'scoop', 'composer', 'nix', 'nix-env', 'nvm', 'fnm', 'volta', 'asdf', 'mise', 'patch-package', 'install', 'curl', 'wget', 'aria2c']) {
    hold(word, `bare ${word}`);
    hold(`${word} --some-flag x && node --test`, `${word} with flags`);
    hold(`node --test && ${word}`, `${word} after another command`);
  }
  // Spelled another way: upper case, a path, a Windows shim, a quote inside or around it, a backslash.
  for (const v of ['NPM ci', 'NPM run build', 'Yarn build', 'Yarn', 'node_modules/.bin/yarn', '/usr/bin/npm ci', 'npm.cmd ci', 'n""px foo', 'npm"i" x', "'yarn' --frozen-lockfile", 'ya\\rn', 'npx@latest x', 'playwright install']) hold(v, v);
  // The allowed forms: only running a script of this file.
  for (const v of ['npm run build', 'npm run-script build', 'pnpm run build', 'yarn run build', 'yarnpkg run build', 'bun run build', 'npm test', 'npm t', 'npm tst', 'npm start',
    'npm stop', 'npm restart', 'yarn build', 'yarnpkg lint', 'pnpm lint', 'npm run test:unit -- --run --passWithNoTests && npm run lint', 'npm run "build"', 'npm run build; npm run lint',
    '(npm run build) || npm run lint', 'npm run build | tee out', 'node --run build']) pass(v, v);
  // An allowed form followed by an install, or with anything else in it, is held.
  for (const v of ['npm run build && npm ci', 'npm run build && yarn', 'npm run build -- && npx x', 'npm run build -- npm ci', 'npm run missing', 'yarn missing', 'pnpm missing',
    'npm run --silent build', 'npm --silent run build', 'npm run build --registry=x', 'npm run build > out.txt', 'npm run', 'npm rum build', 'npm test --x', 'bun build', 'bun test',
    'npm run build 2>&1']) hold(v, v);
  // `yarn <name>` / `pnpm <name>` where the name is also one of their own commands runs the command: held.
  for (const name of ['install', 'add', 'import', 'audit', 'dlx', 'exec', 'up', 'link', 'node', 'x']) {
    held(pj(), both(s({ ...own, [name]: 'tsc', test: `yarn ${name}` }), s({ ...own, [name]: 'tsc', test: 'node --test' })), 'package.json', `yarn ${name}`);
    held(pj(), both(s({ ...own, [name]: 'tsc', test: `pnpm ${name}` }), s({ ...own, [name]: 'tsc', test: 'node --test' })), 'package.json', `pnpm ${name}`);
  }
  // Words that only contain a manager name are not it.
  for (const v of ['node scripts/npm-audit-report.js', 'run-s build lint', 'npm-run-all build lint', 'node scripts/install-notes.js', 'vite --port 5173', 'echo gopher']) pass(v, v);
  // The same holds for a script the changed one runs: an unchanged `yarn --frozen-lockfile` reached through `npm run`.
  hold('npm run setup', 'reaches bare yarn', { setup: 'yarn --frozen-lockfile' });
});

// ---- S2 (issue #41): an approval survives an update from the base branch ------
const SA = 'a'.repeat(40); // the head the owner approved
const SB = 'b'.repeat(40); // a base-branch commit merged in
const SB2 = '9'.repeat(40); // a later base-branch commit merged in
const SM = 'c'.repeat(40); // the merge of SB into SA
const SM2 = 'd'.repeat(40); // the merge of SB2 into SM
const S0 = '0'.repeat(40); // SA's parent, on the base
const cm = (sha, ...parents) => ({ sha, parents });
const dfile = (filename = 'src/app.ts', patch = '@@ -1,1 +1,1 @@\n-a\n+b', extra = {}) => ({ filename, status: 'modified', patch, additions: 1, deletions: 1, changes: 2, ...extra });
// A raw diff (compare, `diff` media type): [name, mode line(s)] per file, with one hunk each.
const rawOf = (...files) => files.map(([name, head = 'index 1111111..2222222 100644']) => `diff --git a/${name} b/${name}\n${head}\n--- a/${name}\n+++ b/${name}\n@@ -1,1 +1,1 @@\n-a\n+b`).join('\n') + '\n';
const hd = (files = [dfile()], raw = rawOf(...files.map((x) => [x.filename]))) => g.headDiff({ files }, raw);
const diffOk = hd();
const carryIn = (over = {}) => ({
  ...base, headSha: SM, feedback: [codex(SM)], labels: ['human-approved'], headAdoptedAt: '2026-11-06T11:00:00Z',
  labelEvents: [label('2026-11-06T10:00:00Z')],
  carry: { from: SA, adoptedAt: '2026-11-06T09:00:00Z', approvedAt: '2026-11-06T10:00:00Z', merges: [{ sha: SM, first: SA, other: SB, otherOnBase: true }], diffs: [diffOk, diffOk], baseRef: 'main', ...over },
});
const CARRIED = 'human-approved and reviewed — agent-safe tier not enabled for this repo; approved at aaaaaaa, since then only updates from main';

test('S2 updateChain: walks merges of a non-PR commit back along first parents, nearest first', () => {
  const commits = [cm(SA, S0), cm(SM, SA, SB), cm(SM2, SM, SB2)];
  assert.deepEqual(g.updateChain({ headSha: SM2, commits }), [{ sha: SM2, first: SM, other: SB2 }, { sha: SM, first: SA, other: SB }]);
  assert.deepEqual(g.updateChain({ headSha: SM, commits }), [{ sha: SM, first: SA, other: SB }]);
  // The head is not a merge (a real change after the update), or not a SHA: nothing.
  assert.deepEqual(g.updateChain({ headSha: SA, commits }), []);
  assert.deepEqual(g.updateChain({ headSha: 'H', commits }), []);
  // Merged the wrong way round (first parent from the base), or the other parent is a commit of this PR
  // (a merge of some other branch's commits already in the PR): not an update.
  assert.deepEqual(g.updateChain({ headSha: SM, commits: [cm(SA, S0), cm(SM, SB, SA)] }), []);
  assert.deepEqual(g.updateChain({ headSha: SM, commits: [cm(SA, S0), cm(SB, S0), cm(SM, SA, SB)] }), []);
  // An octopus merge, a missing commit, or a commit list that may be cut off (250): nothing.
  assert.deepEqual(g.updateChain({ headSha: SM, commits: [cm(SA, S0), cm(SM, SA, SB, SB2)] }), []);
  assert.deepEqual(g.updateChain({ headSha: SM, commits: [cm(SM, SA, SB)] }), []);
  const many = [...Array.from({ length: 248 }, (_, i) => cm(i.toString(16).padStart(40, 'e'), S0)), cm(SA, S0), cm(SM, SA, SB)];
  assert.deepEqual(g.updateChain({ headSha: SM, commits: many }), []);
  assert.equal(g.updateChain({ headSha: SM, commits: many.slice(1) }).length, 1);
  // At most ten updates are walked.
  const shas = Array.from({ length: 13 }, (_, i) => (i + 1).toString(16).padStart(40, '1'));
  const longChain = [cm(shas[0], S0), ...shas.slice(1).map((s, i) => cm(s, shas[i], (i + 1).toString(16).padStart(40, '7')))];
  assert.equal(g.updateChain({ headSha: shas[12], commits: longChain }).length, 10);
});

test('S2 carryCandidate: the nearest earlier head adopted before the approval', () => {
  const chain = [{ sha: SM2, first: SM, other: SB2 }, { sha: SM, first: SA, other: SB }];
  const at = '2026-11-06T10:00:00Z';
  assert.deepEqual(g.carryCandidate({ chain, adoptions: new Map([[SM, '2026-11-06T10:30:00Z'], [SA, '2026-11-06T09:00:00Z']]), approvedAt: at }), { index: 1, from: SA, adoptedAt: '2026-11-06T09:00:00Z' });
  assert.deepEqual(g.carryCandidate({ chain, adoptions: new Map([[SM, '2026-11-06T09:30:00Z'], [SA, '2026-11-06T09:00:00Z']]), approvedAt: at }), { index: 0, from: SM, adoptedAt: '2026-11-06T09:30:00Z' });
  // Never this PR's head (no run), adopted after the approval, or an unreadable time: no candidate.
  assert.equal(g.carryCandidate({ chain, adoptions: new Map([[SM, null]]), approvedAt: at }), null);
  assert.equal(g.carryCandidate({ chain, adoptions: new Map([[SA, '2026-11-06T10:00:00Z']]), approvedAt: at }), null);
  assert.equal(g.carryCandidate({ chain, adoptions: new Map([[SM, 'soon'], [SA, '2026-11-06T09:00:00Z']]), approvedAt: at }), null);
  assert.equal(g.carryCandidate({ chain, adoptions: new Map([[SA, '2026-11-06T09:00:00Z']]), approvedAt: 'later' }), null);
});

test('S2 patchDiff: exact per-file diff, or null when it may be incomplete', () => {
  assert.deepEqual(g.patchDiff({ files: [dfile('b.ts'), dfile('a.ts')] }).map((x) => x[0]), ['a.ts', 'b.ts']);
  // A rename with no change at all has no patch and is kept; any other file with no patch is not.
  assert.deepEqual(g.patchDiff({ files: [{ filename: 'n.ts', previous_filename: 'o.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 }] }), [['n.ts', 'o.ts', 'renamed', '']]);
  for (const [why, data] of [
    ['no data', null], ['no file list', {}],
    ['300 files: may be cut off', { files: Array.from({ length: 300 }, (_, i) => dfile(`f${i}.ts`)) }],
    ['no patch (binary, too large)', { files: [dfile('img.png', undefined, { additions: 0, deletions: 0, changes: 0 })] }],
    ['empty patch', { files: [dfile('a.ts', '')] }],
    ['a patch cut short', { files: [dfile('a.ts', '@@ -1,2 +1,2 @@\n-a', { additions: 1, deletions: 1 })] }],
    ['counts that do not add up', { files: [dfile('a.ts', '@@ -1,1 +1,2 @@\n-a\n+b\n+c')] }],
    ['no name', { files: [{ status: 'modified', patch: '+x', additions: 1, deletions: 0 }] }],
  ]) assert.equal(g.patchDiff(data), null, why);
  assert.equal(g.patchDiff({ files: Array.from({ length: 299 }, (_, i) => dfile(`f${i}.ts`)) }).length, 299);
});

test('S2 carriedApproval: an update from the base with the same diff keeps the approval, and the status says so', () => {
  assert.deepEqual(g.carriedApproval(carryIn()), { from: SA, baseRef: 'main' });
  const r = g.decide(carryIn());
  assert.equal(r.state, 'success');
  assert.equal(r.approved, true);
  assert.equal(r.description, CARRIED);
  // portfolio-ops lib/gate-texts.js reads a fixed text exactly or followed by " — ": the fixed text is unchanged.
  // The reason the PR needed the owner comes first (lib/approvals-week.js groups by its start), then the note.
  assert.ok(r.description.startsWith('human-approved and reviewed — '));
  // A long reason is shortened (a path from the left); the note is kept whole, within 140 characters.
  const long = g.decide({ ...carryIn(), files: [f(`docs/decisions/${'x'.repeat(120)}.md`)] }).description;
  assert.ok(long.length <= 140, long);
  assert.match(long, /^human-approved and reviewed — protected path …x+\.md; approved at aaaaaaa, since then only updates from main$/);
  // A base branch name too long to fit beside the fixed text: the note alone, cut to fit.
  const huge = g.decide({ ...carryIn(), carry: { ...carryIn().carry, baseRef: 'b'.repeat(150) } }).description;
  assert.ok(huge.length <= 140 && huge.startsWith('human-approved and reviewed — approved at aaaaaaa, since then only updates from bbb'), huge);
  // Two updates in a row, from a base branch that is not main: the branch is named.
  const chain2 = { ...carryIn(), headSha: SM2, feedback: [codex(SM2)], carry: { ...carryIn().carry, merges: [{ sha: SM2, first: SM, other: SB2, otherOnBase: true }, { sha: SM, first: SA, other: SB, otherOnBase: true }], diffs: [diffOk, diffOk, diffOk], baseRef: 'release/1' } };
  assert.equal(g.decide(chain2).description, 'human-approved and reviewed — agent-safe tier not enabled for this repo; approved at aaaaaaa, since then only updates from release/1');
});

test('S2 carriedApproval: every fail-closed case keeps "approval predates this commit"', () => {
  const ci = carryIn().carry;
  const cases = [
    ['no evidence read', { carry: null }],
    ['the diff changed (a real change, or a merge with hand edits)', { carry: { ...ci, diffs: [hd([dfile('src/app.ts', '@@ -1,1 +1,1 @@\n-a\n+c')]), diffOk] } }],
    ['a file added by the merge (an evil merge)', { carry: { ...ci, diffs: [hd([dfile(), dfile('src/extra.ts')]), diffOk] } }],
    ['a file made executable by the merge', { carry: { ...ci, diffs: [hd([dfile()], rawOf(['src/app.ts', 'old mode 100644\nnew mode 100755\nindex 1111111..2222222'])), diffOk] } }],
    ['a file swapped for a symlink', { carry: { ...ci, diffs: [hd([dfile()], rawOf(['src/app.ts', 'index 1111111..2222222 120000'])), diffOk] } }],
    ['the earlier diff unreadable', { carry: { ...ci, diffs: [diffOk, null] } }],
    ['the head diff unreadable', { carry: { ...ci, diffs: [null, diffOk] } }],
    ['a diff missing for a head', { carry: { ...ci, diffs: [diffOk] } }],
    ['a base branch change after the earlier head was adopted', { baseRefChangedTimes: ['2026-11-06T09:30:00Z'] }],
    ['a base branch change after the approval', { baseRefChangedTimes: ['2026-11-06T10:30:00Z'] }],
    ['the other parent not on the base', { carry: { ...ci, merges: [{ ...ci.merges[0], otherOnBase: false }] } }],
    ['the base check unread', { carry: { ...ci, merges: [{ ...ci.merges[0], otherOnBase: undefined }] } }],
    ['no merges', { carry: { ...ci, merges: [] } }],
    ['merges not starting at the head', { carry: { ...ci, merges: [{ ...ci.merges[0], sha: SM2 }] } }],
    ['a broken chain', { headSha: SM2, feedback: [codex(SM2)], carry: { ...ci, merges: [{ sha: SM2, first: SB2, other: SB, otherOnBase: true }, ci.merges[0]] } }],
    ['a force push after the earlier head was adopted', { forcePushTimes: ['2026-11-06T09:30:00Z'] }],
    ['a force push after the approval', { forcePushTimes: ['2026-11-06T10:30:00Z'] }],
    ['a force push with no readable time', { forcePushTimes: ['?'] }],
    ['approval before the earlier head was adopted', { carry: { ...ci, adoptedAt: '2026-11-06T10:00:00Z' } }],
    ['no adoption time', { carry: { ...ci, adoptedAt: undefined } }],
    ['the evidence is for another approval', { carry: { ...ci, approvedAt: '2026-11-06T09:59:00Z' } }],
    ['label added via an app', { labelEvents: [label('2026-11-06T10:00:00Z', { viaApp: true })] }],
    ['label by someone else', { labelEvents: [label('2026-11-06T10:00:00Z', { actor: 'someone' })] }],
    ['label no longer on the PR', { labels: [] }],
    ['earlier head not a SHA', { carry: { ...ci, from: 'A', merges: [{ ...ci.merges[0], first: 'A' }] } }],
    ['no base branch name', { carry: { ...ci, baseRef: '' } }],
  ];
  for (const [why, over] of cases) {
    const input = { ...carryIn(), ...over };
    assert.equal(g.carriedApproval(input), null, why);
    const r = g.decide(input);
    assert.equal(r.approved, false, why);
    assert.equal(r.state, 'pending', why);
    if (input.labels.includes('human-approved')) assert.ok(r.description.startsWith('risk:normal: approval predates this commit; remove and re-add human-approved'), why);
  }
});

test('S2: a direct approval of the head needs no carry; review:override is never carried; risk:checked names both reasons', () => {
  // Approved at this head: the plain text, whatever the carry evidence says.
  assert.match(g.decide(carryIn({ diffs: [null, diffOk] })).description, /^risk:normal: approval predates this commit/);
  assert.equal(g.decide({ ...carryIn(), headAdoptedAt: '2026-11-06T09:30:00Z' }).description, 'human-approved and reviewed');
  assert.equal(g.decide({ ...carryIn(), headAdoptedAt: '2026-11-06T09:30:00Z' }).carried, null);
  // review:override given at the earlier head does not overrule findings on the new head.
  const ov = { event: 'labeled', label: 'review:override', actor: OWNER, viaApp: false, at: '2026-11-06T10:00:00Z' };
  const blocked = g.decide({ ...carryIn(), feedback: [codex(SM, true)], labels: ['human-approved', 'review:override'], labelEvents: [label('2026-11-06T10:00:00Z'), ov] });
  assert.equal(blocked.state, 'failure');
  // risk:checked: the carry note, then the tier's reason.
  const checked = { ...sensitivePr, ...carryIn(), files: sensitivePr.files };
  assert.equal(g.decide(checked).description, `risk:checked: human-approved and reviewed — ${SENS}; approved at aaaaaaa, since then only updates from main`);
});

test('S2 diffHeaders: file modes and types from the raw diff, blob SHAs ignored, null when it may be incomplete', () => {
  // The same file, the blob SHAs changed by the base: the same headers.
  assert.deepEqual(g.diffHeaders(rawOf(['a.ts', 'index 1111111..2222222 100644']), 1), g.diffHeaders(rawOf(['a.ts', 'index 3333333..4444444 100644']), 1));
  // Executable bit, symlink, new file mode: different headers.
  const plain = g.diffHeaders(rawOf(['a.ts']), 1);
  for (const head of ['index 1111111..2222222 100755', 'index 1111111..2222222 120000', 'old mode 100644\nnew mode 100755\nindex 1111111..2222222', 'new file mode 100644\nindex 0000000..2222222']) {
    assert.notDeepEqual(g.diffHeaders(rawOf(['a.ts', head]), 1), plain, head);
  }
  // A swap to a symlink that git shows as a delete and an add: two sections for one JSON file, so null.
  assert.equal(g.diffHeaders(rawOf(['a.ts', 'deleted file mode 100644\nindex 1111111..0000000'], ['a.ts', 'new file mode 120000\nindex 0000000..2222222']), 1), null);
  assert.equal(g.diffHeaders('', 0), null);
  assert.equal(g.diffHeaders(null, 0), null);
  assert.equal(g.diffHeaders(rawOf(['a.ts'], ['b.ts']), 1), null, 'cut or extra file');
  assert.equal(g.diffHeaders(rawOf(['a.ts']), 2), null, 'a file missing');
  assert.equal(g.diffHeaders('diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n', 1), null, 'binary');
  // headDiff needs both halves.
  assert.equal(g.headDiff({ files: [dfile()] }, null), null);
  assert.equal(g.headDiff({}, rawOf(['src/app.ts'])), null);
});

test('S2: a carried approval does not stand in for a missing Claude review of a Codex PR', () => {
  const codexPr = { ...carryIn(), headRef: 'codex/7' };
  const r = g.decide(codexPr);
  assert.equal(r.approved, true);
  assert.equal(r.state, 'pending');
  assert.equal(r.description, 'Codex PR: waiting for the Claude review of this commit');
  // A direct approval of this commit still does, as before.
  assert.equal(g.decide({ ...codexPr, headAdoptedAt: '2026-11-06T09:30:00Z' }).state, 'success');
  // With the Claude review of the head, the carried approval passes it.
  assert.equal(g.decide({ ...codexPr, feedback: [codex(SM), claudeVerdict(SM)] }).state, 'success');
});

test('S2 carryCandidate: a failed adoption read stops the search', () => {
  const chain = [{ sha: SM2, first: SM, other: SB2 }, { sha: SM, first: SA, other: SB }];
  assert.equal(g.carryCandidate({ chain, adoptions: new Map([[SM, g.UNREADABLE], [SA, '2026-11-06T09:00:00Z']]), approvedAt: '2026-11-06T10:00:00Z' }), null);
});

// ---- #43: the fixed list on the linked issue (decision 0026, answer 6a) --------
const readIssue = (extra = {}) => ({ number: 7, read: true, labels: ['ready'], body: 'Builds the page.', pivotalEver: false, ...extra });

test('#43: a Fixed list line names its ids; a line naming none, or the words mid-sentence, names nothing', () => {
  assert.deepEqual(g.fixedListItems('Fixed list: L6'), ['L6']);
  assert.deepEqual(g.fixedListItems('Intro.\n\n**Fixed list:** L2, L6\n'), ['L2', 'L6']);
  assert.deepEqual(g.fixedListItems('- fixed list: l6 (public text)\n> Fixed list: L06 and L6'), ['L6']);
  assert.deepEqual(g.fixedListItems('Fixed list: L2\nFixed list: L5'), ['L2', 'L5']);
  for (const body of ['', null, undefined, 'Fixed list: none', 'Fixed list:', 'Fixed list: n/a', 'This touches the fixed list: L6', 'Fixed lists: L6', 'L6 Fixed list']) {
    assert.deepEqual(g.fixedListItems(body), [], String(body));
  }
});

test('#43: the other ways a Fixed list line is written count too', () => {
  const forms = {
    heading: '## Fixed list: L6',
    'numbered list': '1. Fixed list: L6',
    'numbered list, parenthesis': '2) Fixed list: L6',
    hyphenated: 'Fixed-list: L6',
    'no-break space': 'Fixed list: L6',
    'double space': 'Fixed  list: L6',
    'full-width colon': 'Fixed list： L6',
    'space in the id': 'Fixed list: L 6',
    'table row': '| Fixed list | L6 |',
    'table row, bold with colon': '| **Fixed list:** | L6 |',
    'quoted heading': '> ### Fixed list: L6',
    'italic': '_Fixed list_: L6',
    'after an unclosed comment opener': '<!-- Fixed list: L6',
    'after an unclosed fence': 'Intro.\n```\nFixed list: L6',
    'after a closed comment': '<!-- planner note -->\nFixed list: L6',
    'after a closed fence': '```\ncode\n```\nFixed list: L6',
  };
  for (const [name, body] of Object.entries(forms)) assert.deepEqual(g.fixedListItems(body), ['L6'], name);
  assert.deepEqual(g.fixedListItems('| Fixed list | L 2, L6 |'), ['L2', 'L6']);
});

test('#43: a Fixed list line inside a closed fenced block or a closed HTML comment does not count', () => {
  for (const body of ['```\nFixed list: L6\n```', '~~~~\nFixed list: L6\n~~~~', '````md\nFixed list: L6\n````', '<!-- Fixed list: L6 -->', 'Text <!--\nFixed list: L6\n--> more']) {
    assert.deepEqual(g.fixedListItems(body), [], body);
  }
  // a shorter or different closing fence does not close it, so the line counts
  assert.deepEqual(g.fixedListItems('````\nFixed list: L6\n```'), ['L6']);
  assert.deepEqual(g.fixedListItems('```\nFixed list: L6\n~~~'), ['L6']);
});

test('#43: the label history counts only from the cut-over, and fails closed', () => {
  assert.equal(g.FIXED_LIST_LABEL_SINCE, '2026-12-20T00:00:00Z');
  const ev = (event, at, name = 'pivotal') => ({ event, label: { name }, created_at: at });
  // labelled before the cut-over (old meaning: a screen), removed since: not marked
  assert.equal(g.labelledSinceCutOver([ev('labeled', '2026-11-06T08:00:00Z'), ev('unlabeled', '2026-12-21T08:00:00Z')]), false);
  assert.equal(g.fixedListMark(readIssue({ pivotalEver: false })).marked, false);
  // the same label still on the issue: marked, whenever it was added
  assert.equal(g.fixedListMark(readIssue({ labels: ['pivotal'], pivotalEver: false })).marked, true);
  // labelled at or after the cut-over, then removed: marked
  for (const at of ['2026-12-20T00:00:00Z', '2026-12-21T08:00:00Z']) assert.equal(g.labelledSinceCutOver([ev('labeled', at), ev('unlabeled', '2026-12-22T08:00:00Z')]), true, at);
  assert.equal(g.labelledSinceCutOver([ev('labeled', '2026-12-21T08:00:00Z', 'Pivotal')]), true);
  // an event with no readable time: marked
  for (const at of [undefined, null, '', 'yesterday']) assert.equal(g.labelledSinceCutOver([ev('labeled', at)]), true, String(at));
  // other labels and other events do not count; a history that is not a list is unreadable
  assert.equal(g.labelledSinceCutOver([ev('labeled', '2026-12-21T08:00:00Z', 'ready'), ev('unlabeled', '2026-12-21T08:00:00Z'), ev('labeled', undefined, 'ready')]), false);
  assert.equal(g.labelledSinceCutOver([]), false);
  for (const x of [null, undefined, {}, 'x']) assert.equal(g.labelledSinceCutOver(x), null, String(x));
  assert.equal(g.fixedListMark(readIssue({ pivotalEver: g.labelledSinceCutOver(null) })).marked, true);
});

test('#43: a Fixed list line in inline code counts', () => {
  for (const body of ['`Fixed list: L6`', 'Fixed list: `L6`', '- `Fixed list:` `L6`', '**`Fixed list: L6`**', '| `Fixed list` | `L6` |']) assert.deepEqual(g.fixedListItems(body), ['L6'], body);
});

test('#43: the body is read in linear time; a body over the cap marks', () => {
  const size = 64 * 1024 - 2;
  const shapes = {
    'blank lines': '\n'.repeat(size),
    'list markers': '-\n'.repeat(size / 2),
    'quote marks': '>\n'.repeat(size / 2),
    'numbered markers': '1.\n'.repeat(Math.floor(size / 3)),
    'long marker lines': `${'- '.repeat(5000)}\n`.repeat(6),
    'digits': `${'1'.repeat(10000)}\n`.repeat(6),
    'unclosed comments': '<!--'.repeat(size / 4),
    'unclosed fences': '```\n````\n'.repeat(Math.floor(size / 9)),
    'growing fences': Array.from({ length: 300 }, (_, i) => '`'.repeat(3 + i)).join('\n'),
    'fixed list words': 'fixed list fixed list\n'.repeat(Math.floor(size / 22)),
  };
  for (const [name, body] of Object.entries(shapes)) {
    assert.ok(body.length <= g.FIXED_LIST_BODY_MAX, name);
    const t = process.hrtime.bigint();
    assert.deepEqual(g.fixedListItems(body), [], name);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(ms < 500, `${name}: ${ms} ms`);
  }
  // still found at the end of such a body
  assert.deepEqual(g.fixedListItems(`${'-\n'.repeat(30000)}Fixed list: L2`), ['L2']);
  // over the cap: not read, and the issue is marked
  const long = `Fixed list: none\n${'x'.repeat(g.FIXED_LIST_BODY_MAX)}`;
  assert.equal(g.fixedListItems(long), null);
  assert.deepEqual(g.fixedListMark(readIssue({ body: long })), { marked: true, why: 'fixed list: body of linked issue #7 too long to read', items: [] });
  assert.equal(g.needsLabelHistory(readIssue({ body: long })), false);
  // the items the workflow read once are used as given
  assert.equal(g.fixedListMark(readIssue({ body: '', items: ['L5'] })).why, 'fixed list L5: linked issue #7');
  assert.equal(g.fixedListMark(readIssue({ body: 'Fixed list: L5', items: null })).marked, true);
  assert.equal(g.fixedListMark(readIssue({ body: 'Fixed list: L5', items: 'x' })).why, 'fixed list L5: linked issue #7');
});

test('#43: the label is compared case-insensitively', () => {
  for (const name of ['pivotal', 'Pivotal', 'PIVOTAL']) assert.equal(g.isFixedListLabel(name), true, name);
  for (const name of [null, undefined, '', 'pivotal-x', ' pivotal', 7]) assert.equal(g.isFixedListLabel(name), false, String(name));
  assert.equal(g.fixedListMark(readIssue({ labels: ['Pivotal'] })).marked, true);
  assert.equal(g.needsLabelHistory(readIssue({ labels: ['PIVOTAL'] })), false);
});

test('#43: fixedListMark: no linked issue marks nothing; an unreadable issue or history marks', () => {
  for (const none of [null, undefined]) assert.deepEqual(g.fixedListMark(none), { marked: false, why: null, items: [] });
  assert.deepEqual(g.fixedListMark(readIssue()), { marked: false, why: null, items: [] });
  assert.deepEqual(g.fixedListMark(readIssue({ body: 'Fixed list: none' })), { marked: false, why: null, items: [] });
  const marked = (linked, why) => { const m = g.fixedListMark(linked); assert.equal(m.marked, true, JSON.stringify(linked)); assert.equal(m.why, why, JSON.stringify(linked)); };
  marked(readIssue({ labels: ['ready', 'pivotal'] }), 'fixed list: linked issue #7');
  marked(readIssue({ pivotalEver: true }), 'fixed list: linked issue #7'); // the label was taken off
  marked(readIssue({ body: 'Fixed list: L6' }), 'fixed list L6: linked issue #7');
  marked(readIssue({ labels: ['pivotal'], body: 'Fixed list: L2, L6' }), 'fixed list L2, L6: linked issue #7');
  // fail closed
  marked({ number: 7, read: false }, 'fixed list: linked issue #7 not readable');
  marked(readIssue({ read: 'true' }), 'fixed list: linked issue #7 not readable');
  marked(readIssue({ pivotalEver: null }), 'fixed list: label history of linked issue #7 not readable');
  marked(readIssue({ pivotalEver: undefined }), 'fixed list: label history of linked issue #7 not readable');
  marked(readIssue({ pivotalEver: 'false' }), 'fixed list: label history of linked issue #7 not readable');
  marked(readIssue({ labels: null }), 'fixed list: labels of linked issue #7 not readable');
  marked({ read: true, labels: [], body: '', pivotalEver: false }, 'fixed list: linked issue #? not readable');
  marked('7', 'fixed list: linked issue #? not readable');
  marked([], 'fixed list: linked issue #? not readable');
});

test('#43: the history is needed only when the issue read shows no mark', () => {
  assert.equal(g.needsLabelHistory(readIssue({ pivotalEver: null })), true);
  assert.equal(g.needsLabelHistory(readIssue({ labels: ['pivotal'] })), false);
  assert.equal(g.needsLabelHistory(readIssue({ body: 'Fixed list: L6' })), false);
  for (const x of [null, undefined, { number: 7, read: false }, readIssue({ labels: null })]) assert.equal(g.needsLabelHistory(x), false, JSON.stringify(x));
  assert.equal(g.FIXED_LIST_LABEL, 'pivotal');
});

test('#43: a marked linked issue makes every tier risk:normal, with or without agent_safe', () => {
  const MARK = readIssue({ labels: ['ready'], body: 'Fixed list: L6' });
  const WHY = 'fixed list L6: linked issue #7';
  const normal = (input, label) => assert.deepEqual(g.classify({ ...input, fixedListIssue: MARK }), { risk: 'normal', reasons: [WHY], agentWhy: WHY }, label);
  // each would pass without the mark
  const cases = {
    'docs (risk:low)': { ...base, files: [f('README.md'), f('docs/about.md')] },
    'added test (risk:low)': { ...base, files: [addedTest('src/a.test.ts')] },
    'agent-safe (risk:agent)': agentPr,
    'sensitive (risk:checked)': sensitivePr,
    'approved copy (risk:low)': copyInput([f(COPY)], { [COPY]: { head: CALLER_TEXT } }),
    'dead code (risk:low)': { ...base, labels: ['type:dead-code'], files: [f('src/a.ts', '-old', { additions: 0 })] },
    'Dependabot patch bump (risk:low)': { ...base, author: 'dependabot[bot]', title: 'Bump a from 1.2.3 to 1.2.4', commitAuthors: ['dependabot[bot]'], files: [f('package.json')] },
  };
  for (const [label, input] of Object.entries(cases)) {
    assert.notEqual(g.classify({ ...input, fixedListIssue: readIssue() }).risk, 'normal', label);
    assert.notEqual(g.classify(input).risk, 'normal', label);
    normal(input, label);
    normal({ ...input, policy: null }, `${label}, no .ops.yml`);
    normal({ ...input, policy: g.parseOpsPolicy('app: x\n') }, `${label}, agent_safe off`);
  }
  // an unreadable issue holds them all the same
  for (const [label, input] of Object.entries(cases)) {
    assert.equal(g.classify({ ...input, fixedListIssue: { number: 7, read: false } }).risk, 'normal', label);
    assert.equal(g.classify({ ...input, fixedListIssue: readIssue({ pivotalEver: null }) }).risk, 'normal', label);
    assert.equal(g.classify({ ...input, fixedListIssue: readIssue({ pivotalEver: true }) }).risk, 'normal', label);
  }
});

test('#43: a marked PR waits for human-approved, which passes it; a check does not', () => {
  const input = { ...sensitivePr, fixedListIssue: readIssue({ labels: ['ready', 'pivotal'] }) };
  const d = g.decide({ ...input, feedback: [codex('H'), checkV('H', 'pass')] });
  assert.deepEqual([d.state, d.risk, d.check, d.description], ['pending', 'normal', null, `${WAIT} — fixed list: linked issue #7`]);
  const docs = g.decide({ ...base, files: [f('README.md')], fixedListIssue: readIssue({ body: 'Fixed list: L6' }) });
  assert.deepEqual([docs.state, docs.description], ['pending', `${WAIT} — fixed list L6: linked issue #7`]);
  const approved = g.decide({ ...input, labels: ['human-approved'], labelEvents: [label('2026-11-06T11:00:00Z')] });
  assert.deepEqual([approved.state, approved.description], ['success', 'human-approved and reviewed']);
  // an approval of an earlier commit does not
  const stale = g.decide({ ...input, labels: ['human-approved'], labelEvents: [label('2026-11-06T09:00:00Z')] });
  assert.deepEqual([stale.state, stale.description], ['pending', 'risk:normal: approval predates this commit; remove and re-add human-approved — fixed list: linked issue #7']);
});

// ---- a Claude review stands in while Codex is out (#52; portfolio-ops decision 0033) -------------
// The comments and times of portfolio-ops#683 at a0e9dbf (19 Dec 2026): first pr-gate run 18:42:42, Codex's state `failed`
// at 18:42:46, its limit comment at 18:42:50 (never edited).
const LIMIT_TEXT = 'You have reached your Codex usage limits for code reviews. You can see your limits in the [Codex usage dashboard](https://chatgpt.com/codex/cloud/settings/usage).\nTo continue using code reviews, you can upgrade your account or add credits to your account and enable them for code reviews in your [settings](https://chatgpt.com/settings/code-review).';
const ARRIVED = '2026-12-19T18:42:42Z';
const SAID = '2026-12-19T18:42:50Z';
const REVIEWED = '2026-12-19T18:58:00Z';
const failedState = (sha = 'H') => ({ kind: 'comment', author: CODEX_BOT, createdAt: '2026-12-19T18:38:59Z', updatedAt: '2026-12-19T18:42:46Z',
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","has_any_findings":true,"has_unresolved_findings":true,"status":"failed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->` });
const limitSaid = (at = SAID, extra = {}) => ({ kind: 'comment', author: CODEX_BOT, body: LIMIT_TEXT, createdAt: at, updatedAt: at, ...extra });
const standV = (result = 'clear', { sha = 'H', at = REVIEWED, author = OWNER, ...o } = {}) => ({ ...marker('standin-review', sha, result, { author, at, ...o }), updatedAt: at });
const outPr = (over = {}, ...feedback) => ({ ...agentPr, repo: 'clear80', headAdoptedAt: ARRIVED, feedback: [failedState(), limitSaid(), ...feedback], ...over });
const STOOD = 'Claude review stood in for Codex';
const WAITS = 'Waiting for a completed review of this commit';
const OUT = `${WAITS} — Codex says its usage limit is reached`;

test('#52: a clear stand-in passes the review step while Codex says it is out, and the status says so in every tier', () => {
  const stood = standV();
  expectState(outPr({}, stood), 'success', `risk:agent (agent-safe) and reviewed — ${STOOD}`);
  expectState(outPr({ files: [f('README.md')] }, stood), 'success', `risk:low and reviewed — ${STOOD}`);
  assert.equal(g.decide(outPr({}, stood)).stoodIn, true);
  // risk:checked still waits for its check, and passes on it
  const checked = { files: sensitivePr.files };
  expectState(outPr(checked, stood), 'pending', `risk:checked: waiting for the check of this commit — ${SENS}; ${STOOD}`);
  expectState(outPr(checked, stood, checkV('H', 'fail')), 'pending', `risk:checked: check found gaps — ${SENS}; ${STOOD}`);
  expectState(outPr(checked, stood, checkV('H', 'pass')), 'success', `risk:checked: check passed and reviewed — ${SENS}; ${STOOD}`);
  // risk:normal still waits for the owner, and passes on his approval of this commit
  const normal = { files: [f('.github/workflows/ci.yml')] };
  expectState(outPr(normal, stood), 'pending', `${WAIT} — protected path .github/workflows/ci.yml; ${STOOD}`);
  expectState(outPr({ ...normal, labels: ['human-approved'], labelEvents: [label('2026-12-19T18:00:00Z')] }, stood), 'pending', `${STALE} — protected path \u2026lows/ci.yml; ${STOOD}`);
  expectState(outPr({ ...normal, labels: ['human-approved'], labelEvents: [label('2026-12-19T19:00:00Z')] }, stood), 'success', `human-approved and reviewed — ${STOOD}`);
});

test('#52: no stand-in, or one that is not exactly right, leaves the PR waiting', () => {
  expectState(outPr(), 'pending', OUT);
  const line = '<!-- standin-review-verdict:v1 {"commit_sha":"H","result":"clear"} -->';
  for (const [why, x] of [
    ['another commit', standV('clear', { sha: 'OLD' })],
    ['a stranger', standV('clear', { author: 'someone' })],
    ['written before Codex said it is out', standV('clear', { at: '2026-12-19T18:42:49Z' })],
    ['at the same second', standV('clear', { at: SAID })],
    ['no readable time', { ...standV(), createdAt: null, updatedAt: null }],
    ['not on the first line', standV('clear', { body: `Review done.\n${line}` })],
    ['quoted', standV('clear', { body: `> ${line}` })],
    ['twice', standV('clear', { body: `${line}\n${line}` })],
    ['its name again below', standV('clear', { body: `${line}\nstandin-review-verdict:v1` })],
    ['text after it on the line', standV('clear', { body: `${line} ok` })],
    ['another result', standV('pass')],
    ['a review, not a conversation comment', { ...standV(), kind: undefined, commitId: 'H' }],
    ['the ordinary marker from the owner account', { ...claudeVerdict('H', 'clear', OWNER), kind: 'comment', createdAt: REVIEWED, updatedAt: REVIEWED }],
    ['a check pass', checkV('H', 'pass')],
  ]) expectState(outPr({}, x), 'pending', OUT, why);
  // prose after the first line is fine, and so is an edit after Codex said so
  assert.equal(g.decide(outPr({}, standV('clear', { body: `${line}\n🤖 Agent: read the whole diff.` }))).state, 'success');
});

test('#52: any blocking stand-in for the commit blocks, whenever it or a clear one was written', () => {
  const later = '2026-12-19T23:10:00Z'; const blocked = `${UNRESOLVED} — ${STOOD}`;
  expectState(outPr({}, standV('blocking')), 'failure', `${UNRESOLVED} — ${STOOD}`);
  expectState(outPr({}, standV(), standV('blocking', { at: later })), 'failure', `${UNRESOLVED} — ${STOOD}`);
  // A second session started after four hours, and the slow first one had found something: its finding is not cancelled.
  expectState(outPr({}, standV('blocking'), standV('clear', { at: later })), 'failure', blocked);
  expectState(outPr({}, standV('blocking'), standV()), 'failure', blocked);
  expectState(outPr({}, standV('blocking', { at: '2026-12-19T18:42:43Z' }), standV()), 'failure', blocked); // before Codex said it is out
  expectState(outPr({}, { ...standV('blocking'), createdAt: null, updatedAt: null }, standV()), 'failure', blocked); // no readable time
  expectState(outPr({ files: sensitivePr.files }, standV('blocking'), standV('clear', { at: later }), checkV('H', 'pass')), 'failure', blocked);
  // a new commit needs a new review; the owner's review:override passes this one; Codex's own review of it decides
  expectState(outPr({}, standV('blocking', { sha: 'OLD' }), standV()), 'success', `risk:agent (agent-safe) and reviewed — ${STOOD}`);
  const over = { labels: ['review:override'], labelEvents: [label('2026-12-19T23:30:00Z', { label: 'review:override' })] };
  expectState(outPr(over, standV('blocking'), standV('clear', { at: later })), 'success', `risk:agent; review findings overridden by owner — ${STOOD}`);
  expectState(outPr({ feedback: [codex('H'), limitSaid(), standV('blocking')] }), 'success', 'risk:agent (agent-safe) and reviewed');
  // between a clear one and one with another result the newest decides, and a tie counts as none
  expectState(outPr({}, standV('pass'), standV('clear', { at: later })), 'success', `risk:agent (agent-safe) and reviewed — ${STOOD}`);
  expectState(outPr({}, standV(), standV('pass', { at: later })), 'pending', OUT);
  expectState(outPr({}, standV(), standV('pass')), 'pending', OUT);
});

test('#52: no stand-in counts in portfolio-gate, nor where the gate does not know its repository', () => {
  for (const repo of ['portfolio-gate', 'Portfolio-Gate', undefined, null, '']) {
    for (const result of ['clear', 'blocking']) {
      for (const files of [[f('README.md')], agentPr.files]) expectState(outPr({ repo, files }, standV(result)), 'pending', OUT);
    }
  }
  assert.deepEqual([...g.NO_STANDIN_REPOS], ['portfolio-gate']);
  for (const repo of ['clear80', 'portfolio-ops', 'portfolio']) assert.equal(g.decide(outPr({ repo }, standV())).state, 'success', repo);
  // Codex's own review counts there as before, and so does the owner's review:override
  expectState(outPr({ repo: 'portfolio-gate', feedback: [codex('H')] }), 'success', 'risk:agent (agent-safe) and reviewed');
});

test('#52: both of Codex\'s own signs are needed: the failed state for this commit, and the limit comment after it arrived', () => {
  const stood = standV();
  const none = (over, feedback, description = WAITS) => expectState(outPr({ ...over, feedback: [...feedback, stood] }), 'pending', description);
  none({}, [failedState()]); // no limit comment
  none({}, [limitSaid()]); // no state for any commit
  none({}, [failedState('OLD'), limitSaid()]); // the failed state is for an earlier commit (portfolio-ops#684 after its second push)
  none({}, [failedState(), limitSaid('2026-12-19T18:42:41Z')]); // said before this head arrived
  none({}, [failedState(), limitSaid(ARRIVED)]);
  none({ forcePushTimes: ['2026-12-19T18:45:00Z'] }, [failedState(), limitSaid()]); // a force push back to this commit
  none({ headAdoptedAt: undefined }, [failedState(), limitSaid()]);
  none({ headAdoptedAt: 'x' }, [failedState(), limitSaid()]);
  none({}, [failedState(), limitSaid(SAID, { author: OWNER })]); // an agent's copy of the text
  none({}, [failedState(), limitSaid(SAID, { updatedAt: '2026-12-19T18:50:00Z' })]); // a Codex comment edited into it
  none({}, [failedState(), limitSaid(SAID, { body: `> ${LIMIT_TEXT}` })]);
  // a comment after the force push counts again
  assert.equal(g.decide(outPr({ forcePushTimes: ['2026-12-19T18:45:00Z'] }, limitSaid('2026-12-19T18:46:00Z'), stood)).state, 'success');
});

test('#52: Codex\'s own verdict for the head always wins, whenever it comes', () => {
  const stood = standV();
  const withState = (state, ...more) => outPr({ feedback: [state, limitSaid(), stood, ...more] });
  expectState(withState(codex('H')), 'success', 'risk:agent (agent-safe) and reviewed'); // no note: Codex reviewed it
  expectState(withState(codex('H', true)), 'failure', UNRESOLVED);
  expectState(withState(codex('H', null, 'running')), 'pending', WAITS); // Codex is back and reading it
  expectState(withState(failedState(), codex('H')), 'failure', UNRESOLVED); // two states that disagree are not a failed review: judged as before
  // Codex reviewed this commit with findings and was then asked again while out: the failed state hides nothing
  const review = { author: CODEX_BOT, body: 'Codex Review', commitId: 'H', createdAt: SAID };
  expectState(outPr({}, stood, review), 'failure', UNRESOLVED);
  expectState(outPr({}, stood, cFinding(1, 'H')), 'failure', UNRESOLVED);
});

test('#52: it never overrides review:blocking, another reviewer or a stands ruling', () => {
  const stood = standV();
  expectState(outPr({ labels: ['review:blocking'] }, stood), 'failure', UNRESOLVED);
  expectState(outPr({}, stood, claudeVerdict('H', 'blocking')), 'failure', UNRESOLVED);
  expectState(outPr({}, stood, claudeVerdict('H', 'later')), 'pending', OUT);
  expectState(outPr({}, stood, { author: 'claude[bot]', body: '![P1 Badge](https://img.shields.io/badge/P1-orange) broken', commitId: 'H' }), 'failure', UNRESOLVED);
  expectState(outPr({}, stood, rulingV('H', 'stands')), 'failure', 'Ruling for this commit: a reviewer finding stands');
  // and claude[bot]'s own clear does not pass a head Codex failed on, as before
  expectState(outPr({}, claudeVerdict('H')), 'pending', OUT);
});

test('#52: only claude/ branches; a codex/ PR keeps needing Codex', () => {
  const stood = standV();
  for (const headRef of ['codex/7', 'dependabot/npm/x', 'feature/x', 'place-images/7', 'x/claude/7', undefined]) {
    const r = g.decide(outPr({ headRef }, stood, claudeVerdict('H', 'clear', OWNER)));
    assert.deepEqual([r.state, r.description, r.stoodIn], ['pending', OUT, false], String(headRef));
  }
});

test('#52: findings Codex raised on earlier commits are not the stand-in\'s to clear', () => {
  const stood = standV(); const old = cFinding(1); const reply = cReply(1);
  expectState(outPr({}, stood, old), 'failure', `${UNRESOLVED} — ${STOOD}`); // nobody answered it
  // answered, in a tier that merges by itself: nothing is left to fix, and only Codex can say that the answers hold
  for (const files of [agentPr.files, [f('README.md')]]) {
    expectState(outPr({ files }, stood, old, reply), 'pending', OUT);
    expectState(outPr({ files }, stood, old), 'failure', `${UNRESOLVED} — ${STOOD}`);
    expectState(outPr({ files }, standV('blocking'), old, reply), 'failure', `${UNRESOLVED} — ${STOOD}`);
    expectState(outPr({ files }, stood, old, reply, rulingV('H', 'none-stand', { at: REVIEWED })), 'pending', OUT);
    expectState(outPr({ files }, stood, old, reply, rulingV('H', 'stands')), 'failure', 'Ruling for this commit: a reviewer finding stands');
    const tier = files === agentPr.files ? 'agent' : 'low';
    expectState(outPr({ files, labels: ['review:override'], labelEvents: [label('2026-12-19T19:00:00Z', { label: 'review:override' })] }, stood, old, reply), 'success', `risk:${tier}; review findings overridden by owner — ${STOOD}`);
    // Codex itself reviewed this commit: its own flag on answered findings fails these tiers, as before
    expectState(outPr({ files, feedback: [codex('H', true), limitSaid(), old, reply] }), 'failure', UNRESOLVED);
  }
  const checked = { files: sensitivePr.files };
  expectState(outPr(checked, stood, old, checkV('H', 'pass')), 'failure', `${UNRESOLVED} — ${STOOD}`); // not answered: no ruling can take it up
  expectState(outPr(checked, stood, old, reply, checkV('H', 'pass')), 'pending', `risk:checked: waiting for human-approved — reviewer findings answered, not resolved — sensitive path \u2026n.ts; ${STOOD}`);
  // a ruling settles them, as it does today, and then the check decides
  expectState(outPr(checked, stood, old, reply, rulingV('H', 'none-stand', { at: REVIEWED }), checkV('H', 'pass')), 'success', `risk:checked: check passed; no reviewer finding stands — ${SENS}; ${STOOD}`);
  // a finding in the body of an earlier Codex review has no thread to answer: the PR waits for Codex
  expectState(outPr({}, stood, { author: CODEX_BOT, body: '![P1 Badge](https://img.shields.io/badge/P1-orange) x', commitId: 'C1', createdAt: '2026-12-18T09:00:00Z' }), 'pending', OUT);
});

// clear80#81 at 6960220: the one Codex review of 211 on record whose finding is in its own text, with no line comment.
const textFinding = (extra = {}) => ({ kind: 'review', author: CODEX_BOT, commitId: 'C1', createdAt: '2026-12-18T09:00:00Z',
  body: '<!-- codex-code-review-finding:v1 -->\n\n### 💡 Codex Review\n\nhttps://github.com/haynesj1/clear80/blob/C1/scripts/ci/__pycache__/x.pyc#L1\n**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Remove the committed Python bytecode**', ...extra });
test('#52: with a finding that is only in a Codex review\'s text the PR waits for Codex whatever the threads say; only Codex or review:override ends it', () => {
  const stood = standV(); const answered = [cFinding(1), cReply(1)];
  const checked = { files: sensitivePr.files };
  const normal = { files: [f('.github/workflows/ci.yml')] };
  const approved = { labels: ['human-approved'], labelEvents: [label('2026-12-19T19:00:00Z')] };
  const ruled = [rulingV('H', 'none-stand', { at: REVIEWED }), checkV('H', 'pass')];
  // without it these pass, or wait for the owner alone
  expectState(outPr(checked, stood, ...answered, ...ruled), 'success', `risk:checked: check passed; no reviewer finding stands — ${SENS}; ${STOOD}`);
  assert.equal(g.decide(outPr({ ...normal, ...approved }, stood, ...answered)).state, 'success');
  for (const text of [textFinding(), textFinding({ commitId: undefined }), textFinding({ kind: 'comment', commitId: undefined }), textFinding({ body: '![P3 Badge](https://img.shields.io/badge/P3-lightgrey) x' })]) {
    for (const threads of [[], answered]) {
      expectState(outPr({}, stood, text, ...threads), 'pending', OUT);
      expectState(outPr(checked, stood, text, ...threads, ...ruled), 'pending', OUT);
      expectState(outPr({ ...normal, ...approved }, stood, text, ...threads), 'pending', OUT);
      expectState(outPr({}, standV('blocking'), text, ...threads), 'failure', `${UNRESOLVED} — ${STOOD}`);
    }
  }
  const over = { labels: ['review:override'], labelEvents: [label('2026-12-19T19:00:00Z', { label: 'review:override' })] };
  expectState(outPr(over, stood, textFinding(), ...answered), 'success', 'risk:agent; review findings overridden by owner'); // passed by the owner alone
  expectState(outPr({ feedback: [codex('H'), limitSaid(), stood, textFinding(), ...answered] }), 'success', 'risk:agent (agent-safe) and reviewed'); // Codex is back and read it
});

test('#52: a failed Codex review is no finding: pending on any branch, with or without the limit comment; review:override still passes it', () => {
  for (const headRef of ['claude/7', 'dependabot/npm/x', 'codex/7']) {
    expectState(outPr({ headRef, feedback: [failedState()] }), 'pending', WAITS);
    expectState(outPr({ headRef }), 'pending', OUT);
  }
  const over = { labels: ['review:override'], labelEvents: [label('2026-12-19T19:00:00Z', { label: 'review:override' })] };
  expectState(outPr(over), 'success', 'risk:agent; review findings overridden by owner');
  expectState(outPr({ ...over, labelEvents: [label('2026-12-19T18:00:00Z', { label: 'review:override' })] }), 'pending', OUT);
  // it is only for a failed review: an ordinary missing one is still not passed by it
  expectState({ ...agentPr, ...over, feedback: [] }, 'pending', WAITS);
});

test('#52: the note stays whole within 140 characters, before a carried approval', () => {
  const long = 'src/some/very/long/folder/name/that/goes/on/and/on/reveal/Component.tsx';
  const d = g.decide(outPr({ files: [f(long, '+x', { additions: 10 })], policy: g.parseOpsPolicy(`${OPS}pivotal_paths:\n  - src/some/\n`) }, standV())).description;
  assert.ok(d.length <= 140 && d.endsWith(`Component.tsx; ${STOOD}`), d);
});

const KINDS = [
  'Reviewer has unresolved findings on this commit (or review:blocking)',
  'human-approved and reviewed',
  'human-approved; review findings overridden by owner',
  'human-approved; reviewer findings answered, not resolved',
  'risk:agent (agent-safe) and reviewed',
  'risk:agent; review findings overridden by owner',
  'risk:checked: check found gaps',
  'risk:checked: check passed and reviewed',
  'risk:checked: check passed; no reviewer finding stands',
  'risk:checked: check passed; review findings overridden by owner',
  'risk:checked: check unclear; waiting for human-approved',
  'risk:checked: human-approved and reviewed',
  'risk:checked: human-approved; review findings overridden by owner',
  'risk:checked: waiting for human-approved',
  'risk:checked: waiting for the check of this commit',
  'risk:low and reviewed',
  'risk:low; review findings overridden by owner',
  'risk:normal: approval predates this commit; remove and re-add human-approved',
  'risk:normal: waiting for human-approved',
];
test('#52: no reason, however long, pushes the note out of a status', () => {
  const deep = `src/${'very-long-folder/'.repeat(12)}Component.tsx`;
  const old = [cFinding(1), cReply(1)];
  const ruled = rulingV('H', 'none-stand', { at: REVIEWED });
  const approved = { labels: ['human-approved'], labelEvents: [label('2026-12-19T19:00:00Z')] };
  const over = { labels: ['review:override'], labelEvents: [label('2026-12-19T19:00:00Z', { label: 'review:override' })] };
  const stale = { labels: ['human-approved'], labelEvents: [label('2026-12-19T18:00:00Z')] };
  const pivotal = { files: [f(deep, '+x', { additions: 10 })], policy: g.parseOpsPolicy(`${OPS}pivotal_paths:\n  - src/\n`) };
  const sensitive = { files: [f(deep, '+x', { additions: 10 })], policy: { ...sensitivePr.policy, sensitivePaths: ['src/'] } };
  const seen = new Set();
  for (const tier of [{}, { files: [f('README.md')] }, pivotal, { files: sensitivePr.files }, sensitive]) {
    for (const labels of [{}, approved, over, stale, { labels: ['human-approved', 'review:override'], labelEvents: [...approved.labelEvents, ...over.labelEvents] }]) {
      for (const more of [[], old, [...old, ruled]]) {
        for (const check of [[], [checkV('H', 'pass')], [checkV('H', 'fail')], [checkV('H', 'unclear')]]) {
          for (const result of ['clear', 'blocking']) {
            const d = g.decide(outPr({ ...tier, ...labels }, standV(result), ...more, ...check));
            if (d.description === OUT) { assert.ok(d.state === 'pending' && d.review === 'answered' && ['low', 'agent'].includes(d.risk)); continue; } // waits for Codex
            assert.ok(d.stoodIn && d.description.length <= 140 && d.description.includes(STOOD), `${d.description.length} ${d.description}`);
            seen.add(d.description);
          }
        }
      }
    }
  }
  // Every kind of status past the review step was among them, and some reasons were shortened.
  assert.deepEqual([...new Set([...seen].map((d) => d.split(' \u2014 ')[0]))].sort(), KINDS);
  assert.ok([...seen].some((d) => d.includes('\u2026')));
  // A carried approval's note follows it, and is what gives way, also when the base branch has a long name.
  for (const baseRef of ['main', `release/${'x'.repeat(90)}`]) {
    const c = carryIn({ baseRef });
    const d = g.decide({ ...c, repo: 'clear80', headRef: 'claude/7', feedback: [failedState(c.headSha), limitSaid(), standV('clear', { sha: c.headSha })] }).description;
    assert.ok(d.length <= 140 && /^human-approved and reviewed \u2014 /.test(d) && d.includes(STOOD), d);
  }
});

test('#52: the off switch: no stand-in counts', () => {
  assert.equal(g.STANDIN_REVIEWS, true);
  assert.deepEqual(g.headReview(outPr({}, standV())), { state: 'clear', out: true, stoodIn: true });
  assert.deepEqual(g.headReview(outPr({}, standV()), { standins: false }), { state: 'missing', out: true, stoodIn: false });
  assert.deepEqual(g.headReview(outPr({}, standV('blocking')), { standins: false }), { state: 'missing', out: true, stoodIn: false });
});

// ---- changes the owner saved in his dashboard (#54) -------------------------
// Every key is of this run alone. The one fixed example at the end was made by portfolio-ops's own code, with a key thrown away.
const crypto54 = require('node:crypto');
const [SITE54, OLD54] = [0, 1].map(() => crypto54.generateKeyPairSync('ed25519'));
const hex54 = (pair) => Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
const KEYS54 = [hex54(SITE54)];
const sum54 = (kind, text) => crypto54.createHash(kind).update(text).digest('hex');
const two54 = (word) => ({ json: `{ "purpose": "${word} – café" }\n`, md: `# ${word} – café\n` });
const print54 = (t) => `${sum54('sha256', t.json)} ${sum54('sha256', t.md)}`;
const blob54 = (text, more) => ({ mode: 0o100644, oid: sum54('sha1', `blob ${Buffer.byteLength(text)}\0${text}`), object: { text }, ...more });
const tree54 = (t) => ({ json: blob54(t.json), md: blob54(t.md) });
const line54 = (from, to, at, { key = SITE54, repo = 'haynesj1/app' } = {}) => {
  const prints = `${print54(from)} ${print54(to)}`;
  const text = ['portfolio-ops vision edit v1', repo, at, ...prints.split(' ')].join('\n');
  return `Dashboard signature: v1 ${at} ${prints} ${crypto54.sign(null, Buffer.from(text), key.privateKey).toString('hex')}`;
};
const NOW54 = Date.parse('2026-12-23T12:00:00Z'); const DAY54 = 864e5;
const at54 = (ms) => new Date(ms).toISOString();
const BRANCH54 = 'vision-edit/0f3c9a7e-1b2d-4c5e-8f90-000000000001'; // as the Mac names it, after the edit's id
// words: the vision before, and after each change in turn. more: what differs in `signed`; rest: in the PR.
const pr54 = (words = ['A', 'B'], more = {}, rest = {}) => {
  const v = words.map(two54);
  return { ...base, repo: 'app', headRef: BRANCH54, files: [f('docs/vision.json'), f('docs/vision.md')], signed: {
    lines: v.slice(1).map((to, k) => line54(v[k], to, at54(NOW54 - (60 - k) * 60e3))), baseRef: 'main', defaultBranch: 'main', headRepo: `${OWNER}/app`, now: NOW54,
    at: { tip: tree54(v[0]), fork: tree54(v[0]), head: tree54(v.at(-1)) }, ...more }, ...rest };
};
const PASS54 = "risk:normal: signed by Jordan's dashboard, and reviewed";
const WAITS54 = 'risk:normal: waiting for human-approved — protected path docs/vision.json';
const say54 = (input, keys = KEYS54) => { const d = g.decide(input, { keys }); return [d.risk, d.state, d.description]; };
// Whatever fails: the whole answer is the one of today, but for the reason beside it.
const asToday54 = (input, why, name, keys = KEYS54) => {
  const { signed, ...d } = g.decide(input, { keys }); const { signed: none, ...today } = g.decide({ ...input, signed: undefined }, { keys });
  assert.equal(none, null); assert.deepEqual(d, today, name); assert.equal(signed.ok, false, name); assert.match(signed.why, why, name);
  return d;
};

test('#54: one change, or several one on top of the other, pass without human-approved when the PR is exactly them', () => {
  for (const [name, input] of Object.entries({
    'one change': pr54(), 'three changes': pr54(['A', 'B', 'C', 'D']), 'a change and its undo, then another': pr54(['A', 'B', 'A', 'C']),
    'only docs/vision.json is different': pr54(['A', 'B'], {}, { files: [f('docs/vision.json')] }), 'a default branch with another name': pr54(['A', 'B'], { baseRef: 'master', defaultBranch: 'master' }),
  })) assert.deepEqual(say54(input), ['normal', 'success', PASS54], name);
  assert.deepEqual(say54(pr54(), [hex54(OLD54), ...KEYS54]), ['normal', 'success', PASS54], 'two keys, while one takes the place of the other');
  const d = g.decide(pr54(['A', 'B', 'C']), { keys: KEYS54 }); assert.deepEqual([d.signed, d.approved], [{ ok: true, count: 2 }, false]);
  // The lines come from the commit messages, in the order of the commits; a mention inside a line is none.
  const [one, two] = pr54(['A', 'B', 'C']).signed.lines;
  assert.deepEqual(g.signedLines([`Change the purpose\n\nDashboard edit: {"id":"x"}\n${one}`, 'Merge branch main', undefined, `x\n${two}\n`, `see ${one}`]), [one, two]);
  // One that is not in the form is handed on too, so that it counts against the PR: it is never passed over.
  assert.deepEqual(g.signedLines([`Dashboard signature: x\n${one}`]), ['Dashboard signature: x', one]);
});

test('#54: each point that must hold, broken: judged as today, and the reason is said', () => {
  const v = ['A', 'B', 'C', 'X'].map(two54); const [A, B, C, X] = v; const t = (min) => at54(NOW54 - min * 60e3);
  const lines = (...l) => ({ lines: l }); const good = line54(A, B, t(60)); const next = line54(B, C, t(59));
  const files = (...list) => pr54(['A', 'B'], {}, { files: list }); const J = f('docs/vision.json'); const M = f('docs/vision.md');
  const link = (where, k, more) => { const p = pr54(); p.signed.at[where][k] = { ...p.signed.at[where][k], ...more }; return p; };
  const feedback = (...list) => pr54(['A', 'B'], {}, { feedback: list });
  const ruling = (result) => ({ kind: 'comment', author: OWNER, createdAt: '2026-12-23T11:00:00Z', body: `<!-- ruling-verdict:v1 {"commit_sha":"H","result":"${result}"} -->` });
  const cases = [
    // 1. the default branch, and the two files changed and nothing else
    ['another base branch', pr54(['A', 'B'], { baseRef: 'develop' }), /into the default branch/], ['a base branch nobody knows', pr54(['A', 'B'], { baseRef: undefined, defaultBranch: undefined }), /into the default branch/],
    ['a third file', files(J, M, f('README.md')), /does more/], ['another file alone', files(f('src/app.ts')), /does more/], ['only the page', files(M), /does more/], ['no file', files(), /does more/],
    ['the page removed', files(J, f('docs/vision.md', '', { status: 'removed' })), /does more/], ['the file added', files(f('docs/vision.json', '+x', { status: 'added' }), M), /does more/], ['a file moved there', files(f('docs/vision.json', '', { status: 'renamed', previous_filename: 'docs/draft.json' }), M), /does more/], ['only its mode changed', files(f('docs/vision.json', '', { status: 'changed' }), M), /does more/],
    // 2. 1 to 300 lines, each in the exact form
    ['too many', pr54(['A', 'B'], { lines: Array(301).fill(good) }), /more than 300/],
    ...[['a line end of Windows', `${good}\r`], ['another version', good.replace(' v1 ', ' v2 ')], ['capitals', good.replace(/[0-9a-f]{128}$/, (h) => h.toUpperCase())], ['two spaces', good.replace(' v1 ', ' v1  ')], ['cut short', good.slice(0, -2)], ['more after it', `${good} x`], ['a time without its thousandths', line54(A, B, '2026-12-23T11:00:00Z')], ['a day there is not', line54(A, B, '2026-13-45T11:00:00.000Z')], ['nothing', 'Dashboard signature:']]
      .flatMap(([name, bad]) => [[name, pr54(['A', 'B'], lines(bad)), /signature 1 is not in the dashboard's form/], [`${name}, second`, pr54(['A', 'B'], lines(good, bad)), /signature 2 is not in the dashboard's form/]]),
    // 3. a key of the gate, and this repo
    ['another key', pr54(['A', 'B'], lines(line54(A, B, t(60), { key: OLD54 }))), /does not hold/], ['another repo', pr54(['A', 'B'], lines(line54(A, B, t(60), { repo: 'haynesj1/other' }))), /does not hold/], ['another owner', pr54(['A', 'B'], lines(line54(A, B, t(60), { repo: 'someone/app' }))), /does not hold/], ['the run is of another repo', pr54(['A', 'B'], { headRepo: `${OWNER}/other` }, { repo: 'other' }), /does not hold/],
    ['another time in the line', pr54(['A', 'B'], lines(good.replace(t(60), t(50)))), /does not hold/], ['the files after it exchanged', pr54(['A', 'X'], lines(good.replace(print54(B), print54(X)))), /does not hold/], ['the second of two', pr54(['A', 'B', 'C'], lines(good, line54(B, C, t(59), { key: OLD54 }))), /signature 2 does not hold/],
    // 4. one follows on from the other, from the default branch to the head
    ['it starts from another vision', pr54(['A', 'C'], lines(next)), /signature 1 does not start from the vision/], ['one in the middle is missing', pr54(['A', 'X'], lines(good, line54(C, X, t(58)))), /signature 2 does not start/], ['the same one twice', pr54(['A', 'B'], lines(good, good)), /signature 2 does not start/],
    ['the files were changed after it', pr54(['A', 'X'], lines(good)), /not what the last signature says/], ['only the page was', (() => { const p = pr54(); p.signed.at.head.md = blob54(X.md); return p; })(), /not what the last signature says/], ['a change without a signature came after it', pr54(['A', 'C'], lines(good)), /not what the last signature says/],
    // 5. the default branch has not moved on
    ['it changed since the PR branched off', pr54(['A', 'B'], { at: { tip: tree54(A), fork: tree54(X), head: tree54(B) } }), /has changed on the default branch/], ['the same, and the signature fits the old one', pr54(['A', 'B'], { at: { tip: tree54(X), fork: tree54(A), head: tree54(B) } }), /has changed on the default branch/],
    // 6. ordinary files, read whole, at all three commits
    ...['tip', 'fork', 'head'].flatMap((where) => ['json', 'md'].flatMap((k) => [['a link', { mode: 0o120000 }], ['a program', { mode: 0o100755 }], ['another id', { oid: '0'.repeat(40) }], ['a text that was cut off', { object: { text: two54('B')[k].slice(0, -3) } }], ['no text', { object: { text: null } }], ['a folder', { object: {} }], ['a submodule', { object: null }]].map(([name, more]) => [`${name}, ${k} at ${where}`, link(where, k, more), /not ordinary files/]))),
    ['one is not there', (() => { const p = pr54(); p.signed.at.tip.md = null; return p; })(), /not ordinary files/], ['a commit is not there', pr54(['A', 'B'], { at: { tip: tree54(A), fork: null, head: tree54(B) } }), /not ordinary files/], ['nothing was read', pr54(['A', 'B'], { at: null }), /could not be read/],
    // 7. the times
    ['too old', pr54(['A', 'B'], lines(line54(A, B, at54(NOW54 - 7 * DAY54 - 1)))), /signature 1 is more than 7 days old/], ['still to come', pr54(['A', 'B'], lines(line54(A, B, at54(NOW54 + 300001)))), /still to come/], ['older than the one above it', pr54(['A', 'B', 'C'], lines(good, line54(B, C, t(61)))), /signature 2 is older/], ['no clock', pr54(['A', 'B'], { now: undefined }), /days old/],
    // 8. the owner's own PR, from a branch of this repo with the name the Mac gives it
    ['another author, from a fork', pr54(['A', 'B'], { headRepo: 'someone/app' }, { author: 'someone' }), /not opened by the owner/], ['another author, on a branch of this repo', pr54(['A', 'B'], {}, { author: 'someone' }), /not opened by the owner/], ['nobody', pr54(['A', 'B'], {}, { author: undefined }), /not opened by the owner/],
    ['the owner, from a fork', pr54(['A', 'B'], { headRepo: 'someone/app' }), /not in this repo/], ['the owner, from another repo of his', pr54(['A', 'B'], { headRepo: `${OWNER}/app-2` }), /not in this repo/], ['the fork is gone', pr54(['A', 'B'], { headRepo: undefined }), /not in this repo/], ['the fork is null', pr54(['A', 'B'], { headRepo: null }), /not in this repo/],
    ...['claude/54', 'main', 'ideas/0f3c9a7e-1b2d-4c5e-8f90-000000000001', 'vision-edit', 'vision-edit/', 'vision-edit/short', `vision-edit/${'a'.repeat(61)}`, `x/${BRANCH54}`, `x${BRANCH54}`, `${BRANCH54}/2`, `${BRANCH54}-`, `${BRANCH54}\n`, BRANCH54.toUpperCase(), 'vision-edit/a--bcdefgh', 'vision-edits/0f3c9a7e', undefined, null].map((headRef) => [`the owner, on the branch ${JSON.stringify(headRef)}`, pr54(['A', 'B'], {}, { headRef }), /not one for a change/]),
    // 9. the review, a ruling, a draft, the fixed list
    ['no review yet', feedback(), /review of this commit/], ['a review of another commit', feedback(codex('G')), /review of this commit/], ['a review that runs', feedback(codex('H', false, 'running')), /review of this commit/], ['a finding', feedback(codex('H', true)), /review of this commit/], ['review:blocking', pr54(['A', 'B'], {}, { labels: ['review:blocking'] }), /review of this commit/],
    ['a finding that the owner overruled', pr54(['A', 'B'], {}, { feedback: [codex('H', true)], labels: ['review:override'], labelEvents: [label('2026-12-23T11:00:00Z', { label: 'review:override' })] }), /review of this commit/], ['a codex/ PR', pr54(['A', 'B'], {}, { headRef: 'codex/7' }), /not one for a change/],
    ['a ruling that a finding stands', feedback(codex('H'), ruling('stands')), /finding stands/], ['a draft', pr54(['A', 'B'], {}, { draft: true }), /draft/],
    ['an issue on the fixed list', pr54(['A', 'B'], {}, { fixedListIssue: { number: 7, read: true, labels: ['pivotal'], body: '' } }), /fixed list/], ['an issue that could not be read', pr54(['A', 'B'], {}, { fixedListIssue: { number: 7, read: false } }), /fixed list/],
  ];
  for (const [name, input, why] of cases) { const d = asToday54(input, why, name); if (input.files.length) assert.notEqual(d.state, 'success', name); }
  // Those that only the signature decides wait with the very words of today, and what is just inside a limit passes.
  assert.equal(say54(cases.find(([n]) => n === 'too old')[1])[2], WAITS54);
  for (const [name, input] of [['7 days', pr54(['A', 'B'], lines(line54(A, B, at54(NOW54 - 7 * DAY54))))], ['5 minutes ahead', pr54(['A', 'B'], lines(line54(A, B, at54(NOW54 + 300000))))], ['two in one moment', pr54(['A', 'B', 'C'], lines(good, line54(B, C, t(60))))], ['a ruling that none stands', feedback(codex('H'), ruling('none-stand'))], ['the shortest name of a branch', pr54(['A', 'B'], {}, { headRef: 'vision-edit/0f3c9a7e' })], ['the longest', pr54(['A', 'B'], {}, { headRef: `vision-edit/${'a'.repeat(60)}` })], ['an issue without a mark', pr54(['A', 'B'], {}, { fixedListIssue: { number: 7, read: true, labels: [], body: '', pivotalEver: false } })]]) assert.equal(say54(input)[2], PASS54, name);
});

test('#54: after an undo his first signature fits again: it passes on day 1, and waits on day 8', () => {
  const [A, B] = ['A', 'B'].map(two54); const first = line54(A, B, at54(NOW54)); const undo = line54(B, A, at54(NOW54 + 60e3));
  const again = (now) => pr54(['A', 'B'], { lines: [first], now }); // the default branch reads A once more
  assert.equal(say54(pr54(['B', 'A'], { lines: [undo], now: NOW54 + DAY54 }))[2], PASS54, 'the undo is a change like any other');
  assert.equal(say54(again(NOW54 + DAY54))[2], PASS54); asToday54(again(NOW54 + 8 * DAY54), /more than 7 days old/);
});

test('#54: human-approved counts as before, and a stale one does not stop a signed PR', () => {
  const labelled = (at, more) => pr54(['A', 'B'], more, { labels: ['human-approved'], labelEvents: [label(at)] });
  assert.equal(say54(labelled('2026-12-23T11:00:00Z', { lines: [] }))[2], 'human-approved and reviewed'); assert.equal(say54(labelled('2026-12-23T11:00:00Z'))[2], 'human-approved and reviewed');
  assert.equal(say54(labelled('2026-11-01T11:00:00Z'))[2], PASS54); assert.match(say54(labelled('2026-11-01T11:00:00Z', { lines: [] }))[2], /predates this commit/);
});

test('#54: the off switch: without a key no signature counts, and the files are not asked for', () => {
  for (const k of g.EDIT_KEYS) assert.match(k, /^[0-9a-f]{64}$/, 'a public half, as the key script prints it'); assert.equal(new Set(g.EDIT_KEYS).size, g.EDIT_KEYS.length);
  assert.equal(asToday54(pr54(), /has no key/, 'no key', []).description, WAITS54);
  const wanted = (input, keys) => g.signedEdits({ ...input, owner: OWNER, signed: { ...input.signed, at: null } }, keys)?.unread === true;
  assert.equal(wanted(pr54(), KEYS54), true); assert.equal(wanted(pr54(), []), false); assert.equal(wanted(pr54(['A', 'B'], { lines: [] }), KEYS54), false); assert.equal(wanted(pr54(['A', 'B'], {}, { files: [f('docs/vision.json'), f('a.js')] }), KEYS54), false);
  // Nothing here can throw: a doubt is a no.
  for (const keys of [['x'], [null], ['00'.repeat(31)]]) asToday54(pr54(), /could not be checked|does not hold/, 'a key that is none', keys);
  assert.equal(g.signedEdits({ files: [] }, KEYS54), null); assert.equal(g.signedEdits({ signed: { lines: ['Dashboard signature: x'] }, files: null }, KEYS54).ok, false);
});

test('#54: the fixed example, made by portfolio-ops\'s own code: both repos mean the same text', () => {
  const text = require('node:fs').readFileSync(require('node:path').join(__dirname, 'signed-edit-example', 'signed-edit.json'));
  // Another number here means that this file is no longer the one in portfolio-ops (lib/fixtures/): change both, or neither.
  assert.equal(sum54('sha256', text), 'bc461e052ec65d556d9303015ecc060cec0769fa497a99b774c0a0bbe5314b5d');
  const x = JSON.parse(text); const tree = (t) => tree54({ json: t['docs/vision.json'], md: t['docs/vision.md'] }); const [owner, repo] = x.repo.split('/');
  const input = { ...pr54(), owner, repo, signed: { lines: [`Dashboard signature: ${x.signature}`], baseRef: 'main', defaultBranch: 'main', headRepo: x.repo, now: Date.parse(x.edit.at) + 60e3, at: { tip: tree(x.before), fork: tree(x.before), head: tree(x.after) } } };
  assert.equal(say54(input, [x.public])[2], PASS54); asToday54(input, /does not hold/, 'with another key');
});
