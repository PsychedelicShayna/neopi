# Repository and tracker context

Project/package contexts are routed by [CONTEXT-MAP.md](CONTEXT-MAP.md).
Operating rules live in [docs/agents/policy.md](docs/agents/policy.md); label
spellings and meanings live in [issue-labels.md](docs/agents/issue-labels.md).

| Term | Meaning here |
| --- | --- |
| Agent (product) | The coding-agent CLI implementation, usually `packages/coding-agent/`, when discussing product behavior |
| Triage | Two-pass assessment: provisional classification, then comparison with all open issues and relevant upstream work |
| Claim | A linked open or draft PR that identifies the work already underway |
| Integration / default | `nightly` receives topic PRs; `neopi` is the owner-promoted default branch |
| Promotion | Merge of integration into default, shipping changes from `npi-nightly` to `npi` |
| Upstream | `can1357/oh-my-pi`, including sync, compatibility, divergence and conflict-avoidance involvement |
| Downstream | A project consuming NeoPi; independent of upstream involvement |
| Duplicate | The same underlying request; reconcile useful new context into the canonical issue before closure |
| Scribble / idea / spec | Undeveloped thought in Discussions / proposed improvement to grill / concrete implementation specification |
| Experiment | Work isolated on an `experimental/` branch pending an owner integration decision |
| Acceptance | The full requested contract, not merely a merged linked PR or implementation claim |

PR: a unit of tangible change the owner can feel when she runs the build.
