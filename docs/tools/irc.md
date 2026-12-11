# irc

Send direct messages or address a named group. Groups are address lists owned by a session, not shared transcripts.

`irc` is a built-in tool. Default toolsets expose it to subagents and to top-level agents that can spawn peers. Grant `irc` in an agent's tool list (or SDK `toolNames`) to let it coordinate without `write`. An explicit IRC disable still takes precedence. Existing `write agent://<id>` direct messaging is unchanged.

Live advisors can be granted `irc` without `write`. They can join and speak in named groups under their own registry IDs (for example, `Main/advisor:architect`). Their read-only transcripts still receive no IRC messages, including member notices and group deliveries. They are not added to `everyone` by default.

## Tool operations

| `op` | Fields | Effect |
| --- | --- | --- |
| `send` | `to: string \| string[]`, `message: string`, optional `replyTo: string`, `progress: boolean` | DM one or more exact peer IDs; direct delivery never waits for a reply. |
| `send` | `session: string`, `message: string`, optional `progress: boolean` | DM the primary agent of the exact peer session; the session ID is never interpreted as a local agent name. |
| `send` | `session: string`, `to: string`, `message: string`, optional `progress: boolean` | DM a specific live agent in the exact peer session. |
| `send` | `session: string`, `group: string`, `message: string` | Send to eligible live agents in the peer session's group. |
| `sessions` | — | List authorized live sessions: exact session ID, primary agent ID, and title when set. |
| `send` | `group: string`, `message: string` | Send to the group's members that accept incoming IRC, including the sender if eligible. |
| `broadcast` | `message: string` | Send to `everyone`; `send` with `group: "everyone"` or `to: "all"` is equivalent. |
| `create` | `group: string`, `members: string[]` | Create a group with at least one registered peer; include your own ID to join. |
| `add` | `group: string`, `members: string[]` | Add one or more peers; new members receive a notice. |
| `remove` | `group: string`, `members: string[]` | Remove the specified members. |
| `leave` | `group: string` | Remove yourself. |
| `groups` | — | List all group names and sizes. |
| `members` | `group: string` | List the peer IDs in the group. |
| `my_groups` | — | List the groups you belong to. |
| `keep` | `group: string`, `reason: string` | As the sole member, extend the deletion deadline by five minutes. |

Group names are case-sensitive and use letters, digits, hyphens, or underscores; the first character must be alphanumeric. Spawn agents first, then add their IDs. Local sends return per-recipient receipts; sends to another session return one receipt without exposing group membership. Group deliveries name the sender and group and do not open tracked reply waits.

The primary, operator, and spawned agents join fixed `everyone` by default. Explicitly removing a member opts that peer out of broadcasts (including `write agent://all`) without affecting DMs or other groups. `everyone` remains even when empty. Other groups disappear when the last member leaves or is removed; idle and parked members stay, while killed or unregistered peers are removed. When a group has just one member, that member is reminded that the group expires in ten minutes unless kept or joined by another peer. If another member joins, expiry is canceled.

When session persistence is enabled, the owning session saves named groups, `everyone` opt-outs, and expiry deadlines, including extensions from `keep`. Restarting or resuming the session restores them. Parked agents can still be members; peers that are gone or killed are removed. Time offline counts toward an expiry deadline. A fork takes the group state at its fork point, and later membership edits are independent.

## Messages between sessions

On Linux, two running interactive NeoPi sessions in the same canonical project directory and under the same OS account can opt in with **Settings → Tasks → Messaging → Other NeoPi Sessions** (`task.crossInstance`). Both sessions must enable it; the sending agent also needs the `irc` tool. Use `irc` with `op: "sessions"` to see authorized peers, then send using the exact `session` ID. To reply, use the originating session ID and the sender's peer ID as `to`; omitting `to` sends to the primary. Unavailable sessions, peers or groups produce errors, never a local send.

Intersession messages arrive as agent-authored IRC. They do not grant `ctl` access or a tracked wait, and stopping the turn does not send an automatic reply. `replyTo` refers to local messages only. `progress: true` can send a passive note to a remote primary or specific peer, but not to a group. Named group delivery respects the receiving session's membership, mutes and receive permissions, does not revive parked agents, and uses the same wake budget as direct sends. Group management and operator `/irc` stay local.

`session` + `group: "everyone"` addresses every live, eligible agent in that conversation, within the peer session's wake budget. A group send to more than 20 eligible recipients fails without delivery; if fewer wakes remain than recipients, it also delivers to no one. Remote peer IDs use 1–128 ASCII letters, digits, underscores, hyphens, or periods in both directions.

The same setting separately opts the instance into the project daemon's agent mesh. When the daemon provides that mesh, `agent://peers` lists participating instances and `agent://<pid>/<id>` addresses an agent or reads its output. That mesh is not required for `irc` sends addressed by exact session ID.

The IRC Client setting controls whether you can open the operator's viewer. It does not grant the agent `irc` or change which sessions can send or receive messages. To check whether `irc` is available to this agent, see **Settings → Tools**.

## Operator `/irc`

`/irc` alone opens the [IRC client](../agent-hub.md#irc-client). Its composer sends as the operator, as do `/irc Scout <message>` (or `/irc Scout,Reviewer <message>` for several DMs), `/irc #council <message>`, and `/irc all <message>`.

- `/irc group create council Scout Reviewer`
- `/irc group list` or `/irc group mine`
- `/irc group members council`
- `/irc group add council Editor Operator`
- `/irc group remove council Editor`
- `/irc group keep council Waiting for another reviewer`
- `/irc group leave council`
