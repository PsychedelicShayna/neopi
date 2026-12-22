# Issue and PR labels

A label says what can happen next or where the change is felt. At a glance, an
agent and the owner should both be able to see what can be picked up now. Use the
[triage manual](triage.md) to assess and reconcile issues.

## Kind

An issue's kind stays fixed as it matures. PRs get their kind from their
Conventional Commits title.

| Label | Meaning |
| --- | --- |
| `bug` | A defect: something is not working. |
| `enhancement` | An improvement, from the initial idea to a concrete proposal for how to improve something. |
| `documentation` | User- or agent-facing documentation. |
| `chore` | Maintenance with no product behavior change. |
| `accessibility` | A barrier affecting people with disabilities. |

## State

Use exactly one state per open issue.

| Label | What happens next |
| --- | --- |
| `needs grilling` | Refine an idea until it is concrete, or reject it and close it as not planned. Every idea is grilled regardless of who filed it. |
| `needs triage` | Map the relationships of a concrete issue. |
| `ready` | The issue can be picked up now. |
| `blocked` | Wait for another issue. Use GitHub's native **blocked by** link and say in the body whether the dependency is hard (builds on it) or soft (covers the same ground). |
| `needs decision` | The owner chooses between competing designs in one issue or between real alternatives for a bug fix. |
| `needs me` | Progress requires Shayna's input, such as a matter of taste or something still undetermined. |

Bugs skip grilling: start at `needs triage`, or `needs decision` if the fix
has real alternatives. An idea is an `enhancement` in `needs grilling`; a pass
moves it to `needs triage`, then `ready` once triaged and eligible. A scribble
is not yet an idea: put it in the GitHub Discussions category **Scribbles**
and promote it to an issue once developed enough to grill.

## Surface

Choose one or more surfaces by asking, “Where do I go to feel the difference?”
All surface labels share one color.

| Label | Surface |
| --- | --- |
| `npi` | The harness TUI. |
| `tern` | Tern compatibility. |
| `deck` | The web interface to npi; folded in and low priority. |
| `proxy` | The proxy layer serving inference. |
| `daemon` | The planned session daemon. |
| `infra` | CI, release publishing, and build or test infrastructure, where no product surface changes. |

## Markers

| Label | Meaning |
| --- | --- |
| `quick win` | Can be completed quickly. |
| `next` | Only Shayna sets this. |
| `urgent` | Agents may set this only when the installed build is actually broken. |
| `wontfix?` | May be intended behavior; investigate. |
| `upstream` | Involves oh-my-pi upstream; routes sync work. |
| `experiment` | Rare, committed, drastic work on its own branch and binary, outside stable, nightly and canary. An owner decision is required before it can merge into nightly. |

## Claims and closing

A linked open or draft PR claims the work it covers. If an issue needs several
PRs, each nonfinal PR says `Part of #N` and only the final PR says `Closes #N`.
Use native sub-issues for large parts that warrant their own acceptance.

Close with GitHub's native reason (completed, not planned, or duplicate) and a
one-line comment. See [triage](triage.md#closure-and-daily-reconciliation) for
when implementation is complete.

GitHub Projects fields are a separate, later pass.
