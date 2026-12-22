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

Commit each logical fix with `Fixes #<N>`, signed and attributed per
`docs/agents/policy.md`. Push and file the PR into `nightly`. Follow policy for
review, delivery and checkout cleanup.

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

Group retained checkout paths by status, `fixed` first.

Check for existing PRs before working; do not duplicate their claims. Do not
publish outside your authority or expand beyond the reported bug.
