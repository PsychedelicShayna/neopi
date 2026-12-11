Message IRC peers or coordinate a named group. Send only when the recipient needs the message; delivery never waits for a reply.

- `send` requires a nonblank `message` and one of these destination combinations:

  |Fields|Recipient|Optional modifiers|
  |---|---|---|
  |`to`|Local peer ID or array of peer IDs (separate DMs, not a shared transcript). Literal `"all"` is equivalent to `broadcast`.|`replyTo` and `progress:true` for DMs, neither for `"all"`.|
  |`group`|Local named group.|None.|
  |`session`|Primary agent in that session.|`progress:true`.|
  |`session` + `to`|One live peer in that session; `to` MUST be a single exact peer ID string.|`progress:true`.|
  |`session` + `group`|Live agents allowed to receive in that session's named group.|None.|

  Group and intersession sends create no tracked reply waits. To answer an intersession message, use its originating session ID and add the sender's peer ID as `to` to reach them directly.
  `session` + `group: "everyone"` reaches every live, eligible agent in that conversation within the wake budget (at most 20 recipients per send). Intersession `progress:true` does not wake idle recipients. Remote peer IDs use 1–128 ASCII letters, digits, underscores, hyphens, or periods; group names are limited to 256 UTF-8 bytes.
- `sessions`: list live authorized local sessions with exact IDs, primary agent IDs, and titles when set. Titles and agent IDs never select a session. `session` is valid only for `send`.
- `broadcast`: nonblank `message` only. `{"op":"broadcast","message":"Shared update."}` addresses `everyone`; removed peers are still directly reachable.
- `create`, `add`, `remove`: `group` and one or more existing peer IDs in `members`. `{"op":"create","group":"council","members":["A","B","C"]}`. Include your own ID to receive group messages. Spawn peers before adding them.
- `leave`, `members`: `group` only. Leave the group or list its peer IDs, respectively.
- `keep`: `group` and a nonblank `reason`. Only a sole member can extend an expiring group.
- `groups`, `my_groups`: no additional fields. List all groups or just yours, respectively.

Omit unused fields. On every operation, empty or whitespace-only strings in `to`, `session`, `group`, `message`, `reason`, and `replyTo` count as omitted; so do empty `to` and `members` arrays and `progress:false`. Array elements are not blank placeholders. Required values must still be supplied.
