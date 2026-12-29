// PR gate: classifies risk and decides the `review-gate` commit status.
// Pure logic only (no network) so it can be unit-tested; the workflow
// template gathers the data and posts the result.
//
// Threat model (decision 0003): agents act with the owner's GitHub identity.
// They can push, comment, label and post commit statuses as the owner, but
// not as the GitHub Actions app, and they must not be able to edit workflows.
// So every piece of evidence the gate trusts is either written by a known
// reviewer bot and bound to the head SHA, or written by GitHub Actions.

const PROTECTED = [
  /^\.github\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^\.ops\.yml$/, /^\.claude\//,
  /^docs\/vision\.(md|json)$/, /^docs\/decisions\//,
];
// An app's checklist and its specs: the system's own records (portfolio-ops decision 0028, Part 1, item 3). Not
// protected: a PR that changes one is at least risk:checked, so the check confirms the record matches what the PR
// built. Never risk:low or risk:agent, although TEST_PATH reads `specs/` as a test folder and DOC_PATH `docs/` as docs.
// So too the look files, the looks the owner chose in a design sitting (decision 0034, Part 1, item 5).
const LOOK = /^docs\/design\//;
const RECORD_PATHS = [/^specs\//, /^docs\/features\.json$/, LOOK];
// Files named as tests: a test runner finds them by their name.
const TEST_FILE_NAME = [
  /\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)test_[^/]*\.py$/, /_test\.(py|go|rs|exs?)$/, /_spec\.rb$/,
  /(Test|Tests|Spec)\.(kt|kts|java|swift|scala|cs)$/,
];
const TEST_PATH = [
  /(^|\/)(tests?|__tests__|e2e|spec|specs|testdata)\//, /(^|\/)src\/(test|androidTest)\//, ...TEST_FILE_NAME,
];
const DOC_PATH = [/\.md$/, /^docs\//];
const DEPENDENCY_FILES = [
  /(^|\/)package(-lock)?\.json$/, /(^|\/)npm-shrinkwrap\.json$/, /(^|\/)pnpm-lock\.yaml$/, /(^|\/)yarn\.lock$/,
  /(^|\/)bun\.lockb?$/, /(^|\/)uv\.lock$/, /(^|\/)poetry\.lock$/, /(^|\/)Pipfile(\.lock)?$/,
  /(^|\/)pyproject\.toml$/, /(^|\/)requirements[^/]*\.(txt|in)$/, /(^|\/)setup\.(py|cfg)$/,
  /(^|\/)gradle\/libs\.versions\.toml$/, /(^|\/)(build|settings)\.gradle(\.kts)?$/, /(^|\/)gradle\.lockfile$/,
  /(^|\/)Gemfile(\.lock)?$/, /(^|\/)go\.(mod|sum)$/, /(^|\/)Cargo\.(toml|lock)$/,
];
// Package-manager configuration (registries, install scripts, workspaces, tool
// versions). Not a Dependabot manifest, but never agent-safe either.
const PACKAGE_CONFIG_FILES = [
  /(^|\/)\.npmrc$/, /(^|\/)\.yarnrc(\.yml)?$/, /(^|\/)\.pnpmfile\.cjs$/, /(^|\/)pnpm-workspace\.yaml$/,
  /(^|\/)\.nvmrc$/, /(^|\/)\.node-version$/, /(^|\/)\.python-version$/, /(^|\/)\.tool-versions$/,
  /(^|\/)pip\.conf$/, /(^|\/)gradle\.properties$/, /(^|\/)gradle\/wrapper\//,
];
// A line that declares a test, and a line that asserts. Covers JS/TS, Python,
// Kotlin/Java, Go, Rust, Ruby, Swift and Elixir test syntax.
const TEST_DECL = /\b(it|test|describe|context)\s*[('"]|def test_|@Test\b|\bfunc Test\w*\(|#\[(tokio::)?test\]|\bt\.Run\(/;
const ASSERTION = /\bexpect\s*[({]|\bassert|\bt\.(Error|Errorf|Fatal|Fatalf)\(|\bXCTAssert|\brequire\.\w+\(/;
// A removed line that looks like a test or an assertion (either kind above).
const REMOVED_TEST_LINE = new RegExp('^-(?!--).*(' + TEST_DECL.source + '|' + ASSERTION.source + ')', 'm');
// Added lines must be real to offset a removed one, so the added side is
// stricter: comment lines don't count, and neither does `it`, `test`,
// `describe` or `context` called as a method (a regex `.test(`, Rust `.context(`).
const ADDED_TEST_DECL = new RegExp('(?<!\\.\\s*)(?:' + TEST_DECL.source + ')');
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?!\[)|--|<!--)/;
// An added line that disables or narrows tests.
const ADDED_SKIP_LINE = /^\+(?!\+\+).*(\.(skip|only|todo|fixme)\s*\(|\bx(it|describe|test)\s*\(|@pytest\.mark\.(skip|xfail)|pytest\.skip\(|@unittest\.skip|@Ignore\b|@Disabled\b|\bt\.Skip(Now|f)?\(|#\[ignore\]|@tag :skip|\bpending\b\s*(\(|$))/m;
const BLOCKING_FINDING = /(badge\/P[01]-|\bP[01]\s*Badge)/i;
// Bot logins whose structured verdicts the gate accepts.
const CODEX_BOT = 'chatgpt-codex-connector[bot]';
const VERDICT_BOTS = new Set(['claude[bot]', CODEX_BOT]);
const ACTIONS_BOT = 'github-actions[bot]';

const isProtected = (f) => PROTECTED.some((r) => r.test(f));
const isRecord = (f) => RECORD_PATHS.some((r) => r.test(f));
const recordWhy = (f) => `${LOOK.test(f) ? 'look file' : 'checklist or spec file'} ${f}`;
// Markdown under the top-level `specs/` is a spec: prose, never a test, so its lines are not counted as tests.
const isTest = (f) => TEST_PATH.some((r) => r.test(f)) && !/^specs\/.*\.md$/.test(f);
const isDoc = (f) => DOC_PATH.some((r) => r.test(f));
const isDependencyFile = (f) => DEPENDENCY_FILES.some((r) => r.test(f));
const isPackageConfig = (f) => PACKAGE_CONFIG_FILES.some((r) => r.test(f));
const isPlainMarkdown = (f) => /\.md$/.test(f) && !isTest(f);
// A file a test runner executes: named as a test, and not a fixture.
const isTestFile = (f) => TEST_FILE_NAME.some((r) => r.test(f)) && !/(^|\/)(testdata|fixtures?)\//.test(f);

function classifyFile(file) {
  const { filename, status, patch = '' } = file;
  if (isProtected(filename)) return { low: false, why: `protected path ${filename}` };
  if (isRecord(filename)) return { low: false, why: recordWhy(filename) };
  if (isTest(filename)) {
    if (status === 'removed') return { low: false, why: `test file deleted: ${filename}` };
    if (REMOVED_TEST_LINE.test(patch)) return { low: false, why: `test or assertion removed in ${filename}` };
    if (ADDED_SKIP_LINE.test(patch)) return { low: false, why: `test skipped or narrowed in ${filename}` };
    return { low: true, why: 'tests added' };
  }
  if (isDoc(filename) && status !== 'removed') return { low: true, why: 'docs' };
  return { low: false, why: `code change ${filename}` };
}

// A package.json that only changes ordinary scripts (issue #34; portfolio-ops decision 0023, answer 5a). The file
// name alone makes package.json a dependency change; it stops being one only when the workflow read the file at the
// head SHA and at the merge base, and this check shows from both texts that nothing but `scripts` changed, no script
// npm runs on install changed, and no added or changed script installs something. An allowlist, so a key npm adds
// later is held. Anything it cannot show (a failed read, a parse error, a rename, no patch) is a dependency change.
const PACKAGE_JSON = /(^|\/)package\.json$/;
// Scripts npm runs on `npm install` / `npm ci`: never passed, however they change.
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'dependencies'];
// A script value that may install something (Codex P2s on #35: a list of install spellings always misses one, such as
// `yarn --frozen-lockfile`). So it is inverted: any package manager, installer or downloader named as a whole word
// (case-insensitive; `.` and `/` separate words, so `npm.cmd` and `node_modules/.bin/yarn` count) holds the script,
// except where that word does nothing but run a script of this same file, read strictly (no flags in between):
//   - `npm`, `pnpm`, `yarn`, `yarnpkg` or `bun`, then `run` or `run-script`, then the name of a script in the file;
//   - `npm test`, `npm t`, `npm tst`, `npm start`, `npm stop`, `npm restart`;
//   - `yarn`, `yarnpkg` or `pnpm`, then the name of a script in the file that is not one of their own commands
//     (MANAGER_COMMANDS; a name on that list is held).
// After the script name only arguments for the script may follow (` -- …`), up to the end of that command (`&&`, `;`,
// `|`, `)` or the end). The forms match lower-case words only, so `NPM run build` holds. Anything else holds.
const MANAGER_WORDS = ['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'bun', 'bunx', 'corepack', 'pip', 'pip[0-9][0-9.]*', 'pipx',
  'pip-sync', 'ensurepip', 'easy_install', 'uv', 'uvx', 'poetry', 'pdm', 'conda', 'mamba', 'micromamba', 'pixi', 'gem', 'bundle', 'bundler',
  'cargo', 'rustup', 'brew', 'deno', 'go', 'apt', 'apt-get', 'apk', 'dnf', 'yum', 'zypper', 'pacman', 'choco', 'winget', 'scoop',
  'composer', 'nix', 'nix-env', 'nvm', 'fnm', 'volta', 'asdf', 'mise', 'patch-package', 'install', 'curl', 'wget', 'aria2c'];
const MANAGER_WORD = new RegExp(`(?<![A-Za-z0-9_-])(?:${MANAGER_WORDS.join('|')})(?![A-Za-z0-9_-])`, 'gi');
// yarn's (classic and berry) and pnpm's own commands: `yarn <one of these>` never runs a script of that name.
const MANAGER_COMMANDS = new Set(('add audit autoclean bin cache check config constraints create dedupe deploy dlx doctor env exec explain fetch '
  + 'generate-lock-entry global help i import info init install licenses link list ls login logout node npm outdated owner pack patch '
  + 'patch-commit plugin policies prune publish rb rebuild remove rm root run run-script sdks search server set setup stage store tag team '
  + 'unlink unplug up update upgrade upgrade-interactive version versions why workspace workspaces x').split(' '));
const SCRIPT_TAIL = String.raw`(?:\s+--(?=\s|$)[^;&|)]*)?\s*(?:$|[;&|)])`;
const RUNS_SCRIPT = new RegExp(String.raw`^\s+(?:run|run-script)\s+(["']?)([^\s"';&|)]+)\1` + SCRIPT_TAIL);
const NPM_ALIAS = new RegExp(String.raw`^\s+(?:test|t|tst|start|stop|restart)` + SCRIPT_TAIL);
const BARE_SCRIPT = new RegExp(String.raw`^\s+(["']?)([^\s"';&|)-][^\s"';&|)]*)\1` + SCRIPT_TAIL);
function onlyRunsScript(word, rest, scripts) {
  const named = (m) => !!m && Object.hasOwn(scripts, m[2]);
  if (['npm', 'pnpm', 'yarn', 'yarnpkg', 'bun'].includes(word) && named(RUNS_SCRIPT.exec(rest))) return true;
  if (word === 'npm' && NPM_ALIAS.test(rest)) return true;
  if (['yarn', 'yarnpkg', 'pnpm'].includes(word)) { const m = BARE_SCRIPT.exec(rest); if (named(m) && !MANAGER_COMMANDS.has(m[2])) return true; }
  return false;
}
// scripts: the version the value is from (the head). True when the value may install something.
function mayInstall(value, scripts) {
  for (const v of [value, value.replace(/["'\\]/g, '')]) {
    for (const m of v.matchAll(MANAGER_WORD)) {
      if (!onlyRunsScript(m[0], v.slice(m.index + m[0].length), scripts)) return true;
    }
  }
  return false;
}
// Deep equality of two values from JSON.parse.
function sameJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameJson(a[k], b[k]));
}
// One script can run another (Codex P2s on #35), so the rules below follow scripts through each other. From a set of
// start scripts, `reach` collects every script they can run in one version of the file: a script reaches another when
// its value names it as a whole word (`npm run build`, `yarn build`, `pnpm build`, `npm run-script build`,
// `node --run build`, `run-s build lint`), or names an npm alias of it (`npm t` / `npm tst` run `test`, `npm restart`
// runs `restart`, `stop` and `start`); and npm's `pre<name>` / `post<name>` of a reached script are reached too. Not a
// shell parser: quotes and backslashes are dropped before matching (so `"bu""ild"` still names `build`). It returns
// null, meaning "cannot tell", when a reached value holds a variable or substitution (`$`, a backtick, `%`), a glob or
// brace in a word with no `/` (a script wildcard such as `build:*`; a file glob such as `tests/**/*.test.ts` has a
// `/`), or runs scripts in another folder or package that this file does not hold (SCRIPT_ELSEWHERE), or when any
// script name has a character outside SCRIPT_NAME.
const SCRIPT_NAME = /^[A-Za-z0-9_:.\-@+]+$/;
const SCRIPT_NAME_CHAR = /[A-Za-z0-9_:.\-/@+]/;
const SCRIPT_VARIABLE = /[$`%]/;
const SCRIPT_WILDCARD = /[*?[\]{}]/;
const SCRIPT_ELSEWHERE = /(?:^|\s)(?:--prefix|--workspaces?|-ws?|-C|--cwd|--dir|--filter|-F|-r|--recursive)(?=[\s=]|$)|\b(?:cd|pushd)\s|\b(?:lerna|turbo|nx|explore|workspace|workspaces)\b/;
const SCRIPT_ALIASES = new Map([['t', ['test']], ['tst', ['test']], ['restart', ['stop', 'start']]]);
const unquote = (value) => value.replace(/["'\\]/g, '');
function namesScript(value, name) {
  for (let i = value.indexOf(name); i !== -1; i = value.indexOf(name, i + 1)) {
    const before = value[i - 1]; const after = value[i + name.length];
    if ((before === undefined || !SCRIPT_NAME_CHAR.test(before)) && (after === undefined || !SCRIPT_NAME_CHAR.test(after))) return true;
  }
  return false;
}
const scriptDoubt = (value) => SCRIPT_VARIABLE.test(value) || SCRIPT_ELSEWHERE.test(value)
  || value.split(/\s+/).some((word) => SCRIPT_WILDCARD.test(word) && !word.includes('/'));
// scripts: one version's scripts. starts: names to start from. names: every script name in either version.
// Returns the Set of reached names (missing ones included), or null.
function reach(scripts, starts, names) {
  if (!starts.length) return new Set();
  if (names.some((n) => !SCRIPT_NAME.test(n))) return null;
  const reached = new Set();
  const todo = [...starts];
  while (todo.length) {
    const n = todo.pop();
    if (reached.has(n)) continue;
    reached.add(n);
    for (const hook of [`pre${n}`, `post${n}`]) if (names.includes(hook)) todo.push(hook);
    if (!Object.hasOwn(scripts, n)) continue;
    const value = unquote(scripts[n]);
    if (scriptDoubt(value)) return null;
    for (const m of names) if (namesScript(value, m)) todo.push(m);
    for (const [word, targets] of SCRIPT_ALIASES) if (namesScript(value, word)) todo.push(...targets);
  }
  return reached;
}
const stringScripts = (s) => isPlainObject(s) && Object.values(s).every((v) => typeof v === 'string');
// file: the PR's file entry. contents: { head, base }, the decoded text at the head SHA and the merge base (null
// where a read failed). True only when every rule above holds; false for anything else, an exception included.
function scriptsOnlyManifest(file, contents) {
  try {
    if (!isPlainObject(file) || typeof file.filename !== 'string' || !PACKAGE_JSON.test(file.filename)) return false;
    if (file.status !== 'modified' || file.previous_filename) return false;
    if (typeof file.patch !== 'string' || !file.patch) return false;
    if (!isPlainObject(contents)) return false;
    const { head, base } = contents;
    if (typeof head !== 'string' || typeof base !== 'string' || head.startsWith('\uFEFF') || base.startsWith('\uFEFF')) return false;
    const h = JSON.parse(head);
    const b = JSON.parse(base);
    if (!isPlainObject(h) || !isPlainObject(b)) return false;
    for (const k of new Set([...Object.keys(h), ...Object.keys(b)])) {
      if (k === 'scripts') continue;
      if (!Object.hasOwn(h, k) || !Object.hasOwn(b, k) || !sameJson(h[k], b[k])) return false;
    }
    const inHead = Object.hasOwn(h, 'scripts');
    if (inHead !== Object.hasOwn(b, 'scripts')) return false;
    if (!inHead) return true;
    const hs = h.scripts; const bs = b.scripts;
    if (!stringScripts(hs) || !stringScripts(bs)) return false;
    for (const k of INSTALL_SCRIPTS) if (Object.hasOwn(hs, k) !== Object.hasOwn(bs, k) || hs[k] !== bs[k]) return false;
    // Every script that was added, removed or changed. Held when an install hook reaches it in either version (the
    // hook's behaviour changed). A removed script installs nothing (a caller of it now fails), so nothing more is
    // asked of it. An added or changed one is held when it, or anything it reaches in the head (its pre/post scripts
    // included), installs something, or when that cannot be told.
    const names = [...new Set([...Object.keys(hs), ...Object.keys(bs)])];
    const hooksIn = (scripts) => INSTALL_SCRIPTS.filter((k) => Object.hasOwn(scripts, k));
    const reachHead = reach(hs, hooksIn(hs), names);
    const reachBase = reach(bs, hooksIn(bs), names);
    for (const k of names) {
      if (Object.hasOwn(hs, k) === Object.hasOwn(bs, k) && hs[k] === bs[k]) continue;
      if (!reachHead || !reachBase || reachHead.has(k) || reachBase.has(k)) return false;
      if (!Object.hasOwn(hs, k)) continue;
      const runs = reach(hs, [k], names);
      if (!runs || [...runs].some((n) => Object.hasOwn(hs, n) && mayInstall(hs[n], hs))) return false;
    }
    return true;
  } catch { return false; }
}
// Which package.json files the workflow reads for scriptsOnlyManifest: changed ones that are modified (not renamed)
// and have a patch. Every other file needs no read: it is a dependency change by name, or not one at all.
const manifestReadPlan = (files) => (Array.isArray(files) ? files : [])
  .filter((f) => isPlainObject(f) && typeof f.filename === 'string' && PACKAGE_JSON.test(f.filename)
    && f.status === 'modified' && !f.previous_filename && typeof f.patch === 'string' && f.patch !== '')
  .map((f) => f.filename);
// Is `name`, one path of file `f`, a package.json the gate showed is not a dependency change? `contents` is the
// workflow's Map path → { head, base }; a missing Map or entry means no.
const scriptsOnlyFor = (f, name, contents) => name === f.filename && PACKAGE_JSON.test(name)
  && contents instanceof Map && scriptsOnlyManifest(f, contents.get(name));

// Agent-safe tier (portfolio-ops decision 0005). Opt-in per repo through
// `.ops.yml` on the default branch (a protected path, so agents can't change
// it in a PR). A PR qualifies only if it is an agent PR for a linked, queued,
// non-pivotal issue, touches no protected, dependency, record,
// sensitive or pivotal path, doesn't lower the number of tests or assertions
// or skip a test, and stays under the size cap.
// Only the keys below are read, so a tiny parser is enough (no YAML library).
function parseOpsPolicy(text) {
  // Allowlist parser: every line must be blank, a comment, a plain top-level
  // `key: value`, or an item of the policy list being read. Anything else
  // (quoted or indented keys, nested blocks, stray text) switches the tier off,
  // so syntax this parser doesn't understand can never drop a restriction.
  // checkedTier (issue #21): on unless `checked_tier: false`; it only ever
  // applies where agentSafe is also true. Once false it stays false.
  // pivotalSpecCheck (issue #31, a trial ended by decision 0026, issue #43): off unless `pivotal_spec_check: true`.
  // Still parsed, and a value other than true or false still switches the tiers off, but it no longer changes a
  // tier: a pivotal_paths file is risk:normal either way.
  const policy = { agentSafe: false, maxLines: 400, sensitive: [], pivotal: [], checkedTier: true, pivotalSpecCheck: false };
  const off = (why) => ({ ...policy, agentSafe: false, checkedTier: false, pivotalSpecCheck: false, invalid: why });
  let list = null;
  for (const raw of String(text || '').split('\n')) {
    if (/^\s*(#.*)?$/.test(raw)) continue;
    const line = raw.replace(/\s+#.*$/, '');
    const item = /^\s*-\s*["']?([^"']+?)["']?\s*$/.exec(line);
    if (list && item) { policy[list].push(item[1]); continue; }
    const kv = /^([a-z][a-z0-9_]*):(?:\s+(.*))?$/.exec(line);
    if (!kv) return off(`unreadable line: ${line.trim()}`);
    list = null;
    const key = kv[1]; const value = (kv[2] || '').trim();
    if (key === 'agent_safe') policy.agentSafe = value === 'true';
    else if (key === 'checked_tier') {
      if (value !== 'true' && value !== 'false') return off('checked_tier is not true or false');
      policy.checkedTier = policy.checkedTier && value === 'true';
    } else if (key === 'pivotal_spec_check') {
      if (value !== 'true' && value !== 'false') return off('pivotal_spec_check is not true or false');
      policy.pivotalSpecCheck = value === 'true';
    } else if (key === 'agent_max_lines') { if (!/^\d+$/.test(value)) return off('agent_max_lines is not a number'); policy.maxLines = Number(value); }
    else if (key === 'sensitive_paths' || key === 'pivotal_paths') {
      const name = key === 'sensitive_paths' ? 'sensitive' : 'pivotal';
      const inline = /^\[(.*)\]$/.exec(value);
      if (inline) policy[name].push(...inline[1].split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean));
      else if (!value) list = name;
      else return off(`unreadable value for ${key}`);
    }
  }
  return policy;
}

// Glob: `**` any path (including none), `*` within one path segment.
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else re += /[.+?^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  // Built by concatenation: gate/build.js inlines this file with String.replace,
  // where a dollar sign before a backtick or ampersand is a special pattern.
  const tail = glob.endsWith('/') ? '.*' : '(?:/.*)?';
  return new RegExp('^' + re + tail + '\u0024');
}
const matchesAny = (file, globs) => globs.some((g) => globToRegExp(g).test(file));
const pathsOf = (f) => (f.previous_filename && f.previous_filename !== f.filename ? [f.filename, f.previous_filename] : [f.filename]);

// Trial (issue #31; portfolio-ops decision 0017), ended by decision 0026 (issue #43). Under it, a pivotal_paths
// file whose issue named an approved spec went to the checked tier. Under 0026 `pivotal_paths` is the short list,
// the paths that carry the fixed list, so a pivotal_paths file is risk:normal whatever `pivotal_spec_check` says.
// The key is still parsed (so the lines still in the apps' .ops.yml stay readable), and the workflow still reads
// and shows the spec where it is set; neither changes the tier. They go once the apps have removed the line.
// The spec an issue names is the first `specs/<name>.md` path in its body; a path with an empty, `.` or `..`
// segment names nothing. A spec is approved when the first "Status:" in the file is followed by the word
// "approved" ("Status: approved", "**Status:** approved"): the same rule the portfolio-ops dispatcher uses.
const SPEC_LINK = /\bspecs\/[\w./-]+\.md\b/;
function specPathOf(body) {
  const m = SPEC_LINK.exec(String(body || ''));
  if (!m || m[0].split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  return m[0];
}
const specApproved = (text) => { const m = /\bstatus\b[\s*_]*:[\s*_]*([a-z]+)/i.exec(String(text || '')); return !!m && m[1].toLowerCase() === 'approved'; };
// Does the PR change a pivotal_paths file (either path of a rename)? The workflow reads the spec only then.
const touchesPivotal = (files, policy) => (files || []).flatMap(pathsOf).some((n) => matchesAny(n, policy?.pivotal || []));

// The fixed list on the linked issue (portfolio-ops decision 0026, answer 6a; issue #43). For an item of the fixed
// list that no path shows (public text in the owner's name, going live), the planner marks the issue with the
// `pivotal` label and a body line `Fixed list: L6`. A PR whose linked issue is marked is risk:normal before any
// other tier is decided. Agents act with the owner's identity (decision 0003) and can take a label off, so the
// mark is read fail-closed. `linked` is what the workflow read:
//   null or undefined: the PR names no linked issue, or the number is a pull request: no mark;
//   { number, read: false }: the issue could not be read (a 404 included): marked;
//   { number, read: true, labels, body, pivotalEver }: pivotalEver is true when the issue's event history has a
//     `labeled` event for `pivotal` at or after FIXED_LIST_LABEL_SINCE (whoever added it, removed since or not;
//     labelledSinceCutOver), false when it has none, and null when the history could not be read (marked) or was
//     not read because the issue already shows the mark.
// Marked when the issue carries `pivotal` now, carried it at any time since the cut-over, has a `Fixed list:` line naming at least one id
// `L<n>`, or could not be read. A `Fixed list:` line naming no id (such as `Fixed list: none`) marks nothing.
// Returns { marked, why, items }.
const FIXED_LIST_LABEL = 'pivotal';
// Label names compare case-insensitively (GitHub treats `Pivotal` and `pivotal` as one label).
const isFixedListLabel = (name) => typeof name === 'string' && name.toLowerCase() === FIXED_LIST_LABEL;
// A `Fixed list` line, read generously: when unsure, it counts. Read line by line, with only horizontal space
// inside a line, so the cost is linear in the body (issue #43, the second attack read). Before the words, any of:
// spaces, quote marks (`>`), an unclosed `<!--`, heading marks (`#`), a table cell (`|`), a list marker (`-`, `*`,
// `+`, `1.`, `1)`), bold, italic or code marks (`` ` ``). Between the words, any spaces (a no-break space included),
// a hyphen or a backtick. Then a colon (or a full-width one) or a table cell border, and the rest of the line, where
// each `L<n>` (`L6`, `L 6`, `L06`, `` `L6` ``) is an id. Only the first FIXED_LIST_LINE_MAX characters of a line are
// read. A body longer than FIXED_LIST_BODY_MAX (GitHub's own limit for an issue body) is not read: it marks.
const FIXED_LIST_LINE = /^(?:[ \t >#|*_+`-]|\d+[.)]|<!--)*fixed[ \t `-]*list[ \t *_`]*[:：|](.*)$/i;
const FIXED_LIST_ID = /\bL[ \t ]*(\d+)\b/gi;
const FIXED_LIST_BODY_MAX = 65536;
const FIXED_LIST_LINE_MAX = 1000;
const FIXED_LIST_FENCES_MAX = 200; // more fence lines than this: none hides anything (when unsure, count it)
// The lines of the body without what Markdown never shows: HTML comments that are closed, and fenced code blocks
// that are closed (``` or ~~~, the closing fence of the same kind and at least as long). An unclosed comment or
// fence hides nothing, so a mark is never lost to a stray marker. Linear, apart from the fence search, which is
// bounded by FIXED_LIST_FENCES_MAX.
function shownLines(text) {
  let shown = '';
  for (let at = 0; ;) {
    const open = text.indexOf('<!--', at);
    const close = open === -1 ? -1 : text.indexOf('-->', open + 4);
    if (close === -1) { shown += text.slice(at); break; }
    shown += text.slice(at, open);
    at = close + 3;
  }
  const lines = shown.split(/\r\n|\r|\n/).map((l) => l.slice(0, FIXED_LIST_LINE_MAX));
  const FENCE = /^ {0,3}(`{3,}|~{3,})/;
  if (lines.filter((l) => FENCE.test(l)).length > FIXED_LIST_FENCES_MAX) return lines;
  const hidden = new Set();
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE.exec(lines[i]);
    if (!open) continue;
    const closing = new RegExp(`^ {0,3}${open[1][0] === '`' ? '`' : '~'}{${open[1].length},}[ \\t]*$`);
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) if (closing.test(lines[j])) { close = j; break; }
    if (close === -1) continue;
    for (let j = i; j <= close; j++) hidden.add(j);
    i = close;
  }
  return lines.filter((_, i) => !hidden.has(i));
}
// The ids the body's Fixed list lines name: [] for none, null for a body too long to read (which marks).
function fixedListItems(body) {
  const text = String(body || '');
  if (text.length > FIXED_LIST_BODY_MAX) return null;
  const items = [];
  for (const line of shownLines(text)) {
    const m = FIXED_LIST_LINE.exec(line);
    if (!m) continue;
    for (const id of m[1].matchAll(FIXED_LIST_ID)) { const v = `L${Number(id[1])}`; if (!items.includes(v)) items.push(v); }
  }
  return items;
}
// The ids of a read issue: the workflow reads the body once per gather and passes them as `items` (an array, or null
// for a body too long to read); otherwise they are read here.
const itemsOf = (linked) => (Object.hasOwn(linked, 'items') && (linked.items === null || Array.isArray(linked.items)) ? linked.items : fixedListItems(linked.body));
function fixedListMark(linked) {
  const none = { marked: false, why: null, items: [] };
  if (linked === null || linked === undefined) return none;
  const n = isPlainObject(linked) && Number.isInteger(linked.number) ? linked.number : '?';
  if (!isPlainObject(linked) || n === '?' || linked.read !== true) return { marked: true, why: `fixed list: linked issue #${n} not readable`, items: [] };
  const labels = Array.isArray(linked.labels) ? linked.labels : null;
  const read = itemsOf(linked);
  if (read === null) return { marked: true, why: `fixed list: body of linked issue #${n} too long to read`, items: [] };
  const items = read;
  const named = items.length ? ` ${items.join(', ')}` : '';
  if (!labels) return { marked: true, why: `fixed list: labels of linked issue #${n} not readable`, items };
  if (items.length || labels.some(isFixedListLabel) || linked.pivotalEver === true) return { marked: true, why: `fixed list${named}: linked issue #${n}`, items };
  if (linked.pivotalEver !== false) return { marked: true, why: `fixed list: label history of linked issue #${n} not readable`, items };
  return none;
}
// The cut-over of the label's meaning. Before it, `pivotal` meant "a screen the owner sees first" (decision 0017);
// from it, "an item of the fixed list" (decision 0026, answer 6a; issue #43). So the history counts only `labeled`
// events at or after this time: an issue labelled in the old sense is cleared by taking the label off, while a label
// added from the cut-over on cannot be escaped by removing it. A label the issue carries now always marks, whenever
// it was added (fixedListMark reads the labels directly).
const FIXED_LIST_LABEL_SINCE = '2026-12-20T00:00:00Z';
// From the issue's events (issues.listEvents): true when one is a `labeled` event for the label at or after the
// cut-over, or one with no readable time (fail closed); false when none is; null when the list is not a list.
function labelledSinceCutOver(events) {
  if (!Array.isArray(events)) return null;
  const since = Date.parse(FIXED_LIST_LABEL_SINCE);
  return events.some((e) => e?.event === 'labeled' && isFixedListLabel(e.label?.name) && !(Date.parse(e.created_at) < since));
}
// Does the workflow still need the issue's event history to decide? Only when the issue it read shows no mark.
const needsLabelHistory = (linked) => isPlainObject(linked) && linked.read === true && Array.isArray(linked.labels)
  && !linked.labels.some(isFixedListLabel) && Array.isArray(itemsOf(linked)) && !itemsOf(linked).length;

// The issue an agent PR implements: from a `claude/<n>` or `codex/<n>` branch,
// else the first `Closes #n` in the body.
function linkedIssue(headRef, body) {
  const b = /^(?:claude|codex)\/(\d+)$/.exec(headRef || '');
  if (b) return Number(b[1]);
  const c = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i.exec(body || '');
  return c ? Number(c[1]) : null;
}

// Counts, in one file's patch, the removed and added lines that declare a test
// and those that assert. A line can be both. Every removed line that
// REMOVED_TEST_LINE matches is counted; added lines use the stricter rules above.
function countTestLines(patch) {
  const n = { tests: { removed: 0, added: 0 }, assertions: { removed: 0, added: 0 } };
  // Split on every line terminator, as `^` with the m flag does.
  for (const line of String(patch || '').split(/\r\n?|[\n\u2028\u2029]/)) {
    if (/^-(?!--)/.test(line)) {
      if (TEST_DECL.test(line)) n.tests.removed++;
      if (ASSERTION.test(line)) n.assertions.removed++;
    } else if (/^\+(?!\+\+)/.test(line) && !COMMENT_LINE.test(line.slice(1))) {
      if (ADDED_TEST_DECL.test(line)) n.tests.added++;
      if (ASSERTION.test(line)) n.assertions.added++;
    }
  }
  return n;
}

// Totals across a PR's files (renames included). Markdown outside test paths
// (both names, for a rename) is counted on neither side. Added lines count in
// full only in a file a runner executes (isTestFile); in any other file they
// can offset removed lines of the same file (an edited inline test) but no more,
// so lines pasted into a file nothing runs never stand in for a removed test.
function countPrTestLines(files) {
  const total = { tests: { removed: 0, added: 0 }, assertions: { removed: 0, added: 0 } };
  for (const f of files) {
    if (pathsOf(f).every(isPlainMarkdown)) continue;
    const n = countTestLines(f.patch);
    const runs = isTestFile(f.filename);
    for (const kind of ['tests', 'assertions']) {
      total[kind].removed += n[kind].removed;
      total[kind].added += runs ? n[kind].added : Math.min(n[kind].added, n[kind].removed);
    }
  }
  return total;
}

// Returns { ok, why, reasons }. `issue` is { state, labels } of the linked issue
// or null. `reasons` lists EVERY rule the PR fails as { code, why } (the
// checked tier needs all of them); `why` is the first, the one the status names.
// The repo, branch and issue rules stop at the first failure: none of them is
// a reason the checked tier accepts, so nothing after them can matter.
// manifestContents: Map path → { head, base } of package.json texts (issue #34); absent means every package.json
// is a dependency change, as before.
function agentSafe({ headRef, files, policy, issue, manifestContents }) {
  const no = (code, why) => ({ ok: false, why, reasons: [{ code, why }] });
  if (!policy?.agentSafe) return no('not-enabled', 'agent-safe tier not enabled for this repo');
  if (!/^(claude|codex)\//.test(headRef || '')) return no('branch', 'not an agent branch');
  if (!issue) return no('issue', 'no linked issue');
  if (issue.state !== 'open') return no('issue', 'linked issue is not open');
  if (!issue.labels.includes('ready') && !issue.labels.includes('in-progress')) return no('issue', 'linked issue was not queued (ready)');
  if (issue.labels.includes('pivotal')) return no('issue', 'linked issue is pivotal');
  const reasons = [];
  const add = (code, why) => reasons.push({ code, why });
  for (const f of files) {
    // A rename touches two paths: both must be allowed.
    for (const name of pathsOf(f)) {
      if ((isDependencyFile(name) || isPackageConfig(name)) && !scriptsOnlyFor(f, name, manifestContents)) add('dependency', `dependency or package-manager file ${name}`);
      if (isRecord(name)) add('record', recordWhy(name));
      if (matchesAny(name, policy.sensitive)) add('sensitive', `sensitive path ${name}`);
      if (matchesAny(name, policy.pivotal)) add('pivotal', `pivotal path ${name}`);
    }
    // A test moved out of test discovery is a removed test: out of the test
    // paths, or from a name a runner finds to one it doesn't.
    const prev = f.previous_filename;
    if (prev && ((isTest(prev) && !isTest(f.filename)) || (isTestFile(prev) && !isTestFile(f.filename)))) add('tests', `test file moved out of tests: ${prev}`);
    else if (f.status === 'removed') { if (pathsOf(f).some(isTest)) add('tests', `test file deleted: ${f.filename}`); else add('deleted', `file deleted: ${f.filename}`); }
    // Language-agnostic: whatever the file type, an added skip is never
    // agent-safe. Markdown outside test paths is exempt, by the `.md` ending only
    // (not isDoc), and for a rename only when both names are such Markdown files.
    // This assumes the repo runs no tests from Markdown (doctests); a repo that
    // does should not rely on the agent-safe tier for Markdown changes.
    else if (!pathsOf(f).every(isPlainMarkdown) && ADDED_SKIP_LINE.test(f.patch || '')) add('tests', `test skipped or narrowed in ${f.filename}`);
  }
  // An edited test is not a deleted one: the PR fails only when the number of
  // test or assertion lines falls across all its files (countPrTestLines). Inline
  // tests such as Rust #[test], and test files TEST_PATH doesn't recognise, count.
  const counts = countPrTestLines(files);
  for (const kind of ['tests', 'assertions']) {
    const { removed, added } = counts[kind];
    if (removed > added) add('tests', `${kind} fell from the diff: ${removed} removed, ${added} added`);
  }
  const lines = files.reduce((n, f) => n + (f.additions || 0) + (f.deletions || 0), 0);
  if (lines > policy.maxLines) add('size', `${lines} lines changed (cap ${policy.maxLines})`);
  if (reasons.length) return { ok: false, why: reasons[0].why, reasons };
  return { ok: true, why: `agent-safe: queued issue #${issue.number ?? '?'}, ${lines} lines, no sensitive paths`, reasons: [] };
}

// Checked tier (issue #21). An ALLOWLIST of the agentSafe reason codes that may
// put a PR in risk:checked: over agent_max_lines, a sensitive_paths file, a
// checklist, spec or look file (`record`), a deleted file, a removed
// or skipped test. Any other code, including one added to agentSafe later,
// keeps the PR at risk:normal.
const CHECKABLE_REASONS = new Set(['size', 'sensitive', 'record', 'deleted', 'tests']);
// `pivotal` is never accepted: a pivotal_paths file carries the fixed list (decision 0026; issue #43).
function checkedTier(safe, policy) {
  return policy?.agentSafe === true && policy.checkedTier === true && !safe.ok
    && Array.isArray(safe.reasons) && safe.reasons.length > 0 && safe.reasons.every((r) => CHECKABLE_REASONS.has(r.code));
}

function isPatchBump(title) {
  const m = /from v?(\d+)\.(\d+)\.(\d+)\S* to v?(\d+)\.(\d+)\.(\d+)/.exec(title || '');
  return !!m && m[1] === m[4] && m[2] === m[5];
}

// Approved copies (issue #19). A file the owner approved once at its source
// (the shared caller workflow, a shared block of an instruction file) is
// rolled out to many repositories. The list in gate/approved-copies.json is
// embedded at build time (never read from the PR or fetched at run time), and
// a PR is risk:low only when EVERY changed file is added or modified (never
// removed, renamed or otherwise) and its content at the head SHA proves it:
//  - `files`: the whole file hashes to a listed value;
//  - `blocks`: the text from the start marker to the end marker inclusive
//    hashes to a listed value, the file has exactly one of each marker at both
//    head and base, and the text before and after the block is identical to
//    the base copy (so the file must already exist on the base).
// Hash: SHA-256 of the UTF-8 text with line endings normalised to `\n`.
// Anything else, including a read that failed, is not an approved copy and
// the existing rules apply unchanged. The workflow script does the reads and
// passes the decoded text in; this code only decides.
const SHA256_HEX = /^[0-9a-f]{64}$/;
const COPY_STATUSES = new Set(['added', 'modified']);
const ENTRY_KEYS = { files: ['path', 'sha256'], blocks: ['path', 'start', 'end', 'sha256'] };
const normaliseNewlines = (text) => text.replace(/\r\n?/g, '\n');
// Required lazily so that a missing crypto module can only fail an approved-copy check (closed).
const copyHash = (text) => require('node:crypto').createHash('sha256').update(normaliseNewlines(text), 'utf8').digest('hex');
const isPlainObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

// Returns null for a well-formed list, else what is wrong with it. A list that
// is not well formed approves nothing (and gate/build.js refuses to build it).
function approvedListError(list) {
  if (!isPlainObject(list)) return 'the list is not an object';
  for (const k of Object.keys(list)) if (!Object.hasOwn(ENTRY_KEYS, k)) return `unknown key ${k}`;
  const seen = new Set();
  for (const kind of ['files', 'blocks']) {
    const entries = list[kind] === undefined ? [] : list[kind];
    if (!Array.isArray(entries)) return `${kind} is not a list`;
    for (const e of entries) {
      if (!isPlainObject(e)) return `${kind}: an entry is not an object`;
      for (const k of Object.keys(e)) if (!ENTRY_KEYS[kind].includes(k)) return `${kind}: unknown key ${k}`;
      const p = e.path;
      if (typeof p !== 'string' || !p || p.split('/').some((s) => s === '' || s === '.' || s === '..') || /[\u0000-\u001f\\]/.test(p)) return `${kind}: bad path ${JSON.stringify(p)}`;
      // Dependency manifests and package-manager config keep their own rules.
      if (isDependencyFile(p) || isPackageConfig(p)) return `${kind}: ${p} is a dependency or package-manager file`;
      if (seen.has(p)) return `${p} is listed more than once`;
      seen.add(p);
      if (!Array.isArray(e.sha256) || !e.sha256.every((h) => typeof h === 'string' && SHA256_HEX.test(h))) return `${p}: sha256 must be a list of lowercase hex SHA-256 values`;
      if (kind === 'blocks') {
        for (const m of [e.start, e.end]) if (typeof m !== 'string' || !m || /[\r\n]/.test(m)) return `${p}: markers must be non-empty single-line strings`;
        if (e.start.includes(e.end) || e.end.includes(e.start)) return `${p}: one marker contains the other`;
      }
    }
  }
  return null;
}

// Which reads an approved-copy check needs: [{ path, kind }] when every changed
// file is a listed path with an allowed status, else null (no reads at all).
// `file` entries need the head only; `block` entries need head and base.
function approvedCopyPlan(list, files) {
  if (approvedListError(list) || !Array.isArray(files) || !files.length) return null;
  const listed = new Map([
    ...(list.files || []).map((e) => [e.path, { kind: 'file', entry: e }]),
    ...(list.blocks || []).map((e) => [e.path, { kind: 'block', entry: e }]),
  ]);
  const plan = [];
  for (const f of files) {
    const hit = listed.get(f?.filename);
    if (!hit || plan.some((p) => p.path === f.filename)) return null;
    if (!COPY_STATUSES.has(f.status) || f.previous_filename) return null;
    // A block is approved against the base copy, so the file must exist there.
    if (hit.kind === 'block' && f.status !== 'modified') return null;
    plan.push({ path: f.filename, ...hit });
  }
  return plan;
}

// Occurrences of `needle` in `text`, overlapping ones included.
function occurrences(text, needle) {
  let n = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) n++;
  return n;
}
// The one block in `text`, with the text before and after it; null unless
// there is exactly one start marker and one end marker, in that order.
function blockOf(text, { start, end }) {
  if (occurrences(text, start) !== 1 || occurrences(text, end) !== 1) return null;
  const s = text.indexOf(start);
  const e = text.indexOf(end);
  if (e < s + start.length) return null;
  return { before: text.slice(0, s), block: text.slice(s, e + end.length), after: text.slice(e + end.length) };
}

// The decoded text of a contents API response for `path`, or null for
// anything that is not a whole, readable UTF-8 file at exactly that path
// (a directory, symlink or submodule, a file over the API's size limit, a
// size mismatch, invalid UTF-8 or a NUL byte). A byte-order mark is kept.
function decodeContent(data, path) {
  if (!isPlainObject(data) || data.type !== 'file' || data.path !== path || data.encoding !== 'base64') return null;
  if (typeof data.content !== 'string' || !/^[A-Za-z0-9+/=\s]*$/.test(data.content) || !Number.isInteger(data.size)) return null;
  const bytes = Buffer.from(data.content, 'base64');
  if (bytes.length !== data.size || bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}

// list: the embedded approved list. contents: Map path → { head, base }, the
// decoded text at the head and base SHAs (null where a read failed).
// Returns { ok: true, reasons } only when every changed file is an approved copy.
function approvedCopy({ list, files, contents }) {
  const no = { ok: false };
  try {
    const plan = approvedCopyPlan(list, files);
    if (!plan || !(contents instanceof Map)) return no;
    for (const { path, kind, entry } of plan) {
      const { head, base } = contents.get(path) || {};
      if (typeof head !== 'string') return no;
      if (kind === 'file') { if (!entry.sha256.includes(copyHash(head))) return no; continue; }
      if (typeof base !== 'string') return no;
      const h = blockOf(head, entry);
      const b = blockOf(base, entry);
      // Outside the block, byte-identical to the base (no newline normalisation).
      if (!h || !b || h.before !== b.before || h.after !== b.after) return no;
      if (!entry.sha256.includes(copyHash(h.block))) return no;
    }
    return { ok: true, reasons: plan.map((p) => `approved copy of ${p.path}`) };
  } catch { return no; }
}

// commitAuthors: per commit on the PR, its author's login if GitHub made and signed
// it, else ''. The Dependabot path needs a complete list, all Dependabot's.
// approvedCopies / copyContents: see approvedCopy above (absent: no approved copies).
// manifestContents: see agentSafe (absent: every package.json is a dependency change).
// fixedListIssue: see fixedListMark (absent: no linked issue).
function classify({ author, title, labels, files, commitAuthors = [], headRef, policy, issue, approvedCopies, copyContents, manifestContents, fixedListIssue }) {
  // The fixed list on the linked issue (issue #43) comes first: nothing below can pass a marked PR without the owner.
  const mark = fixedListMark(fixedListIssue);
  if (mark.marked) return { risk: 'normal', reasons: [mark.why], agentWhy: mark.why };
  const copy = approvedCopy({ list: approvedCopies, files, contents: copyContents });
  if (copy.ok) return { risk: 'low', reasons: copy.reasons, agentWhy: null };
  const protectedPaths = files.flatMap(pathsOf).filter(isProtected);
  if (protectedPaths.length) { const reasons = protectedPaths.map((n) => `protected path ${n}`); return { risk: 'normal', reasons, agentWhy: reasons[0] }; }
  if (author === 'dependabot[bot]') {
    const onlyDependabot = commitAuthors.length > 0 && commitAuthors.length < PR_COMMITS_LIMIT && commitAuthors.every((a) => a === 'dependabot[bot]');
    const onlyManifests = files.every((f) => isDependencyFile(f.filename));
    return isPatchBump(title) && onlyDependabot && onlyManifests
      ? { risk: 'low', reasons: ['dependency patch bump (Dependabot commits, manifests only)'], agentWhy: null }
      : { risk: 'normal', reasons: ['dependency change that is not a pure Dependabot patch bump'], agentWhy: 'dependency change that is not a pure Dependabot patch bump' };
  }
  // `.ops.yml` lists (issue #26), checked on both paths of a rename. A
  // pivotal_paths file is risk:normal whatever its type, and whatever
  // pivotal_spec_check says (decision 0026; issue #43); a sensitive_paths file,
  // and a checklist, spec or look file, is never risk:low and falls to
  // risk:checked or risk:normal below.
  const names = files.flatMap(pathsOf);
  const pivotal = names.filter((n) => matchesAny(n, policy?.pivotal || [])).map((n) => `pivotal path ${n}`);
  if (pivotal.length) return { risk: 'normal', reasons: pivotal, agentWhy: pivotal[0] };
  const sensitive = names.filter((n) => matchesAny(n, policy?.sensitive || [])).map((n) => `sensitive path ${n}`);
  const records = names.filter(isRecord).map(recordWhy);
  if (labels.includes('type:dead-code')) {
    const onlyDeletes = files.every((f) => f.status !== 'removed' && f.additions === 0);
    if (!onlyDeletes) return { risk: 'normal', reasons: ['dead-code PR adds lines or deletes whole files'], agentWhy: 'dead-code PR adds lines or deletes whole files' };
    if (!sensitive.length && !pivotal.length && !records.length) return { risk: 'low', reasons: ['dead-code removal: deletions only, no files removed'], agentWhy: null };
  }
  // A renamed file is low risk only if its old path would be too (src/x.ts → docs/x.md is not docs).
  const results = files.flatMap((f) => (pathsOf(f).length > 1 ? [classifyFile(f), classifyFile({ ...f, filename: f.previous_filename })] : [classifyFile(f)]));
  const blockers = results.filter((r) => !r.low).map((r) => r.why);
  if (!blockers.length && !sensitive.length && !pivotal.length && !records.length) return { risk: 'low', reasons: [...new Set(results.map((r) => r.why))], agentWhy: null };
  const safe = agentSafe({ headRef, files, policy, issue, manifestContents });
  if (safe.ok) return { risk: 'agent', reasons: [safe.why], agentWhy: null };
  // risk:checked: reasons are the rules that put it there, all from the allowlist.
  if (checkedTier(safe, policy)) return { risk: 'checked', reasons: [...new Set(safe.reasons.map((r) => r.why))], agentWhy: safe.why };
  return { risk: 'normal', reasons: [...new Set([...blockers, ...pivotal, ...sensitive, safe.why])], agentWhy: safe.why };
}

// Structured verdicts bound to a commit:
//  - Codex: <!-- codex-review-state:v1 {"code_review":{"commit_sha","status","has_unresolved_findings"}} -->
//  - Claude reviewer: <!-- review-verdict:v1 {"commit_sha":"…","result":"clear"|"blocking"} -->
const CODEX_STATE = /<!--\s*codex-review-state:v1\s*(\{[\s\S]*?\})\s*-->/;
const VERDICT = /<!--\s*review-verdict:v1\s*(\{[\s\S]*?\})\s*-->/;
const parse = (re, body) => { const m = re.exec(body || ''); if (!m) return null; try { return JSON.parse(m[1]); } catch { return null; } };

// Returns 'clear' | 'blocking' | 'pending' | null (no verdict for this head).
function verdictFor(item, headSha) {
  if (!VERDICT_BOTS.has(item.author)) return null;
  const codex = item.author === CODEX_BOT ? parse(CODEX_STATE, item.body)?.code_review : null;
  if (codex) {
    if (codex.commit_sha !== headSha) return null;
    if (codex.has_unresolved_findings === true) return 'blocking';
    if (/^(completed|succeeded|success)$/i.test(codex.status || '') && codex.has_unresolved_findings === false) return 'clear';
    return 'pending';
  }
  const v = parse(VERDICT, item.body);
  if (!v || v.commit_sha !== headSha) return null;
  if (v.result === 'blocking') return 'blocking';
  if (v.result === 'clear') return 'clear';
  return 'pending';
}

// Answered findings (issue #14). Codex's `has_unresolved_findings` stays true
// until a person resolves each thread, even when every finding was fixed and
// answered. `answered` replaces `blocking` only when Codex's own completed
// state for the head is the sole reason to block, and every Codex finding
// thread is answered by the owner's account with nothing raised on the head.
// The owner's account is also the agents' identity (decision 0003), so a reply
// proves nothing by itself: `answered` never passes a PR on its own. decide()
// treats it as blocking for risk:low and risk:agent, and for risk:normal it
// still needs human-approved on this commit.
//
// Line comments are the feedback items that carry a numeric `id` (only review
// comments do), with `inReplyToId`, `originalCommitId` and `createdAt`.
// Every thread a Codex comment appears in counts as a finding thread, whatever
// its priority badge (Codex's flag counts P2/P3 threads too), and must:
// start with a Codex comment; have no Codex comment first raised on the head
// commit; and have a comment by the owner's account created after the thread's
// last Codex comment. Anything unreadable (unknown parent, missing time or
// commit) fails closed, so the gate stays red.
//
// coveredUntil (issue #21, ms): set only by decide() when a `none-stand` ruling
// for the head covers the findings (rulingCovers). A Codex comment or badge
// review raised on the head commit is then tolerated if it was created before
// that time; every other rule above still applies.
const ANY_PRIORITY = /(badge\/P\d-|\bP\d\s*Badge)/i;
const COMPLETED = /^(completed|succeeded|success)$/i;
const timeOf = (t) => Date.parse(t || '');
function codexFindingsAnswered({ feedback, headSha, owner, coveredUntil }) {
  if (!owner) return false;
  const covered = (x) => Number.isFinite(coveredUntil) && timeOf(x.createdAt) < coveredUntil;
  // A Codex review submitted on the head that carries a finding badge in its body.
  if (feedback.some((x) => x.author === CODEX_BOT && !Number.isInteger(x.id) && x.commitId === headSha && ANY_PRIORITY.test(x.body || '') && !covered(x))) return false;
  const lines = feedback.filter((x) => Number.isInteger(x.id));
  const byId = new Map(lines.map((x) => [x.id, x]));
  const rootOf = (x) => {
    const seen = new Set();
    let r = x;
    while (r.inReplyToId != null) {
      if (seen.has(r.id)) return null;
      seen.add(r.id);
      r = byId.get(r.inReplyToId);
      if (!r) return null;
    }
    return r;
  };
  const threads = new Map();
  for (const x of lines) {
    const root = rootOf(x);
    if (!root) { if (x.author === CODEX_BOT) return false; continue; }
    if (!threads.has(root.id)) threads.set(root.id, { root, comments: [] });
    threads.get(root.id).comments.push(x);
  }
  let count = 0;
  for (const { root, comments } of threads.values()) {
    const fromCodex = comments.filter((x) => x.author === CODEX_BOT);
    if (!fromCodex.length) continue;
    if (root.author !== CODEX_BOT) return false;
    if (fromCodex.some((x) => !x.originalCommitId || (x.originalCommitId === headSha && !covered(x)))) return false;
    const lastCodex = Math.max(...fromCodex.map((x) => timeOf(x.createdAt)));
    if (!Number.isFinite(lastCodex)) return false;
    if (!comments.some((x) => x !== root && x.author === owner && timeOf(x.createdAt) > lastCodex)) return false;
    count++;
  }
  return count > 0;
}

// The only verdict for the head that blocks is a completed Codex state; every
// other verdict for the head is clear (no pending Codex state, no other block).
function onlyCodexStateBlocks(primary, headSha) {
  let codexBlocks = false;
  for (const x of primary) {
    const v = verdictFor(x, headSha);
    if (!v) continue;
    if (v === 'pending') return false;
    const state = x.author === CODEX_BOT ? parse(CODEX_STATE, x.body)?.code_review : null;
    if (!state) { if (v !== 'clear') return false; continue; }
    if (!COMPLETED.test(state.status || '')) return false;
    if (v === 'blocking') codexBlocks = true;
  }
  return codexBlocks;
}

// Codex could not review the head (issue #52): its own state for the head is `failed` and it raised nothing on that
// commit. Codex writes has_unresolved_findings: true into a failed state although it read nothing (every one of the 9
// limit cases on record), so the flag says nothing there. A Codex review of the head, or a line comment first made on
// it, means Codex did read this commit: then the state is judged as before.
const codexStateOf = (x) => (x.author === CODEX_BOT ? parse(CODEX_STATE, x.body)?.code_review : null);
function codexFailedOn({ feedback, headSha }) {
  const states = (feedback || []).map(codexStateOf).filter((s) => s && s.commit_sha === headSha);
  if (!headSha || !states.length || !states.every((s) => /^failed$/i.test(s.status || ''))) return false;
  return !feedback.some((x) => x.author === CODEX_BOT && x.kind !== 'comment'
    && (Number.isInteger(x.id) ? x.originalCommitId === headSha : !!x.commitId && x.commitId === headSha));
}

// feedback: comments and reviews ({ author, body, commitId? }). Review and
// line comments carry commitId; a P0/P1 finding from a reviewer bot on the
// head commit blocks even if a summary says otherwise. Line comments also
// carry id, inReplyToId, originalCommitId and createdAt (see above).
// Returns 'blocking' | 'answered' | 'missing' | 'clear'.
function reviewState({ labels, feedback, headSha, headRef, owner, coveredUntil }) {
  if (labels.includes('review:blocking')) return 'blocking';
  // On a Codex-written PR the primary review must be Codex's own; a Claude
  // verdict is the separate second review (secondReview), never both.
  const codexPr = /^codex\//.test(headRef || '');
  // Codex's summary tracks whether its findings are resolved, so it is
  // authoritative for Codex; raw P0/P1 line findings only count for others.
  const findings = feedback.filter((x) => VERDICT_BOTS.has(x.author) && x.author !== CODEX_BOT && x.commitId === headSha && BLOCKING_FINDING.test(x.body || ''));
  // On a Codex PR, Claude's verdicts and findings belong to secondReview only,
  // so overriding or clearing them can never stand in for Codex's own review.
  const primary = codexPr ? feedback.filter((x) => x.author === CODEX_BOT) : feedback;
  // A failed Codex review is no verdict: it neither blocks nor clears, and nothing else clears past it here.
  const failed = codexFailedOn({ feedback, headSha });
  const verdicts = primary.map((x) => (failed && codexStateOf(x)?.commit_sha === headSha ? 'pending' : verdictFor(x, headSha))).filter(Boolean);
  const otherFindings = !codexPr && findings.length > 0;
  if (otherFindings || verdicts.includes('blocking')) {
    const answered = !otherFindings && onlyCodexStateBlocks(primary, headSha) && codexFindingsAnswered({ feedback, headSha, owner, coveredUntil });
    return answered ? 'answered' : 'blocking';
  }
  if (verdicts.includes('pending')) return 'missing';
  return verdicts.includes('clear') ? 'clear' : 'missing';
}

// Second review for Codex-written PRs (portfolio-ops decision 0006). Codex
// reviews every PR, so a `codex/` PR also needs a Claude review-verdict for its
// head commit. Claude review sessions post through the owner's account, so a
// verdict from the owner counts here (and only here) as well as one from
// claude[bot]. Forging it can only reduce a Codex PR to Codex-only review (the
// position before this rule); Codex's own clean review is still required, and
// owner-account verdicts never count for any other PR.
function secondReview({ headRef, feedback, headSha, owner }) {
  if (!/^codex\//.test(headRef || '')) return 'not-needed';
  const results = feedback
    .filter((x) => x.author === 'claude[bot]' || (owner && x.author === owner))
    .map((x) => parse(VERDICT, x.body))
    .filter((v) => v && v.commit_sha === headSha)
    .map((v) => v.result);
  // claude[bot] P0/P1 line findings on the head commit block here too.
  const findings = feedback.some((x) => x.author === 'claude[bot]' && x.commitId === headSha && BLOCKING_FINDING.test(x.body || ''));
  if (findings || results.includes('blocking')) return 'blocking';
  return results.includes('clear') ? 'clear' : 'missing';
}

// Check and ruling verdicts (issue #21; the owner's decision, option 1):
//  - <!-- check-verdict:v1 {"commit_sha":"…","result":"pass"|"fail"|"unclear"} -->
//  - <!-- ruling-verdict:v1 {"commit_sha":"…","result":"none-stand"|"stands"|"unclear"} -->
// For these two markers only, a verdict from the owner's account counts, as
// well as one from github-actions[bot]. The owner's account is also the agents'
// identity, so an agent could write its own pass: that proof is kept outside
// the gate, by an audit of each such merge (residual risk, see the README).
// review-verdict is unchanged: owner-account verdicts never count there except
// for the existing Codex second review (secondReview).
//
// A marker counts only in a PR conversation comment (kind 'comment') by one of
// those two accounts, bound to the head commit, and only on the comment's first
// line (markerLine). JSON that does not parse, is not an object, or has no
// string commit_sha counts as none. A result outside the listed values counts
// as `unclear`.
const VERDICT_MARKERS = {
  check: { name: 'check-verdict:v1', re: /<!--\s*check-verdict:v1\s*(\{[\s\S]*?\})\s*-->/, line: /^ {0,3}<!--[ \t]*check-verdict:v1[ \t]*\{[^{}]*\}[ \t]*-->[ \t]*$/, results: ['pass', 'fail', 'unclear'] },
  // The stand-in review (headReview, below). Its name ends in `review-verdict:v1` so that the callers already in the app
  // repos, which wake the gate for a comment containing that text, wake it for this one too. VERDICT never matches it.
  standin: { name: 'standin-review-verdict:v1', re: /<!--\s*standin-review-verdict:v1\s*(\{[\s\S]*?\})\s*-->/, line: /^ {0,3}<!--[ \t]*standin-review-verdict:v1[ \t]*\{[^{}]*\}[ \t]*-->[ \t]*$/, results: ['clear', 'blocking'] },
  ruling: { name: 'ruling-verdict:v1', re: /<!--\s*ruling-verdict:v1\s*(\{[\s\S]*?\})\s*-->/, line: /^ {0,3}<!--[ \t]*ruling-verdict:v1[ \t]*\{[^{}]*\}[ \t]*-->[ \t]*$/, results: ['none-stand', 'stands', 'unclear'] },
};
// The marker line of `spec` in a comment, or null. Positional, so no Markdown
// parsing is needed: the marker counts only as the comment's FIRST line (after a
// leading byte-order mark), alone: at most three spaces, the one HTML comment
// holding the marker name and its JSON, then only spaces or tabs. Nothing can
// open before the first line, so no list, fence, quote, code span or HTML
// comment can enclose it. The marker name must also occur nowhere else in the
// comment, and the line must hold exactly one `<!--` and one `-->` (so the JSON
// has no `-->` inside it).
function markerLine(body, spec) {
  const text = String(body || '').replace(/^\uFEFF/, '');
  if (occurrences(text, spec.name) !== 1) return null;
  const first = text.split(/\r\n|\r|\n/, 1)[0];
  if (!spec.line.test(first) || occurrences(first, '<!--') !== 1 || occurrences(first, '-->') !== 1) return null;
  return first;
}
// Every counted marker of `kind` for the head: [{ result, at }] (at in ms, NaN if unknown).
function verdictMarkers({ feedback, headSha, owner }, kind) {
  const spec = VERDICT_MARKERS[kind];
  if (typeof headSha !== 'string' || !headSha) return [];
  const found = [];
  for (const x of feedback || []) {
    if (x?.kind !== 'comment') continue;
    if (x.author !== ACTIONS_BOT && !(owner && x.author === owner)) continue;
    const line = markerLine(x.body, spec);
    if (!line) continue;
    const v = parse(spec.re, line);
    if (!isPlainObject(v) || typeof v.commit_sha !== 'string' || v.commit_sha !== headSha) continue;
    found.push({ result: spec.results.includes(v.result) ? v.result : 'unclear', at: timeOf(x.updatedAt || x.createdAt) });
  }
  return found;
}
// The newest counted verdict, or null. Verdicts that all agree need no times;
// otherwise a verdict with no readable time, or two different results at the
// newest time, make the answer `unclear`.
function newestVerdict(found) {
  if (!found.length) return null;
  const at = Math.max(...found.map((v) => v.at));
  if (new Set(found.map((v) => v.result)).size === 1) return { result: found[0].result, at };
  if (!Number.isFinite(at)) return { result: 'unclear', at: NaN };
  const top = new Set(found.filter((v) => v.at === at).map((v) => v.result));
  return { result: top.size === 1 ? [...top][0] : 'unclear', at };
}
// 'pass' | 'fail' | 'unclear' | null (no check of this commit yet).
const checkVerdict = (input) => newestVerdict(verdictMarkers(input, 'check'))?.result ?? null;
// { result: 'none-stand' | 'stands' | 'unclear', at } or null. `stands` for the
// head is a failure until a new commit: a later ruling for the same commit
// does not replace it.
function rulingVerdict(input) {
  const found = verdictMarkers(input, 'ruling');
  if (found.some((v) => v.result === 'stands')) return { result: 'stands', at: NaN };
  return newestVerdict(found);
}
// A ruling covers the Codex findings only when it was written after every Codex
// line comment on the PR (any thread, any commit) and every Codex review of the
// head commit that carries a finding badge. A comment with no readable time is
// never covered. Other reviewers' findings are never covered by a ruling.
function rulingCovers({ feedback, headSha }, at) {
  if (!Number.isFinite(at)) return false;
  return (feedback || []).filter((x) => x.author === CODEX_BOT && (Number.isInteger(x.id) || (x.commitId === headSha && ANY_PRIORITY.test(x.body || ''))))
    .every((x) => timeOf(x.createdAt) < at);
}

// A Claude review stands in while Codex is out of its allowance (portfolio-ops decision 0033; issue #52).
// OFF SWITCH: false here makes no stand-in review count, for every repo, from the next gate run on.
const STANDIN_REVIEWS = true;
// No stand-in counts in these repositories: the dispatcher starts none there and no audit reads their merges, so one found
// there was written by nobody it can name. A run that does not know its repository counts none either.
const NO_STANDIN_REPOS = new Set(['portfolio-gate']);
const standinRepo = (repo) => typeof repo === 'string' && repo !== '' && !NO_STANDIN_REPOS.has(repo.toLowerCase());
const CODEX_LIMIT = 'You have reached your Codex usage limits for code reviews.';
const STANDIN_NOTE = 'Claude review stood in for Codex';
const CODEX_OUT_NOTE = 'Codex says its usage limit is reached';

// When Codex said it is out, for this head (ms), or null. Both parts are Codex's own and no agent can write them: its
// state for exactly this commit is `failed` (codexFailedOn), and its limit comment was made after the head arrived.
// "Arrived" is the time approvals are held to (ownerLabelled): the first pr-gate run GitHub recorded for this PR and
// commit, or the latest force push. Never the commit's own date, which its author writes. The first such comment counts.
// An edited one never does: the owner's account, which agents use, can edit another account's comment, and the edit time
// is what shows it (Codex posts this comment once and does not edit it).
function codexOutAt({ feedback, headSha, headAdoptedAt, forcePushTimes = [] }) {
  if (!headAdoptedAt || !codexFailedOn({ feedback, headSha })) return null;
  const arrived = Math.max(...[headAdoptedAt, ...forcePushTimes].map(timeOf));
  if (!Number.isFinite(arrived)) return null;
  const said = feedback.filter((x) => x.kind === 'comment' && x.author === CODEX_BOT && String(x.body || '').startsWith(CODEX_LIMIT) && x.updatedAt === x.createdAt)
    .map((x) => timeOf(x.createdAt)).filter((t) => t > arrived);
  return said.length ? Math.min(...said) : null;
}

// The review step: { state, out, stoodIn }. `state` is reviewState's answer, except where it is `missing`, the branch is
// claude/, the repository takes stand-ins, and Codex is out for this head: then the stand-in reviews of exactly this commit
// decide. So a Codex state that is running or completed, review:blocking and other reviewers' findings all come first.
// - Any `blocking` one holds until a new commit, Codex's own review of this one, or the owner's review:override, as for a
//   codex/ PR (secondReview): two sessions can review one commit, and a later `clear` does not answer what the other found.
// - Otherwise the newest one written after Codex said it is out has to be `clear`.
// The stand-in comes from the owner's account, like a check verdict, so an agent could write its own: see the README.
// Findings Codex raised on earlier commits are not the stand-in's to clear: Codex would have read them again. With threads
// there the state is `answered` (a ruling or the owner; decide() makes risk:low and risk:agent wait for Codex) or, when not
// all are answered, `blocking`. A finding that is only in the text of a Codex review or comment (a file outside the diff,
// say) has no thread, so nothing can answer it and no fix session would find it: the PR waits for Codex as if there were no
// stand-in, whatever the threads say. The owner's review:override still passes it.
function headReview(input, { standins = STANDIN_REVIEWS } = {}) {
  const state = reviewState(input);
  const at = codexOutAt(input);
  const out = at !== null;
  const waits = { state, out, stoodIn: false };
  if (!standins || !out || state !== 'missing' || !/^claude\//.test(input.headRef || '') || !standinRepo(input.repo)) return waits;
  if (input.feedback.some((x) => x.author !== CODEX_BOT && verdictFor(x, input.headSha) === 'pending')) return waits;
  const said = verdictMarkers(input, 'standin');
  if (said.some((v) => v.result === 'blocking')) return { state: 'blocking', out, stoodIn: true };
  if (newestVerdict(said.filter((v) => v.at > at))?.result !== 'clear') return waits;
  const codex = input.feedback.filter((x) => x.author === CODEX_BOT);
  const inThreads = codex.some((x) => Number.isInteger(x.id));
  const inText = codex.some((x) => !Number.isInteger(x.id) && ANY_PRIORITY.test(x.body || ''));
  if (inText) return waits;
  return { state: !inThreads ? 'clear' : codexFindingsAnswered(input) ? 'answered' : 'blocking', out, stoodIn: true };
}

// Approval: the latest `labeled` event for human-approved must be by the
// owner, done directly (not via a GitHub App such as an agent), and later than
// both (a) when THIS PR adopted its head commit, i.e. the earliest pr-gate run
// GitHub recorded for this PR and head SHA (run records can't be forged, and
// unlike commit statuses they are tied to the PR), and (b) the latest force
// push. Any new push needs a new approval (except an update from the base
// branch that leaves the PR's own diff unchanged: carriedApproval, below);
// re-adding the label after a force push restores it.
function ownerLabelled(name, { labels, labelEvents, owner, headAdoptedAt, forcePushTimes = [] }) {
  if (!labels.includes(name) || !headAdoptedAt) return false;
  const threshold = [headAdoptedAt, ...forcePushTimes].sort().at(-1);
  const last = labelEvents.filter((e) => e.event === 'labeled' && e.label === name).at(-1);
  return !!last && last.actor === owner && !last.viaApp && last.at > threshold;
}
const humanApproved = (input) => ownerLabelled('human-approved', input);
// Reviewers can be wrong. The owner can overrule blocking findings for the
// current commit with `review:override`, under the same rules as approval.
// It does not replace approval for risk:normal PRs.
const reviewOverridden = (input) => ownerLabelled('review:override', input);

// An approval survives an update from the base branch (portfolio-ops decision 0026, Part 3, S2;
// issue #41). When the head changed after the approval only by merges of the base branch, and the
// pull request's own diff is byte-identical, the approval given at the earlier head A stands. The
// workflow (gate.template.yml) reads the evidence; these functions decide. Every rule fails closed:
// a failed read, a missing piece or any doubt keeps "approval predates this commit". Only
// human-approved is carried, never review:override.
const isSha = (s) => typeof s === 'string' && /^[0-9a-f]{40,64}$/.test(s);
const MAX_UPDATES = 10; // merges walked back from the head
const UNREADABLE = 'unreadable'; // an adoption read that failed (not the same as "no run")
const PR_COMMITS_LIMIT = 250; // pulls.listCommits returns at most 250 commits: a full list may be cut off
const COMPARE_FILES_LIMIT = 300; // a compare lists at most 300 files: a full list may be cut off

// The owner's approval: the last `labeled` human-approved event, by the owner directly (not via an
// app), with a readable time, while the label is on the PR. null otherwise.
function approvalEvent({ labels, labelEvents, owner }) {
  if (!(labels || []).includes('human-approved')) return null;
  const last = (labelEvents || []).filter((e) => e.event === 'labeled' && e.label === 'human-approved').at(-1);
  return last && last.actor === owner && !last.viaApp && Number.isFinite(timeOf(last.at)) ? last : null;
}

// The updates from the head back, nearest first: [{ sha, first, other }]. Each is a commit of this PR
// with exactly two parents: the first a commit of this PR (the branch side), the other not one (it
// must come from the base; the workflow proves it is on the base branch). The walk follows first
// parents and stops at the first commit that is not such a merge, or after MAX_UPDATES. A head that
// is not a SHA, or a commit list that may be cut off, gives none. `commits`: [{ sha, parents: [sha] }].
function updateChain({ headSha, commits }) {
  if (!isSha(headSha) || !Array.isArray(commits) || commits.length >= PR_COMMITS_LIMIT) return [];
  const bySha = new Map(commits.map((c) => [c?.sha, c]));
  const chain = [];
  let cur = headSha;
  while (chain.length < MAX_UPDATES) {
    const p = bySha.get(cur)?.parents;
    if (!Array.isArray(p) || p.length !== 2 || !p.every(isSha) || !bySha.has(p[0]) || bySha.has(p[1])) break;
    chain.push({ sha: cur, first: p[0], other: p[1] });
    cur = p[0];
  }
  return chain;
}

// The earlier head the approval was given at: the nearest first parent in the chain that this PR
// adopted (its earliest pr-gate run, as for headAdoptedAt) before the approval. `adoptions`: Map of
// SHA -> adoption time (null or absent: no run of this PR on it). A failed read (the workflow stores
// UNREADABLE) or any unreadable time stops the search: no candidate. A nearer head skipped here is
// still held to the same diff (carriedApproval checks every head from the head back to `from`).
// Returns { index, from, adoptedAt } (index: the last merge between it and the head) or null.
function carryCandidate({ chain, adoptions, approvedAt }) {
  const at = timeOf(approvedAt);
  if (!Number.isFinite(at)) return null;
  for (let i = 0; i < (chain || []).length; i++) {
    const a = adoptions?.get(chain[i].first);
    if (a === undefined || a === null) continue;
    const t = timeOf(a);
    if (!Number.isFinite(t)) return null;
    if (t < at) return { index: i, from: chain[i].first, adoptedAt: a };
  }
  return null;
}

// A pull request's own diff from a compare (merge base ... commit), for an exact comparison: per
// file, sorted by name, [filename, previous filename, status, patch]. null when it may be incomplete:
// no file list, COMPARE_FILES_LIMIT files or more, a file with no patch (binary, too large, mode
// only) unless it is a rename with no change at all, or a patch whose +/- lines do not add up to the
// file's additions and deletions (a cut patch).
function patchDiff(data) {
  const files = data?.files;
  if (!Array.isArray(files) || files.length >= COMPARE_FILES_LIMIT) return null;
  const out = [];
  for (const f of files) {
    if (typeof f?.filename !== 'string' || typeof f.status !== 'string') return null;
    const pureRename = f.status === 'renamed' && f.changes === 0 && f.additions === 0 && f.deletions === 0 && !f.patch;
    if (!pureRename) {
      if (typeof f.patch !== 'string' || !f.patch) return null;
      const lines = f.patch.split('\n');
      if (lines.filter((l) => l.startsWith('+')).length !== f.additions || lines.filter((l) => l.startsWith('-')).length !== f.deletions) return null;
    }
    out.push([f.filename, f.previous_filename ?? null, f.status, pureRename ? '' : f.patch]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// The file headers of a raw diff (compare with the `diff` media type): per file, its `diff --git`
// line and the lines before its first hunk (modes: old/new mode, new/deleted file mode, the mode on
// the index line; renames; similarity), with the blob SHAs taken off the index line (they change when
// the base changed the same file elsewhere). The compare's JSON patches carry no file mode, so this is
// what proves a mode change (+x) or a regular file swapped for a symlink (mode 120000). null when it
// may be incomplete or says less than it should: no text, a binary file, or a number of files other
// than `nFiles` (the JSON compare's count: a raw diff cut at a file boundary shows here).
function diffHeaders(raw, nFiles) {
  if (typeof raw !== 'string' || !raw) return null;
  const out = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) { cur = { lines: [line], open: true }; out.push(cur); continue; }
    if (/^(Binary files |GIT binary patch)/.test(line)) return null;
    if (!cur || !cur.open) continue;
    if (line.startsWith('@@') || line.startsWith('--- ') || line.startsWith('+++ ')) { cur.open = false; continue; }
    cur.lines.push(line.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/, 'index'));
  }
  return out.length === nFiles ? out.map((h) => h.lines.join('\n')) : null;
}
// One head's diff for the exact comparison: the JSON compare's patches and the raw diff's file
// headers, or null if either may be incomplete.
function headDiff(data, raw) {
  const files = patchDiff(data);
  const headers = files ? diffHeaders(raw, files.length) : null;
  return files && headers ? { files, headers } : null;
}

// Does the approval given at an earlier head carry to this head? `input.carry`, read by the workflow:
// { from, adoptedAt, approvedAt, merges: [{ sha, first, other, otherOnBase }], diffs, baseRef }.
// `diffs`: headDiff at every head from the head back to `from` (merges[0].sha ... merges[n-1].sha,
// then from), each against the base branch tip. Only when the approval is not already valid for the
// head, and all of these hold:
// (a) the owner's direct approval is later than `from` was adopted, and no force push and no change
//     of the base branch (`baseRefChangedTimes`) came after that;
// (b) the merges run unbroken from the head back to `from`, and each one's other parent is on the
//     base branch (otherOnBase: the workflow's compare said so);
// (c) the PR's own diff, file modes included, is identical at every one of those heads, so whichever
//     of them the owner was looking at, he approved this diff.
// Returns { from, baseRef } or null.
function carriedApproval(input) {
  const c = input.carry;
  if (!c || humanApproved(input)) return null;
  const ev = approvalEvent(input);
  if (!ev || ev.at !== c.approvedAt || !isSha(c.from) || typeof c.baseRef !== 'string' || !c.baseRef) return null;
  const adopted = timeOf(c.adoptedAt);
  if (!Number.isFinite(adopted) || !(adopted < timeOf(ev.at))) return null;
  const before = (times) => (times || []).every((t) => Number.isFinite(timeOf(t)) && timeOf(t) < adopted);
  if (!before(input.forcePushTimes) || !before(input.baseRefChangedTimes)) return null;
  const m = c.merges;
  if (!Array.isArray(m) || !m.length || m.length > MAX_UPDATES || m[0]?.sha !== input.headSha || m.at(-1)?.first !== c.from) return null;
  for (let i = 0; i < m.length; i++) {
    if (![m[i].sha, m[i].first, m[i].other].every(isSha) || m[i].otherOnBase !== true) return null;
    if (i + 1 < m.length && m[i].first !== m[i + 1].sha) return null;
  }
  const d = c.diffs;
  if (!Array.isArray(d) || d.length !== m.length + 1 || !d.every((x) => x && JSON.stringify(x) === JSON.stringify(d[0]))) return null;
  return { from: c.from, baseRef: c.baseRef };
}
// The status reason for a carried approval.
const carriedNote = (carried) => `approved at ${carried.from.slice(0, 7)}, since then only updates from ${carried.baseRef}`;

// A change of the vision that the owner saved in his dashboard (portfolio-ops decision 0030, answer a; issue #54). Its site
// signs what the change does to the two files, once it has checked his sign-in, and the commit's message has the signature.
// A PR that is exactly what he saved needs no human-approved: he typed and saved it himself. Only that site has the private
// half of the key. Here are the public halves, each 64 hex digits.
// OFF SWITCH: an empty list. Then no PR passes this way, and nothing more is read.
const EDIT_KEYS = ['a1fe5c6fa26d1c20f27e1bfe84abd9fb6b91a540fa1538ca8b10e8f7b3b99373'];
const VISION_FILES = ['docs/vision.json', 'docs/vision.md'];
// The branch the Mac puts such a change on: VISION.BRANCH in portfolio-ops, lib/edit-lanes.js.
const VISION_BRANCH = /^vision-edit\/(?=.{8,60}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
// v1 <time> <SHA-256 of the two files before> <and after> <Ed25519 signature>
const SIGNED = /^Dashboard signature: v1 (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) ([0-9a-f]{64} [0-9a-f]{64}) ([0-9a-f]{64} [0-9a-f]{64}) ([0-9a-f]{128})$/;
const signedLines = (messages) => messages.flatMap((m) => String(m || '').split('\n')).filter((l) => l.startsWith('Dashboard signature:'));

// The fingerprints of the two files at one commit (GraphQL's tree entries), or null. Only an ordinary file whose text gives
// git's own id counts: never a link, or a text that was cut off.
function visionPrint(files) {
  const hash = (kind, text) => require('node:crypto').createHash(kind).update(text).digest('hex');
  const prints = [files?.json, files?.md].map((f) => {
    const text = f?.object?.text;
    return f?.mode === 0o100644 && typeof text === 'string' && hash('sha1', `blob ${Buffer.byteLength(text)}\0${text}`) === f.oid ? hash('sha256', text) : null;
  });
  return prints.includes(null) ? null : prints.join(' ');
}

// signed: { lines, baseRef, defaultBranch, headRepo, now, at }. at: the two files at the default branch's tip, where the PR
// branched off and at the head ({ tip, fork, head }), or null when not read. headRepo: the full name of the repo the PR's
// branch is in, nothing when that is gone. owner and repo: the run's own, never the PR's.
// -> null: no such line. { ok: true, count }: the PR is exactly what he saved. { ok: false, why }: judged as without a line;
// `unread` when only the files are missing, which is when the workflow reads them.
function signedEdits({ signed, files, author, headRef, owner, repo }, keys = EDIT_KEYS) {
  if (!signed?.lines?.length) return null;
  const no = (why, more) => ({ ok: false, why, ...more });
  try {
    const { lines, now, at: read } = signed;
    if (!keys.length) return no('the gate has no key to check it with');
    // A signature can be read by all who can read the repo, so only the PR the Mac itself opens may use one.
    if (author !== owner) return no('the PR was not opened by the owner');
    if (signed.headRepo !== `${owner}/${repo}`) return no("the PR's branch is not in this repo");
    if (!VISION_BRANCH.test(headRef)) return no("the PR's branch is not one for a change saved in the dashboard");
    if (!signed.defaultBranch || signed.baseRef !== signed.defaultBranch) return no('the PR does not go into the default branch');
    if (!files.some((f) => f.filename === VISION_FILES[0]) || !files.every((f) => VISION_FILES.includes(f.filename) && f.status === 'modified' && !f.previous_filename)) return no('the PR does more than change the text of docs/vision.json and docs/vision.md');
    if (lines.length > 300) return no('there are more than 300 signatures');
    const { createPublicKey, verify } = require('node:crypto');
    const publics = keys.map((k) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(k, 'hex').toString('base64url') }, format: 'jwk' }));
    let first; let last; let time = -Infinity;
    for (const [i, line] of lines.entries()) {
      const [, at, before, after, signature] = SIGNED.exec(line) || []; const nth = `signature ${i + 1}`; const ms = timeOf(at);
      if (!Number.isFinite(ms)) return no(`${nth} is not in the dashboard's form`);
      if (ms < time) return no(`${nth} is older than the one before it`);
      // After an undo the files are what they were, so an old signature fits once more. This is what ends that.
      if (!(now - ms <= 7 * 864e5)) return no(`${nth} is more than 7 days old`);
      if (!(ms - now <= 3e5)) return no(`${nth} is of a time still to come`);
      if (i && before !== last) return no(`${nth} does not start from what the one before it left`);
      const text = Buffer.from(['portfolio-ops vision edit v1', `${owner}/${repo}`, at, ...`${before} ${after}`.split(' ')].join('\n'));
      if (!publics.some((k) => verify(null, text, k, Buffer.from(signature, 'hex')))) return no(`${nth} does not hold for this repo and a key of the gate`);
      first ??= before; last = after; time = ms;
    }
    if (!read) return no('the two files could not be read', { unread: true });
    const [tip, fork, head] = [read.tip, read.fork, read.head].map(visionPrint);
    if (!tip || !fork || !head) return no('the two files are not ordinary files, read whole');
    if (fork !== tip) return no('the vision has changed on the default branch since the PR branched off');
    if (first !== tip) return no('signature 1 does not start from the vision on the default branch');
    if (last !== head) return no('the two files are not what the last signature says');
    return { ok: true, count: lines.length };
  } catch { return no('it could not be checked'); }
}

// GitHub caps a status description at 140 characters. The fixed text is never
// cut: the reason is shortened to fit, ending with an ellipsis. A long path is
// shortened from the left so the file name survives.
const DESCRIPTION_MAX = 140;
function fitReason(why, room) {
  if (!why) return '';
  let reason = String(why).replace(/\s+/g, ' ');
  if (reason.length > room) {
    const m = /^(.*?)(\S*\/\S*)$/.exec(reason);
    if (m && room > m[1].length + 2) {
      const keep = room - m[1].length - 1; // one char for the ellipsis
      reason = m[1] + '\u2026' + m[2].slice(-keep);
    } else reason = room > 1 ? reason.slice(0, room - 1) + '\u2026' : '';
  }
  return reason;
}
// `note` (a carried approval, S2) follows the reason after "; ", and is never cut while it fits
// with the fixed text: the reason is shortened first. The reason stays first, so a reader that
// groups by the reason's start (portfolio-ops lib/approvals-week.js) still finds it.
function withReason(fixed, why, note = null) {
  const sep = ' \u2014 ';
  if (note && fixed.length + sep.length + note.length <= DESCRIPTION_MAX) {
    const tail = `; ${note}`;
    const reason = fitReason(why, DESCRIPTION_MAX - fixed.length - sep.length - tail.length);
    return reason ? `${fixed}${sep}${reason}${tail}` : `${fixed}${sep}${note}`;
  }
  if (note) return withReason(fixed, note);
  const reason = fitReason(why, DESCRIPTION_MAX - fixed.length - sep.length);
  return reason ? `${fixed}${sep}${reason}` : fixed;
}

// keys: for the tests.
function decide(input, { keys = EDIT_KEYS } = {}) {
  const { risk, reasons, agentWhy = null } = classify(input);
  // Ruling on answered findings (issue #21). A `none-stand` ruling for the head
  // that covers every Codex finding (rulingCovers) also lets findings raised on
  // the head count as answered; it settles them only for risk:normal and
  // risk:checked, the tiers where answered findings wait for human-approved.
  const ruling = rulingVerdict(input);
  const covers = ruling?.result === 'none-stand' && rulingCovers(input, ruling.at);
  const { state: raw, out: codexOut, stoodIn } = headReview(covers ? { ...input, coveredUntil: ruling.at } : input);
  // `answered` is still a block as far as review:override is concerned, and so is a failed Codex review (as before #52).
  const overridden = (raw === 'blocking' || raw === 'answered' || (raw === 'missing' && codexFailedOn(input))) && reviewOverridden(input);
  const review = overridden ? 'clear' : raw;
  const answered = review === 'answered';
  const waitsForOwner = risk === 'normal' || risk === 'checked';
  // A stand-in passed the head and every earlier Codex finding is answered: in risk:low and risk:agent only Codex can say that
  // the answers hold (no ruling, no approval), so the PR waits for it. Not a failure: there is nothing to fix.
  const waitsForCodex = answered && stoodIn && !waitsForOwner;
  const settled = answered && covers && waitsForOwner;
  // An approval of this head, or one carried from an earlier head over updates from the base (S2).
  const carried = humanApproved(input) ? null : carriedApproval(input);
  const approved = humanApproved(input) || !!carried;
  const carriedWhy = carried ? carriedNote(carried) : null;
  const second = secondReview(input);
  const check = risk === 'checked' ? checkVerdict(input) : null;
  // Every status past the review step says that a Claude review stood in, so each such merge can be found and audited.
  // The note comes first, so a carried approval's note is cut before it.
  const stood = stoodIn ? STANDIN_NOTE : null;
  const notes = (more) => [stood, more].filter(Boolean).join('; ') || null;
  // Changes the owner saved in his dashboard (signedEdits) take the place of his approval, of nothing else.
  let signed = signedEdits(input, keys);
  if (signed?.ok) {
    const why = input.draft ? 'the PR is a draft' : fixedListMark(input.fixedListIssue).marked ? 'the linked issue is marked for the fixed list'
      : ruling?.result === 'stands' ? 'a reviewer finding stands' : raw !== 'clear' || !['not-needed', 'clear'].includes(second) ? 'the review of this commit is not complete and clear' : null;
    if (why) signed = { ok: false, why };
  }
  // The rules that put the PR in risk:checked, for the status description.
  const checkedWhy = risk === 'checked' ? reasons.join('; ') : null;
  // review:override (owner, same rules as approval) also overrules a blocking Claude review.
  const overridden2 = second === 'blocking' && reviewOverridden(input);
  let state; let description;
  if (input.draft) { state = 'pending'; description = 'Draft PR'; }
  // Answered findings never let a PR merge without the owner: for risk:low and
  // risk:agent they block exactly as unresolved findings do (or wait for Codex, when it is out).
  else if (review === 'blocking' || (answered && !waitsForOwner && !waitsForCodex)) { state = 'failure'; description = withReason('Reviewer has unresolved findings on this commit (or review:blocking)', null, stood); }
  // A `stands` ruling for this commit fails it, in every tier, until a new commit.
  else if (ruling?.result === 'stands') { state = 'failure'; description = 'Ruling for this commit: a reviewer finding stands'; }
  else if (review === 'missing' || waitsForCodex) { state = 'pending'; description = withReason('Waiting for a completed review of this commit', codexOut ? CODEX_OUT_NOTE : null); }
  else if (second === 'blocking' && !overridden2) { state = 'failure'; description = 'Claude review of this Codex PR found P0/P1 issues'; }
  // The owner's own approval of this commit stands in for a missing Claude review.
  // Only a direct approval of this commit, never a carried one (S2 does not extend this).
  else if (second === 'missing' && !humanApproved(input)) { state = 'pending'; description = 'Codex PR: waiting for the Claude review of this commit'; }
  else if (risk === 'low') { state = 'success'; description = withReason(overridden ? 'risk:low; review findings overridden by owner' : 'risk:low and reviewed', null, stood); }
  else if (risk === 'agent') { state = 'success'; description = withReason(overridden ? 'risk:agent; review findings overridden by owner' : 'risk:agent (agent-safe) and reviewed', null, stood); }
  else if (risk === 'checked') {
    // human-approved on the head always passes, as for risk:normal. Otherwise the
    // review must be clean (clear, overridden by the owner, or answered findings
    // settled by a ruling) and the check of this commit must have passed.
    const C = 'risk:checked: ';
    let note = null;
    if (approved) { state = 'success'; description = C + (overridden ? 'human-approved; review findings overridden by owner' : 'human-approved and reviewed'); note = carriedWhy; }
    else if (answered && !settled) { state = 'pending'; description = C + 'waiting for human-approved — reviewer findings answered, not resolved'; }
    else if (check === 'pass') { state = 'success'; description = C + (overridden ? 'check passed; review findings overridden by owner' : settled ? 'check passed; no reviewer finding stands' : 'check passed and reviewed'); }
    else if (check === 'fail') { state = 'pending'; description = C + 'check found gaps'; }
    else if (check === 'unclear') { state = 'pending'; description = C + 'check unclear; waiting for human-approved'; }
    else { state = 'pending'; description = C + 'waiting for the check of this commit'; }
    description = withReason(description, checkedWhy, notes(note));
  }
  // Only risk:normal reaches here with `answered`; a settled ruling means the
  // PR waits for human-approved on its tier alone.
  else if (approved) { state = 'success'; description = withReason(overridden ? 'human-approved; review findings overridden by owner' : answered && !settled ? 'human-approved; reviewer findings answered, not resolved' : 'human-approved and reviewed', carried ? agentWhy : null, notes(carriedWhy)); }
  else if (signed?.ok) { state = 'success'; description = withReason("risk:normal: signed by Jordan's dashboard, and reviewed", null, stood); }
  else if (input.labels.includes('human-approved')) { state = 'pending'; description = withReason('risk:normal: approval predates this commit; remove and re-add human-approved', agentWhy, stood); }
  else if (answered && !settled) { state = 'pending'; description = withReason('risk:normal: waiting for human-approved — reviewer findings answered, not resolved', agentWhy, stood); }
  else { state = 'pending'; description = withReason('risk:normal: waiting for human-approved', agentWhy, stood); }
  return { risk, reasons, agentWhy, review, stoodIn, codexOut, secondReview: second, overridden, approved, carried, check, ruling: ruling?.result ?? null, settled, signed, state, description };
}

module.exports = { scriptsOnlyManifest, manifestReadPlan, specPathOf, specApproved, touchesPivotal, fixedListMark, fixedListItems, FIXED_LIST_BODY_MAX, needsLabelHistory, FIXED_LIST_LABEL, FIXED_LIST_LABEL_SINCE, labelledSinceCutOver, isFixedListLabel, checkVerdict, rulingVerdict, rulingCovers, markerLine, VERDICT_MARKERS, CHECKABLE_REASONS, approvedListError, approvedCopyPlan, approvedCopy, decodeContent, copyHash, ACTIONS_BOT, codexFindingsAnswered, codexFailedOn, codexOutAt, headReview, STANDIN_REVIEWS, NO_STANDIN_REPOS, CODEX_LIMIT, STANDIN_NOTE, CODEX_OUT_NOTE, secondReview, pathsOf, countTestLines, countPrTestLines, REMOVED_TEST_LINE, parseOpsPolicy, globToRegExp, linkedIssue, agentSafe, classify, classifyFile, isPatchBump, verdictFor, reviewState, humanApproved, reviewOverridden, approvalEvent, updateChain, carryCandidate, patchDiff, diffHeaders, headDiff, carriedApproval, UNREADABLE, carriedNote, EDIT_KEYS, signedLines, signedEdits, decide };
