# Fix Issues Command

Diagnose, reproduce, then fix open GitHub issues in parallel, one ovnfs checkout per issue. Commits, checkouts, PRs and merges follow `docs/agents/policy.md`.

## Arguments

`$ARGUMENTS` optional: space/comma-separated issue numbers/URLs, or GitHub-search qualifiers (`is:open`, `label:bug`, `author:foo`, ...) and/or time window (`3d`, `2w`, `12h`).

No issues/flags → all issues open and created within last 3 days.

## 1. Resolve issues

Parse `$ARGUMENTS`.

- Explicit numbers/URLs: use verbatim.
- Otherwise `github` `op: search_issues`. No args:

  ```
  github { op: "search_issues", query: "is:open", since: "3d", limit: 50 }
  ```

  User qualifiers verbatim in `query`; add `is:open` unless present. Time window (`3d`, `2w`, `12h`, ISO date; see `github` docs) → `since`. `dateField` defaults `created`; set `"updated"` only for explicitly requested recently-touched issues.

Print resolved set before fan-out.

## 2. Parallel subagents

Use parallel `task` subagents: one/issue. Assignment: number, title, body summary, workflow below. Isolated work; `irc` only if issues clearly touch the same file.

Each subagent MUST:

### a. Read

1. Read `issue://<N>`; cross-repo: `issue://<owner>/<repo>/<N>`. Includes body/comments; comments often contain repro/fix hints. Append `?comments=0` only to explicitly skip comments.
2. Run `gh search prs` for issue number. Reasonable existing PR → review per `.omp/commands/review-prs.md`, report `existing-pr`; do NOT create competing fix.

### b. Checkout and diagnose

Create an ovnfs checkout from fetched `origin/nightly` following
[policy](../../docs/agents/policy.md#branches-and-topic-checkouts). Use
`fix/issue-<N>` (`fix/issue-<N>-<slug>` for multiple fixes).

1. Read relevant checkout source; state concrete 1–2-sentence failure hypothesis.
2. Under affected package, create focused `repro-issue-<N>-<slug>.test.ts` (or `.rs`, etc.): unique, greppable, deletable.
3. Run only that file, never suite; confirm expected failure.

- Reproduced → fix.
- Not reproduced → remove the temporary test and checkout; report `unreproduced` with hypothesis, observed evidence and missing details.
- Out-of-scope/not bug → remove the temporary test and checkout; report `not-a-bug` with evidence.

### c. Fix

1. Fix the root cause; follow `AGENTS.md` and preserve scope.
2. Run the repro until passing. Keep it as a focused regression test when it protects the contract; otherwise remove it.
3. Run the affected checks directly; format changed files.

### d. Commit and file

git -C "$MAIN" fetch origin main
git -C "$MAIN" worktree add -B "fix/issue-<N>" "$WT" origin/main
```

Branch: `fix/issue-<N>`; `fix/issue-<N>-<slug>` for multiple fixes. Worktree path follows `pr_checkout` convention.

### d. Symlink artifacts

Before any worktree build/test, use absolute paths:

```bash
cd "$WT"
ln -snf "$MAIN/target"       "$WT/target"
# Install worktree-local deps (hoisted @oh-my-pi/* links must resolve into $WT/packages/*)
# and run root prepare (viewer.generated.json, extension.generated.json).
bun install --frozen-lockfile

# Only the .node binaries are expensive to rebuild. The rest of
# packages/natives/native/ is tracked by git, so folder-level symlinks would
# shadow real source files and break the fix.
for f in "$MAIN"/packages/natives/native/*.node; do
  [ -e "$f" ] && ln -snf "$f" "$WT/packages/natives/native/"
done
```

NEVER symlink `$MAIN/node_modules` (workspace links resolve into `$MAIN/packages/*`, inherits stale deps, skips `prepare`) or whole `packages/natives/native/` (shadows tracked source).

### e. Fix

1. Move, never copy, failing test from main into same worktree path; remove it from main.
2. Confirm failure in worktree/current branch.
3. Fix source, following `AGENTS.md` patterns: root cause, not symptom; no product-code stubs/mocks.
4. Re-run repro until passing.
5. If real contract changed, add/adjust adjacent unit/contract tests; run only affected files, never full suite.
6. `bun fmt` union of edited files.

### e. Report

```
Issue #<N>  <title>
Status:    fixed | unreproduced | not-a-bug | existing-pr (#<M>)
Repro:     <test path inside checkout>            (if applicable)
Checkout:  <ovnfs path>                           (if retained)
Branch:    fix/issue-<N>                          (if created)
Commits:   <shas + one-liners>                    (if any)
Notes:     <root cause in one sentence; or what info is missing>
```

## 3. Aggregate

After all subagents, print:

```
| # | Title | Status | Branch / Notes |
|---|-------|--------|----------------|
```

Group worktree paths by status, `fixed` first, for batch `cd`/push.

## Rules

MUST: reproduce on current-cwd `main` before worktree; parallel one-issue subagents; check existing PR first and divert reasonable ones to `review-prs`; symlink `target` and native `*.node` and run `bun install --frozen-lockfile` before worktree builds/tests; conventional commits with body `Fixes #<N>`.

MUST NOT: symlink `node_modules` or entire `packages/natives/native/`; push, open PRs, or comment on issues; ship stubs, product-code mocks, or `TODO: implement` placeholders; expand beyond reported bug into adjacent code smells.

Check for existing PRs before working; do not duplicate their claims. Do not
publish outside your authority or expand beyond the reported bug.
