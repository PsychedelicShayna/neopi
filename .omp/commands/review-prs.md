# Review PRs

Review PRs in parallel, fix authorized blockers on verified owner heads, and report findings. Follow `docs/agents/policy.md` for merge authority and topic checkouts and `docs/agents/review.md` for review and code execution.

## Arguments

`$ARGUMENTS` optional:
- space/comma-separated PR numbers/URLs; or
- GitHub-search qualifiers (`is:open`, `author:foo`, `label:bug`, `draft:false`, ...) and/or time window (`3d`, `2w`, `12h`).

No PRs or flags: all open PRs opened in last 3 days.

## 1. Resolve PRs

Parse `$ARGUMENTS`. Explicit numbers/URLs: use verbatim. Otherwise `github` `op: search_prs`; no-args default:

```
github { op: "search_prs", query: "is:open", since: "3d", limit: 50 }
```

Pass supplied qualifiers verbatim in `query`; add `is:open` unless present. Time window (`3d`, `2w`, `12h`, ISO date; see `github` docs): `since`. `dateField` defaults `created`; set `"updated"` only on explicit request for recently-touched PRs. Print resolved set before fan-out.

## 2. One parallel `task` subagent/PR

Assign each PR's number, head ref, author, and workflow. Agents isolate; use `irc` only if a fix on PR A obviously conflicts with PR B.

### Required subagent workflow

#### Read and decide

1. Read `pr://<N>` (comments default; `?comments=0` skips) and `pr://<N>/diff` (changed-file listing). Full unified diff: `pr://<N>/diff/all`; file slice: `pr://<N>/diff/<i>`.
2. Check `git log origin/nightly` and `gh search prs` for an already-landed equivalent.
3. Decision:
   - `slop`: AI-generated noise, broken, off-spec, or net-negative. Drop; 1–2-line justification; no checkout.
   - `superseded`: fixed/merged in `nightly` or newer PR. Drop with pointer.
   - `worthy`: proceed.

Ambiguous: `worthy`; the owner decides on a real branch.

#### Checkout and review

Apply the [owner-head check](../../docs/agents/review.md#running-pr-code).
Contributor heads stay read-only: use the diff and report blockers without a
local fix. For a verified owner head, if authorized to fix it, fetch the head
from `origin` and create an ovnfs checkout pinned to the verified SHA per
[policy](../../docs/agents/policy.md#branches-and-topic-checkouts). Check the
checkout SHA before running code. Refresh the check when the head changes.
Merge the base only to resolve a real conflict and never rebase.

Review correctness, security, regressions, breaking-change impact and coverage.
Fix merge blockers within scope; run focused checks directly and commit signed
fixes per policy. Other authors' PRs remain read-only without authorization.

#### Report

Return:

```
PR #<N>  <title>
Decision: worthy | slop | superseded
Checkout:  <ovnfs path> (or: not checked out)
Base:     clean | conflicts (resolved | aborted: <reason>)
Fixes:    <commit shas + one-liners>   (or: none needed)
Blockers: <anything the owner must decide>
```

## 3. Aggregate

After all agents finish, print:

```
| PR | Title | Decision | Base | Fixes | Blockers |
|----|-------|----------|--------|-------|----------|
```

Then checkout paths grouped by decision.

## Rules

- MUST use parallel subagents, one/PR; NEVER serial loop.
- `slop`/`superseded`: skip checkout; record decision only.
- Fixes limited to merge blockers in that PR's diff.
- MUST NOT push to or merge PRs you do not own; the owner merges them (`docs/agents/policy.md`).
