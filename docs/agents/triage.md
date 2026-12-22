# Triage manual

Use this procedure for intake and at-least-daily reconciliation of open issues
and PRs in `PsychedelicShayna/neopi`. Read [policy.md](policy.md) before changing
tracker records and [issue-labels.md](issue-labels.md) for the vocabulary.

## Intake and two passes

1. Read the whole body, comments, acceptance criteria, labels and linked work.
   Route ideas through grilling before assessing them; on rejection close as not
   planned, on pass send the concrete proposal to triage. Bugs skip grilling.
   Reconcile existing PR claims before assigning another implementer.
2. First pass: record provisional labels outside the tracked tree. Include the
   URL, observed `updatedAt`, labels, proposed additions/removals, rationale
   and missing information. Read every intake candidate before the next pass.
3. Second pass: compare candidates with **all open local issues**, including
   already-triaged ones, for duplicates, dependencies and incompatible choices.
   Read relevant linked PRs and compare with `can1357/oh-my-pi` issues and PRs.
   Record matching URLs or searches made; upstream involvement includes
   compatibility, divergence and foreseeable conflicts, not just release sync.
4. Re-read records changed since the observed `updatedAt`. Apply verified
   deltas to the live labels, preserving unrelated facts. A concrete issue
   whose relationships still need mapping stays `needs triage`; use `ready`
   only when it can actually be picked up. Use `blocked` for an issue dependency,
   `needs decision` for a real design choice and `needs me` when progress needs
   the owner's input. Spell out the dependency, choice or missing input.

Intake is complete when both passes have covered the candidate set and every
issue has an evidence-backed disposition. Read the comments on a sparse report
rather than classifying from the title. Leave unfinished assessment visible.

## Duplicates and incompatible alternatives

For a duplicate, compare both requests and select the canonical issue by scope
and useful discussion, not just title similarity. Preserve useful new evidence
and variation in an attributed update to that issue. Link both records and
close the duplicate with the canonical link.

Keep incompatible designs in one `needs decision` issue. If they arrived as
separate issues, link their sources from one decision record, preserving the
alternatives and their reasoning. Present the trade-offs to the owner. After
her choice, record it, advance the selected work and close rejected alternatives
as not planned with the decision link. Use native issue dependencies where both
requests can coexist but must be ordered.

## Closure and daily reconciliation

Verify the full acceptance contract against observed behavior before closing.
Distinguish merged PRs from closed unmerged PRs and partial implementation from
whole acceptance. A nightly merge does not automatically close its issue:
GitHub's closing keywords take effect on `neopi`. When acceptance does not
require promotion, close complete nightly work manually with evidence. An issue
requiring the shipped `npi` channel remains open until promotion into `neopi`.
When existing behavior meets only part of a request, record the remainder and
leave the issue open. For a declined or out-of-scope request, explain why and
close as not planned.

At least daily, reconcile all open issues and PRs, not only new intake. Read
bodies, review bodies, inline threads and comments; check linked merged work,
remaining acceptance, claims and the applicable merge criteria. Apply supported
deltas; preserve unresolved choices.

After `git fetch --prune origin`, verify orphan topic branches from
`git branch -r --no-merged origin/nightly` against the paginated open-PR
inventory by head repository and branch; exclude remote HEAD, default and
integration refs. Use the runtime `commit` role for bounded triage until a
dedicated role is configured. [issue-tracker.md](issue-tracker.md) covers CLI
mechanics; [issue-funnel.md](issue-funnel.md) governs the publication seat.
