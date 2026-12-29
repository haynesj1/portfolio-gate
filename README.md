# portfolio-gate

A merge gate for repositories where AI coding agents open pull requests. It sets one required commit status, `review-gate`, that passes only when:

1. **a reviewer bot has reviewed the current head commit** with no unresolved findings from Codex, and no unresolved P0/P1 finding from any other reviewer (Codex's review summary, or a structured verdict from a Claude reviewer); for `risk:normal` and `risk:checked` PRs, Codex findings that are all answered also count once the owner approves or a ruling says none stands (see below). While Codex itself says it is out of its allowance, a separate Claude session's review can stand in for it ([below](#while-codex-is-out-a-claude-review-can-stand-in)), and
2. the PR's tier allows it:

| Tier (label) | What puts a PR there | What passes it, once reviewed |
|---|---|---|
| `risk:low` | docs, added tests, Dependabot patch bumps, deletion-only dead-code removal, approved copies of shared files; never a PR that touches a `pivotal_paths` or `sensitive_paths` file, or a checklist, spec or look file (see below) | nothing more |
| `risk:agent` | an agent PR that meets every agent-safe rule (opt-in per repo, see below) | nothing more |
| `risk:checked` | an agent PR kept out of `risk:agent` **only** by its size, a `sensitive_paths` file, a checklist, spec or look file, a deleted file, or a removed or skipped test (see below) | a `check-verdict` of `pass` for the head commit, or `human-approved` on it |
| `risk:normal` | everything else, including any PR that touches a `pivotal_paths` file (the short list), and any PR whose linked issue is marked as an item of the fixed list (see below) | the owner's `human-approved` label on this exact commit; or, for a PR that is exactly the vision changes he saved in his dashboard, their signatures (see below) |

The `.ops.yml` lists (on the default branch) apply before `risk:low` is decided, on both the old and new path of a rename. A PR that changes any `pivotal_paths` file is `risk:normal` whatever the file type, with the reason `pivotal path <name>`. A PR that changes any `sensitive_paths` file is never `risk:low`: it is `risk:checked` or `risk:normal` by the rules below. With no `.ops.yml`, or empty lists, nothing changes. Two cases are decided before the lists are read and are unchanged: approved copies (their content is approved by hash, and every listed copy is a protected path anyway) and Dependabot patch bumps of manifests. A PR is a Dependabot bump only when every commit in it was made and signed by GitHub for Dependabot (author `dependabot[bot]`, committer `web-flow`, verified), and it has fewer than 250 commits.

## What always needs the owner: the fixed list (portfolio-ops decision 0026)

Decision 0026 replaces "a pivotal path" with a fixed list of what always needs the owner (L1 to L7: secrets and sign-ins, going live, stored data, security and privacy, money, public text in his name, the rules themselves). The gate reads it in two ways, issue #43:

- **Paths: `pivotal_paths` is the short list.** Each app's `pivotal_paths` holds the paths that carry an item of the list (sign-in, stored data, payments, deploy and release configuration, the rules). A PR that touches one (either path of a rename) is `risk:normal` with the reason `pivotal path <name>`, in every repo, whatever `pivotal_spec_check` says: the checked tier never accepts it. Screens are not on the short list: an app lists them under `sensitive_paths`, which sends an agent PR to the checked tier. An app whose `pivotal_paths` still lists screens keeps asking for them until its `.ops.yml` changes.
- **The mark on the linked issue.** For an item no path shows (public text in his name, going live), the planner marks the issue with the `pivotal` label and a body line `Fixed list: L6` (answer 6a: the label is kept, with this meaning). When a PR has a linked issue (`claude/<n>`, `codex/<n>`, else the first `Closes #n`), the gate reads it in every repo, with or without `agent_safe`, and the PR is `risk:normal`, before any other tier is decided (approved copies and Dependabot patch bumps included), when the issue:
  - carries `pivotal` now (whenever it was added), or carried it at any time from the cut-over, `2026-12-20T00:00:00Z` (`FIXED_LIST_LABEL_SINCE` in `gate/gate.js`): the gate reads the issue's event history, so taking off a label added from the cut-over on does not clear the mark. Before the cut-over the label meant "a screen the owner sees first" (decision 0017), so an issue labelled then is cleared by taking the label off. A `labeled` event with no readable time counts. The label is compared case-insensitively, now and in the history;
  - has a line `Fixed list: <ids>` naming at least one `L<n>` (`L6`, `L 6`). It is read generously: any case; after a heading, quote, list or numbered-list marker, bold, italic or inline-code marks (`` `Fixed list: L6` ``, ``Fixed list: `L6` ``), or a table cell; `Fixed-list`, or any spaces between the words; a colon, a full-width colon, or a table cell border after them. The body is read line by line, in time linear in its length (the first 1,000 characters of each line). A line inside a closed fenced code block or a closed HTML comment does not count; an unclosed one hides nothing. `Fixed list: none`, or a line naming no id, marks nothing;
  - could not be read (any error, a 404 included), or its event history could not be read, or its body is longer than 65,536 characters (GitHub's own limit for an issue body): such a body is not read, and marks.

  The status reads, for example, `risk:normal: waiting for human-approved — fixed list L6: linked issue #12`, and the job summary repeats it, or says `fixed list: none on linked issue #12`. A linked number that is a pull request is no issue. The history is read only when the issue does not already show the mark. Only the owner's `human-approved` on the head commit passes a marked PR.

Who sets it: the planner and triage add the label and the line together; anyone acting with the owner's identity can add either, which only holds more. Removing a label added from the cut-over on does not clear the mark, because its history is read; removing one added before it does (the old meaning). The line has no history: a mark carried by the line alone is cleared by editing the line away, so the planner always adds the label with it. What it relies on: the mark follows the issue the PR names, its `claude/<n>` or `codex/<n>` branch first, else the first `Closes`, `Fixes` or `Resolves #n` in its body. It binds an honest link only: any PR, an agent's included, can name another issue (an agent's branch can be cut for an unmarked issue), and a PR that names no issue is not read for a mark; and an issue that was never marked is only as good as the planner that wrote it (decision 0026, accepted risks). The caller re-runs the gate when `pivotal` is added to or removed from an issue; an edit that only adds the `Fixed list:` line is read at the next PR event.

Limits, not verified without a live run:
- **A cut-off event history.** The gate reads every page of the issue's events. If GitHub returned a history cut short, the dropped part held the only `labeled pivotal` event from the cut-over, and the label has since been removed, the mark is missed. A label on the issue is read directly. A failed read marks.
- **Renaming or deleting the `pivotal` label repo-wide may clear marks.** A label renamed away from `pivotal`, or deleted, is no longer on its issues. Its past events may show the new name or none. The marks it carried may then be lost.
- **Labels set when an issue is created.** The gate assumes GitHub records a `labeled` event for them. If it does not, and the label is later removed, the mark is missed.
- **Transferred issues.** If the linked number now redirects or errors, the read fails and the PR is marked. If GitHub returns the issue from its new repository, the mark is judged on that issue, and its history from before the transfer may be missing.

## Checklist and spec files go to the check (portfolio-ops decision 0028)

An app's checklist (`docs/features.json`) and its specs (any file under the top-level `specs/` folder) are the system's own records, so decision 0028 (Part 1, item 3) takes them off the protected paths. The protected paths are now `.github/`, `AGENTS.md`, `CLAUDE.md`, `.ops.yml`, `.claude/`, `docs/vision.md`, `docs/vision.json` and `docs/decisions/`; a PR that touches one is `risk:normal`, as before.

A PR that changes a checklist or spec file (added, modified, removed, or either path of a rename) is never `risk:low` or `risk:agent`, although `specs/` reads as a test folder and `docs/` as docs, and a dead-code label does not make it `risk:low` either. It goes where a `sensitive_paths` file goes: an agent PR is `risk:checked` with the reason `checklist or spec file <path>` (reason code `record` in `CHECKABLE_REASONS`), so the check reads the change and confirms that the checklist or spec matches what the PR built. Every other rule of the checked tier still holds, so the PR is `risk:normal` when it also touches a protected path, a `pivotal_paths` file or a dependency file, when its linked issue is marked as an item of the fixed list (`pivotal`, or a `Fixed list:` line), when it is not an agent PR, or where `.ops.yml` has no `agent_safe: true` or says `checked_tier: false`.

A spec is prose, so Markdown under the top-level `specs/` folder is not read as a test file: its lines are not counted as tests, assertions or skips, and deleting a spec is a deleted file. A `specs/` folder anywhere else is still a test folder, and other files under `specs/` keep the test rules.

### Look files too (portfolio-ops decision 0034)

A look file holds the look the owner chose for a screen in a design sitting, with its picture: any file under the top-level `docs/design/` folder. It changes only in a sitting (Part 1, item 5), so every rule above for a checklist or spec file holds for it, with the reason `look file <path>`. The check passes a change there only when it comes from a sitting and quotes his words; that rule is in the check's own instructions, not here. A look file with no queued issue behind it waits for `human-approved`.

Decision 0034 names each app's `.ops.yml` (`sensitive_paths`) for this. The gate does the same for every repository at once, so no `.ops.yml` lists `docs/design/`.

## Answered findings wait for `human-approved`

Codex reports `has_unresolved_findings: true` until a person resolves each of its threads, even when every finding was fixed and answered. The gate therefore has a review state `answered`, used in place of a block only when all of these hold:

- the only reason to block is Codex's own state for the head commit, and that state is completed (`review:blocking`, a blocking or unfinished verdict from another reviewer, or another reviewer bot's P0/P1 line finding on the head commit still blocks);
- Codex has at least one finding thread, and every thread Codex has commented in (any priority, P0 to P3 or none) starts with a Codex comment and has a later comment from the repository owner's account;
- no Codex comment in those threads was first made on the head commit, and no Codex review of the head commit carries a finding badge. A finding Codex raises or repeats on the newest commit always blocks, as does a Codex comment after the owner's last reply.

For a `risk:normal` PR, `answered` reads "risk:normal: waiting for human-approved — reviewer findings answered, not resolved", and the owner's `human-approved` on that commit passes it ("human-approved; reviewer findings answered, not resolved") without resolving each thread. Agents comment with the owner's identity, so a reply proves nothing on its own: `answered` **never applies to `risk:low` or `risk:agent`**, which fail with the unresolved-findings text exactly as before, and it never passes a PR without the owner's approval. `review:override` works as before, and on `codex/` PRs it covers Codex's review only (the Claude second review is unchanged). The gate never resolves or writes to review threads. Thread replies don't trigger the gate themselves; it recomputes on the next review result or label change, such as adding `human-approved`.

## Checked tier (`risk:checked`)

Most of the owner's approvals are on agent PRs that only need someone to confirm they do what their issue asked. A second, independent check can do that, so an agent PR that fails the agent-safe rules **only** for one or more of these reasons is `risk:checked` instead of `risk:normal`:

- it changes more than `agent_max_lines` lines;
- it touches a `sensitive_paths` file;
- it touches a checklist or spec file (`docs/features.json`, or a file under `specs/`; decision 0028, above), or a look file (under `docs/design/`; decision 0034, above);
- it deletes a file;
- it removes or skips a test (the test count falls, a test file is deleted or moved out of test discovery, or a skip is added).

Every other agent-safe rule must still hold: the repo has `agent_safe: true`, the branch is `claude/…` or `codex/…`, the linked issue is open, queued and not marked (see the fixed list above), and the PR touches no protected path, no `pivotal_paths` file and no dependency or package-manager file (a `package.json` that only changes ordinary scripts is not one; see the agent-safe tier below). The reasons are an allowlist in `gate/gate.js` (`CHECKABLE_REASONS`), so any rule added later keeps a PR at `risk:normal` unless it is added there on purpose. Approved copies come first, as before: a PR whose every file is an approved copy is `risk:low`, and one that is not (a near miss, or a copy plus any other file) touches a protected path, so it is `risk:normal`, never `risk:checked`.

The check and the ruling sessions are started outside the gate. They post their verdicts as PR comments, each bound to a commit:

```html
<!-- check-verdict:v1 {"commit_sha":"<head sha>","result":"pass"|"fail"|"unclear"} -->
<!-- ruling-verdict:v1 {"commit_sha":"<head sha>","result":"none-stand"|"stands"|"unclear"} -->
```

A marker counts only when it is in a PR conversation comment (not a review or a line comment) written by the repository owner's account or by `github-actions[bot]`, and names the head commit. **Sessions that write verdicts must make the marker the first line of the comment, alone (at most three leading spaces, nothing after it but spaces or tabs), and must not use its name anywhere else in the comment**; anything else carries no marker. Because nothing can open before the first line, no list, fence, quote, code span or HTML comment can hide or fake a marker there, and the gate needs no Markdown parsing. Prose, lists, code and quotes after the first line are fine. The newest counted verdict wins (an edited comment is as new as its edit); verdicts that disagree at the same time, or that cannot be ordered, read as `unclear`. A marker whose JSON does not parse, or has no `commit_sha`, counts as none; a result outside the listed values reads as `unclear`. A new commit clears every verdict.

The caller evaluates the gate when a comment carrying either marker is posted, edited to remove one, or deleted (so deleting a passing check or a covering ruling withdraws the pass); until an app repository has the updated caller, a verdict there is read at the next PR event instead.

| `risk:checked`, review clean | Status |
|---|---|
| no check verdict for the head | pending: `risk:checked: waiting for the check of this commit — <reason>` |
| `pass` | **success**: `risk:checked: check passed and reviewed — <reason>` |
| `fail` | pending: `risk:checked: check found gaps — <reason>` |
| `unclear` | pending: `risk:checked: check unclear; waiting for human-approved — <reason>` |
| `human-approved` on the head, any verdict | **success**, as for `risk:normal` |

`<reason>` lists every rule that put the PR in the tier (shortened to fit 140 characters), and the job summary repeats it as `in risk:checked because: …`, with the check and ruling it read. "Review clean" means the same as for `risk:agent`: the review of the head commit is clear, or the owner overruled findings with `review:override`; or, from this tier, answered findings that a ruling settled (below). A Codex PR still needs its Claude second review.

### Trial, ended: a pivotal file whose issue names an approved spec (`pivotal_spec_check`)

**Ended by portfolio-ops decision 0026 (issue #43).** `pivotal_paths` is now the short list, so a `pivotal_paths` file is `risk:normal` whatever this key says, and the check never stands in for the owner on one. The key is still read, so the lines still in the apps' `.ops.yml` stay valid, and a value other than `true` or `false` still switches the agent-safe and checked tiers off. Where it is `true`, the gate still reads the spec the issue names and shows it in the job summary; that changes no tier. The key, the read and this section go once the apps have removed the line. What follows is the trial as it was.

Off unless `.ops.yml` on the default branch says `pivotal_spec_check: true` (portfolio-ops decision 0017; issue #31). Where it is on, a `pivotal_paths` file becomes one more reason the checked tier accepts, but only when the issue the PR implements names a spec that is approved:

- the spec is the first `specs/<name>.md` path in the linked issue's body (a path with a `..` segment names nothing);
- the gate reads that file at the head of the **default branch**, never from the PR, and only when the PR changes a `pivotal_paths` file;
- it is approved when the first `Status:` in the file is followed by the word `approved`. Missing, unreadable, draft or unnamed: not approved.

Then the PR is `risk:checked` with the reason `pivotal path <name>`, and the check of its head commit decides it as for any other checked PR; the owner's `human-approved` still passes it. It is never `risk:low` or `risk:agent`. Every other rule holds as before: the branch and issue rules (open, queued, not labelled `pivotal`), protected paths (so a PR could not approve its own spec: `specs/` was protected until decision 0028), dependency files, the bot review, and `checked_tier: false`. With the key absent or `false`, or with no approved spec, the PR is `risk:normal` exactly as before. A value other than `true` or `false` is unreadable and switches the agent-safe and checked tiers off.

What it relies on: agents act with the owner's identity and can edit an issue's body, so an agent can point an issue at any approved spec. The gate proves only that the named spec is approved; whether the change is what that spec describes is the check session's judgement, with the audit of each checked merge behind it (below). **To turn it off:** remove the line or set `pivotal_spec_check: false`; the push of `.ops.yml` re-evaluates every open PR at once.

The evidence is re-read when it changes: the caller also runs the gate when an issue's body is edited and names a spec before or after the edit (the PRs that implement that issue are re-evaluated), and on a default-branch push under `specs/` (every open PR is re-evaluated, as for `.ops.yml`). So a spec set back to draft, or an issue that stops naming it, withdraws a pass that has not merged yet. An issue edit that names no spec is skipped and starts no runner.

**Off switch:** `checked_tier: false` in `.ops.yml` on the default branch turns the tier off for that repository; such PRs are `risk:normal` exactly as before. Absent means on, but only where `agent_safe: true`. Any other value (`no`, `"false"`, …) is unreadable and, like every unreadable line, switches the agent-safe tier off too. `.ops.yml` is read from the default branch only and is a protected path, so a PR cannot turn the tier on for itself.

### Rulings on answered findings

Where the gate would say "waiting for human-approved — reviewer findings answered, not resolved" (`risk:normal`, and now `risk:checked`), a `none-stand` ruling for the head commit lets the PR proceed by its own tier: a `risk:checked` PR goes on to its check, and a `risk:normal` PR waits for `human-approved` on its tier alone. `unclear`, or no ruling, keeps that behaviour. `stands` fails the PR (`Ruling for this commit: a reviewer finding stands`), in every tier, until a new commit: a later ruling for the same commit does not replace it, and neither `human-approved` nor `review:override` overrules it. Answered findings on `risk:low` and `risk:agent` PRs fail as before, with or without a ruling.

A ruling **covers** the findings only if it was written after every Codex line comment on the PR (any thread, any commit) and after every Codex review of the head commit that carries a finding badge; a comment or ruling without a readable time is never covered. A Codex finding raised on the head commit still blocks unless a covering ruling exists, and even then its thread needs the owner's reply after Codex's last comment, like every answered thread. Other reviewers' P0/P1 findings, a blocking verdict and `review:blocking` are never covered.

### Residual risk (the owner's decision)

The gate ignores verdicts that the owner's account writes on its own review (`review-verdict`), because agents act with that account and could write their own pass; that is unchanged. For the two markers above, and only for them, a verdict from the owner's account **is** accepted. So an agent could write a `pass` or `none-stand` for its own PR and merge a `risk:checked` PR without a real check. The gate cannot tell; the proof that each check was started independently is kept outside the gate, by an audit of each such merge. This is residual risk of the same kind the agent-safe tier already accepts (agents can also set issue labels such as `ready`). The size, path, issue and test rules that remain, the bot review of the head commit, and the audit are the controls. A repository that does not accept this sets `checked_tier: false`.

## While Codex is out, a Claude review can stand in

portfolio-ops decision 0033; issue #52. When Codex's allowance is used up it reviews nothing, so no agent PR could pass until it resets. On a `claude/` branch, and there only, a review by a separate Claude session passes the review step in its place when all of these hold:

1. **Codex itself says it is out, for this commit.** Its own state for the head commit is `failed`, it raised nothing on that commit, and its comment that starts "You have reached your Codex usage limits for code reviews." was made after the head arrived and never edited. Codex sets the state and posts the comment within seconds of each other (all 9 cases on record), and only the state names the commit. "Arrived" is the time an approval is held to: the first pr-gate run GitHub recorded for this PR and commit, or the latest force push if that is later. A commit's own date is not used, because its author writes it.
2. **No stand-in review of that commit says `blocking`.** One that does holds until a new commit, Codex's own review of this one, or the owner's `review:override`, whatever another stand-in says: two sessions can review one commit, and a later `clear` does not answer what the other found.
3. **The newest stand-in review of exactly that commit says `clear`.** It is a PR conversation comment by the owner's account or `github-actions[bot]`, written after Codex's comment, and its first line is the marker, alone, under the same rules as a check verdict:

```html
<!-- standin-review-verdict:v1 {"commit_sha":"<head sha>","result":"clear"|"blocking"} -->
```

A new commit needs all of it again.

What it never does:
- **Win over Codex.** Any other state of Codex's for the head (running, or completed with or without findings) decides, whenever it comes, so a review Codex starts later takes over from the stand-in.
- **Clear Codex's earlier findings.** Codex would have read them again. While one is not answered, the PR fails as it does today (a reply counts; the gate cannot see that a thread was resolved). When all are answered, `risk:checked` and `risk:normal` PRs go on as answered findings do (see above), and `risk:low` and `risk:agent` ones wait for Codex. A finding that is only in the text of a Codex review has no thread to answer in, so that PR waits for Codex in every tier. The owner's `review:override` on that commit ends either wait.
- **Replace anything else.** `review:blocking` and other reviewers' findings come first, a `risk:checked` PR still needs its check, a `risk:normal` PR still needs `human-approved`, and `codex/` and other branches still need Codex.
- **Count in portfolio-gate itself.** Nothing starts such a review there and no audit reads its merges, so one could only be a session's review of its own change (`NO_STANDIN_REPOS` in `gate/gate.js`).

Every status that rests on one says `Claude review stood in for Codex`, and the job summary says it too, so each such merge can be found. While a PR waits for one, or for Codex itself, the status reads `Waiting for a completed review of this commit — Codex says its usage limit is reached`.

A failed Codex review is no finding, on any branch: Codex writes `has_unresolved_findings: true` into that state although it read nothing. It reads as waiting for a review, not as blocked. The owner's `review:override` on that commit still passes it.

**What an agent acting as the owner could forge.** The stand-in review: sessions post through the owner's account, so the session that wrote a change could also write its own `clear`. The gate cannot tell; the proof that a separate session was started for that commit is kept outside it, in the merge audit, as for checks. What it cannot write is Codex's comment, so it cannot use this way in while Codex is working. (Codex's five-hour limit gives the same comment as its weekly one, so the way is open then too.) The size, path, issue and test rules, the check and the owner's approval all still apply.

**Off switch:** `STANDIN_REVIEWS = false` in `gate/gate.js` (then `npm run build`). No stand-in counts from the next gate run on, in every repository. The app repos' callers need no change for this: they wake the gate for any comment that contains `review-verdict:v1`, and the marker's name does.

## Codex-written PRs need a second review

Codex reviews every PR, so a PR on a `codex/` branch also needs a Claude `review-verdict:v1` for its head commit (`clear` to pass; `blocking` fails unless the owner adds `review:override`; if no Claude review arrives, the owner's `human-approved` on that commit stands in for it). The portfolio-ops dispatcher starts a Claude review session for each such PR. Those sessions post through the owner's account, so on `codex/` PRs only, an owner-account verdict counts as well as one from `claude[bot]`.

Because agents act as the owner, a forged verdict is possible. It can only reduce a Codex PR to Codex-only review, which was the position before this rule. Codex's own clean review is still required, and owner-account verdicts never count on any other PR (portfolio-ops decision 0006).

## Agent-safe tier (`risk:agent`)

Off unless the repo's `.ops.yml` **on the default branch** says `agent_safe: true` (the gate never reads the PR's copy, and `.ops.yml` is a protected path). A PR is agent-safe only if all of these hold:

- its branch is `claude/…` or `codex/…`, and it implements a linked issue (`claude/<n>`, `codex/<n>`, or `Closes #n`) that is open, queued (`ready` or `in-progress`) and **not** marked as an item of the fixed list (labelled `pivotal` now or since the cut-over, a `Fixed list:` line, or unreadable; see above);
- it touches no protected path, no dependency manifest, no checklist, spec or look file, nothing under `sensitive_paths` or `pivotal_paths` from `.ops.yml`, and deletes no file (a rename is checked on both its old and new path).
  A changed `package.json` (at the root or in a folder) is not a dependency manifest here only when the gate read it at the head commit and at the merge base and both texts show that nothing changed but `scripts` entries: no other key, no script npm runs on install (`preinstall`, `install`, `postinstall`, `prepublish`, `preprepare`, `prepare`, `postprepare`, `dependencies`) or that such a script reaches (named in it as a whole word, transitively, with npm's `pre`/`post` scripts; a wildcard, variable or substitution in a reached script makes every script reached), and no added or changed script that installs or downloads something, itself or through any script it runs (named in it, an npm alias such as `npm t`, or a `pre`/`post` script, transitively). Any package-manager, installer or downloader word (`npm`, `yarn`, `pnpm`, `bun`, `pip`, `curl`, `install`, …; `MANAGER_WORDS` in `gate/gate.js`) counts as installing, except a strict run of a script in the same file (`npm run <script>`, `npm test`, `yarn <script>` and the like, with no flags); a variable, a script wildcard, or a run in another folder or package (`--prefix`, `-w`, `cd`, …) in what it runs keeps it a dependency change. A failed read, a file it cannot parse, a rename, an added or removed file, or a missing patch keeps it a dependency change (issue #34, decision 0023 answer 5a). Lock files and package-manager config are always dependency changes;
- the number of tests or assertions does not fall, and no test is skipped. Test-declaring and asserting lines are counted separately, removed against added, across the whole PR, so an edited, renamed or moved test is fine; a deleted test file, or one moved out of test discovery, still fails. Added lines count in full only in files a runner finds by name (such as `*.test.ts`, `test_*.py`, `*_test.go`), and not when they are comments; in any other file they can only offset removed lines of that same file. Lines in Markdown files outside test folders, specs under the top-level `specs/` folder included, are not counted at all (a repo that runs tests from Markdown, such as doctests, should not rely on this tier for Markdown changes);
- it changes at most `agent_max_lines` lines (default 400);
- a reviewer bot has cleared the head commit, as for every tier. CI checks are required separately by the repo's ruleset.

A PR that fails only the size, `sensitive_paths`, checklist, spec or look file, deleted-file or test rules is `risk:checked` (see [Checked tier](#checked-tier-riskchecked)) unless `.ops.yml` says `checked_tier: false`.

```yaml
# .ops.yml (example)
agent_safe: true
agent_max_lines: 400
checked_tier: true     # default; false makes the PRs below risk:normal again
sensitive_paths:       # risk:checked: need a passing check, or human-approved (screens go here)
  - "src/routes/reveal/**"
  - src/lib/scoring/
pivotal_paths:         # the short list: paths that carry the fixed list; always human-approved
  - "src/auth/**"
  - db/migrations/
```

When a PR is `risk:normal`, the `review-gate` status description ends with ` — <reason>`, the one rule that kept it out of `risk:agent` (shortened to fit GitHub's 140-character limit), and the job summary repeats it as `kept out of risk:agent by: <reason>`.

Policy parsing fails closed: blank lines and comments inside a path list are skipped, and any line the gate can't read switches the tier off for that repo (everything is `risk:normal`).

Because the tier depends on the linked issue, the caller also listens to `issues` events (closed, reopened, or a `ready` / `in-progress` / `pivotal` label change) and re-evaluates the open PRs that implement that issue. Marking an issue `pivotal` therefore withdraws an earlier pass at once, in any tier. Runs for the same PR can overlap (PR, comment and issue events use different concurrency groups), so any run that publishes a pass re-gathers every input from GitHub afterwards and decides again, republishing if the answer changed. The last writer has therefore always read every input after the last change. A change to `.ops.yml` on the default branch re-evaluates every open PR under the new policy, agent or not, since `pivotal_paths` and `sensitive_paths` apply to every PR: the caller has one narrow `push` trigger (default branch, `.ops.yml` only). That is one gate run per such push, which evaluates the open PRs in turn; no other push starts it. Default-branch pushes only happen by merging a reviewed PR, so this runs trusted code. A push to any other branch runs that branch's own workflow files whatever the default caller says, so the trigger adds no new exposure. A test pins the trigger to exactly that shape. Merge this repo's gate change **before** syncing the caller to app repos, or the older gate will fail on issue events.

Residual risk, accepted in portfolio-ops decision 0005: agents act with the owner's identity, so they can set issue labels such as `ready`. Removing a `pivotal` label added from 20 Dec 2026 on no longer clears it (the gate reads the issue's history, issue #43). The path, size and test rules and the review are the real controls; the daily merge audit and the dashboard's auto-merge digest catch the rest.

## Approved copies

The caller workflow and shared blocks of instruction files are rolled out to every repository that uses the gate, one PR per repository, each touching a protected path. A PR whose **every** changed file is an approved copy is `risk:low` (reason `approved copy of <path>`), so the owner approves the content once, here, instead of once per repository. The review of the head commit is still required, as for any `risk:low` PR.

The list is [`gate/approved-copies.json`](gate/approved-copies.json), embedded into the generated workflow by `npm run build` (the gate never reads it from the PR or fetches it at run time):

- `files`: `{ "path", "sha256": [...] }`. The whole file at the PR's head commit must hash to a listed value. The build adds the hash of this repository's own `caller/pr-gate.yml` to the entry for `.github/workflows/pr-gate.yml`, so the current caller is always approved.
- `blocks`: `{ "path", "start", "end", "sha256": [...] }`. The text from the start marker to the end marker inclusive must hash to a listed value; the file must exist on the base with exactly one start and one end marker at both base and head, and everything outside the block must be byte-identical to the base copy. The one block entry is the shared block of `AGENTS.md` (between `<!-- portfolio-ops:common:start -->` and `<!-- portfolio-ops:common:end -->`); a new version of that block needs its hash added here first, and the old hash stays listed until every repository has the new text.

A copy must be added or modified (never removed or renamed), and the gate reads each listed file at the head SHA (and, for blocks, the base SHA) only when every changed file is a listed path. A failed read, a file over the contents API's 1 MB limit, a symlink, invalid UTF-8, a path listed twice, or any other doubt means "not an approved copy", and the existing rules apply (a protected path stays `risk:normal`). Other hashes are added by hand in a PR to this repository; `.github/` is protected here, so the rebuilt workflow needs the owner's approval. That is the one approval.

Hashes are SHA-256 of the UTF-8 text with line endings normalised to `\n`. From this repository:

```bash
node -p "require('./gate/gate').copyHash(require('fs').readFileSync('path/to/file', 'utf8'))"
```

**Off switch:** with no entries (`{ "files": [], "blocks": [] }`, so no caller entry either) the gate reads nothing and behaves exactly as it did before approved copies.

## An approval survives an update from the base branch

Updating a branch from main (GitHub's "Update branch", a merge of the base branch) gives the pull request a new head, which used to say `approval predates this commit`. The owner's `human-approved` given at an earlier head A of the same pull request now stands at the new head when, and only when, all of these hold (portfolio-ops decision 0026, item S2; issue #41):

1. **The approval was valid at A.** The owner's last `human-approved` label event is direct (not via an app) and later than the gate's first recorded run for this PR on A. No force push and no change of the pull request's base branch came after that run. A is the nearest such earlier head; a failed read of an earlier head's runs stops the search.
2. **Only updates since.** Every commit from the head back to A is a two-parent merge whose first parent is the previous commit of this pull request and whose other parent is not one of its commits and is an ancestor of the base branch's current tip (whatever the base branch is called). A real commit, a merge of another branch, or a merge made the wrong way round stops it.
3. **The same diff at every head on the way.** The pull request's own diff (from its merge base with the base tip) is identical at the head, at A, and at every merge between them, so whichever of them the owner was looking at when he approved, he approved this diff. Identical means the same files, statuses, rename sources and patch text, byte for byte, line numbers included, and the same file headers in the raw diff: file modes (an added executable bit), file types (a file swapped for a symlink), new and deleted file modes and renames. Only the blob SHAs on the `index` line are ignored. Hand edits in a merge, or conflicts resolved so that the PR's own change differs, are a real change. A conflict resolved so that the PR's diff is identical carries over: the head is then exactly the base plus the patch the owner approved.

The status then reads as before, followed by the reason the pull request needed the owner and a note, for example `human-approved and reviewed — pivotal path src/routes/reveal/x.ts; approved at 1a2b3c4, since then only updates from main` (the reason is shortened first, so the note stays whole), and the job summary names the commit it was carried from. A carried approval does not stand in for a missing Claude review of a `codex/` PR; only a direct approval of the head does. Everything else fails closed and keeps `approval predates this commit`: a failed read, 300 or more files in a compare (the list may be cut off), a file with no patch (binary or too large) unless it is a rename with no change, a patch whose lines do not add up to its counts, a raw diff that is unreadable, shows a binary file or lists a different number of files, 250 or more commits in the pull request, more than ten updates in a row, or a head that is not a commit SHA. `review:override` is never carried.

The evidence is read only when `human-approved` is on the pull request, given directly by the owner, and not already valid for the head: the commit parents from the commit list the gate already reads, force pushes and base changes from the timeline it already reads, one read of the base branch tip, one workflow-run list per earlier head looked at (nearest first), one compare per merge (its other parent against the base tip), and a compare and a raw diff for each head from the new head back to A, all by SHA. It never checks out or runs pull request code, and the re-check after a pass repeats none of these reads.

## Changes the owner saved in his dashboard

The owner can change an app's vision in his own dashboard. Its site checks his sign-in and signs what the change does to `docs/vision.json` and `docs/vision.md`; portfolio-ops writes the change into a pull request, with the signature in the commit message. Such a PR needs no `human-approved`, because he typed the change and saved it himself (portfolio-ops decision 0030, answer a; issue #54). It passes when, and only when, all of these hold:

1. **Nothing but the vision.** It goes into the default branch, read by name. It changes `docs/vision.json`, or that and `docs/vision.md`: both modified, not added, removed or renamed.
2. **The lines.** Its commit messages hold 1 to 300 lines that start with `Dashboard signature:`, and every one has the exact form: `Dashboard signature: v1 <time> <json before> <md before> <json after> <md after> <signature>`. The four are SHA-256 in hex.
3. **The key.** Every signature (Ed25519) holds for a key in `EDIT_KEYS`. What is signed is `portfolio-ops vision edit v1`, `<owner>/<repo>`, the time and the four fingerprints, joined by line feeds. The repository's name comes from the run, never from the PR.
4. **One follows on from the other,** in the order of the commits: the first starts from the two files on the default branch as it is now, each next one from what the one before it left, and the last ends at the two files at the head commit.
5. **The default branch has not moved on:** the two files there are the same now as where the PR branched off.
6. **Ordinary files.** At all three commits both are files with mode 100644 whose text gives git's own id. So a link, or a text that was cut off, never counts.
7. **The time.** None is more than 7 days old, more than 5 minutes ahead, or before the one above it.
8. **The Mac's own pull request:** opened by the owner's account, from a branch `vision-edit/<id>` of this same repo. So never from a fork, and a head repo that is gone counts as one.
9. **Everything else as always:** the review of the head commit is complete and clear (not overruled), no ruling says that a finding stands, it is no draft, and its linked issue, if any, is not marked for the fixed list.

The status then reads `risk:normal: signed by Jordan's dashboard, and reviewed`. The label stays `risk:normal`, and the gate adds no `human-approved`. **If any point fails, or a read does, the PR is judged exactly as if there were no signature**, and the job summary says which one, for example `signed by Jordan's dashboard: does not count, because signature 1 is more than 7 days old`.

The files are read only when all else holds, so no other PR costs a read: the tip of the default branch, the commit the PR branched from, and one query for the two files at the three commits. The re-check after a pass reads them again, so a default branch that moved in between takes the pass back.

**The keys** are public halves, 64 hex digits each, in the list `EDIT_KEYS` in `gate/gate.js`. `scripts/make-edit-key.js` in portfolio-ops, which only the owner runs, prints one; the private half goes straight to the dashboard's site. Two may stand there while a new one takes the place of the old one.

**Off switch:** an empty list (`const EDIT_KEYS = [];`). Then no PR passes this way, and nothing more is read. The first key was added on 24 December 2026.

**Residual risk.** Whoever holds the private half, or can save in the dashboard as the owner, can change a vision without him: the reviewer still reads it, and nothing but those two files can be changed. Until it is 7 days old, a signature fits as long as the two files on the default branch read as they did before the change: after an undo, after its PR was closed without merging, and for a first wording alone that he replaced before the merge. Somebody who can push to the repo and acts with the owner's GitHub identity, which agents have, could then bring that change in, in his own words. Without his identity it takes a PR that he opened: pushing an earlier signed commit to its branch, or opening it again. And as with `human-approved`, a pass is not taken back when the default branch moves after the re-check.

`gate/signed-edit-example/signed-edit.json` is one signed change of a made-up vision, made by portfolio-ops's own code with a key that was thrown away. portfolio-ops has the same file, and both test suites hold it to one hash, so neither side can change the signed text alone.

## Where the gate runs

The gate's job takes about ten seconds, and GitHub bills each job in a private repository as a whole minute. A repository can run it on the owner's own (self-hosted) runner instead, which uses no Actions minutes:

- The caller passes its repository variable `GATE_RUNNER` as the `runner` input.
- Only the exact value `gate-mac` is honoured: the job then runs on a runner with that label. Any other value, or no variable, runs on GitHub's runner as before.
- To go back, delete the variable. The next gate run is on GitHub's runner.
- While the self-hosted runner is offline, gate runs wait in the queue (GitHub cancels a queued job after 24 hours), so nothing passes and nothing merges: it fails closed.

Nothing about the evidence changes. The job never checks out PR code, and it posts with the calling repository's own `GITHUB_TOKEN`, so the status still comes from GitHub Actions. The runner must run under an account that agents cannot read, because that token is on the machine while the job runs.

## Why it looks the way it does

The agents act with the owner's GitHub identity: they can push, comment, label and post commit statuses as the owner. So the gate trusts only evidence an agent can't forge:

| Evidence | Why it's trusted |
|---|---|
| `review-gate` status | Rulesets require it **from the GitHub Actions app**; a status posted with the owner's token doesn't count |
| The gate's own code | App repos call it only from `pull_request_target` / `issue_comment`, which run the default-branch copy, so a PR can't change the gate judging it |
| Review verdicts | Structured, bound to the head SHA, and posted by known bot accounts |
| Check and ruling verdicts | Structured and bound to the head SHA, but accepted from the owner's account: **not** forgery-proof; each merge they allow is audited outside the gate (see the checked tier) |
| Stand-in reviews | Accepted from the owner's account, so **not** forgery-proof, but only while Codex's own state and comment say it is out for that commit ([above](#while-codex-is-out-a-claude-review-can-stand-in)) |
| Approval timing | The label event must be by the owner directly (not `performed_via_github_app`) and later than the gate's first recorded run for this PR and SHA, and than any force push; or it carries over an update from the base branch ([above](#an-approval-survives-an-update-from-the-base-branch)) |

Reviewers can be wrong, so the owner can overrule blocking findings for the current commit with `review:override` (same rules as approval).

Known residual risk: agent apps with the Workflows permission could add a workflow that writes an Actions-attributed status. Mitigated by tool permissions, provenance links on every status, and a daily audit of merged PRs.

The caller skips two kinds of pull request event that cannot change the gate's answer, so no runner starts (a skipped job uses no Actions minutes). A label change is skipped unless the label is `human-approved`, `review:override`, `review:blocking`, `type:dead-code`, `risk:low`, `risk:agent`, `risk:checked` or `risk:normal`; adding and removing are treated alike, and a label event with no label name evaluates. An edit is skipped only when it changed the title and nothing else (no body, no base branch) and the author is not Dependabot, whose title the gate reads. Every other edit and every other PR action evaluates.

## Use

Copy [`caller/pr-gate.yml`](caller/pr-gate.yml) to `.github/workflows/pr-gate.yml`, then require the `review-gate` status (source: GitHub Actions) in a ruleset.

## Develop

Changes here go through this repo's own `review-gate`, so **Codex automatic review must stay on for this repository** (Codex settings → Code review → every push). Without it, gate PRs wait for a review that never comes.


```bash
npm test   # builds .github/workflows/gate.yml from gate/ and runs unit + workflow-harness tests
```

`gate/gate.js` is pure decision logic. `gate/workflow.test.js` runs the generated workflow script against a mocked GitHub API.
