# Triage command

Classify and reconcile GitHub issues using `docs/agents/triage.md`. Read
`docs/agents/policy.md` for authority, `docs/agents/issue-labels.md` for the
vocabulary, and `docs/agents/issue-tracker.md` for CLI mechanics before acting.

## Arguments

`$ARGUMENTS`: optional `--days <n>`, default `7`, limits **new intake candidates**
to open issues created in that window. It does not limit the second pass's
comparison set or replace the at-least-daily reconciliation of all open issues
and PRs. Without a candidate match, report that result; preserve the full
comparison requirement for candidates that do exist.

## Execute

1. Read candidate bodies, comments and linked work completely; paginate results.
2. Follow the manual's intake routing and two passes. Record the current state,
   proposed deltas and evidence outside tracked source.
3. Apply verified deltas within the assignment's authority after re-reading
   changed records.
4. Report URLs, applied deltas, duplicates, dependencies, remaining decisions
   and the ledger path. Count held records separately from completed records.
