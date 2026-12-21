# ctl

> Inspect or control a running npi session over its control socket, including the calling session. Does not spawn a session or inject keystrokes with tmux.

## Source
- Entry: `packages/coding-agent/src/tools/ctl.ts`

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| op | string | yes | `list`, `state`, `send`, `input`, `steer`, `follow_up`, `abort`, `esc`, `slash`, `action`, `keys`, `dialogs`, `dialog_answer`, `settings`, or `rpc` |
| target | string | no | Instance id, id prefix, session id, tmux pane (`%3`), `pid:<pid>`, title, or working directory. Omit or pass `self` for your session; ignored by `list`. |
| text | string | no | Text for `send`, `input`, `steer`, `follow_up`, `slash`, one key for `keys`, or an optional path for `settings` (approval status if omitted) |
| actionId | string | no | Keybinding id for `action`; falls back to `text` |
| dialogId | string | no | `dialog_answer`: ID from `dialogs` |
| answer | unknown | no | `dialog_answer`: typed answer, e.g. `{"index":0}`, text or `"cancel"` |
| rpcType | string | no | `rpc` command name; defaults to `get_state` |
| params | object | no | `rpc` fields; defaults to `{}` |

## Outputs
The target's JSON response stays in its own text block. Diagnostics, if any, are separate. The last block and `details.status` report the outcome:

- `dispatched`: submission only. Self-targeted `abort`, `esc`, `input`, `slash`, `send` and their RPC forms (including `abort_and_restore_queue` and `abort_and_prompt`) cannot wait for their own turn to yield.
- `completed`: the control operation succeeded. Queued work or a new turn may still be running.
- `failed`: the operation or transport failed (`isError: true`). `details.exitCode` carries the CLI result; stderr alone is not a failure.

For `state`, `session` includes `model` (`provider` and `id`), `thinkingLevel`, `fastModeEnabled`, `fastModeActive`, `sessionName`, and `sessionFile` when available. `rpc get_state` also exposes the full state, including dump fields.

Use `rpc get_last_assistant_text` for the last visible reply, `rpc get_messages` for the live transcript, or `read` on `session.sessionFile` for the persisted journal. An in-memory session has no journal to read.

Read `state` before writing. A conflict means the human at the pane edited concurrently; re-read state before retrying.

The pane and control share one permission dialog, so a second selector cannot approve a different request. Only the user setting `control.approvals` permits an attributed, one-call `dialog_answer` (`true` to approve or `false` to deny). Use the current dialog ID; a stale ID is refused. Injected keys, mouse events and actions cannot choose a grant. Session and persistent grants and provider safety checks stay with the pane.

## CLI parity

CLI examples below use `T` as the target selector. Unless noted, set `target` to the same selector in the tool; `rpc` takes the command as `rpcType` and its JSON fields as `params`.

| `npi ctl` operation | `ctl` tool equivalent |
| --- | --- |
| No arguments, `list` | `list` (JSON, like `list --json`) |
| `T`, `T state`, `T status` | `state` (JSON, like `T state --json`); CLI human-readable output also shows model, effort, fast status, session name and file |
| `T send TEXT` | `send` with `text` |
| `T input TEXT`, `T slash TEXT` | `input` or `slash` with `text` |
| `T steer TEXT`, `T follow-up TEXT`, or send with `--steer` / `--follow-up` | `steer` or `follow_up` with `text` |
| `T abort`, `T esc` | `abort` cancels; `esc` navigates |
| `T action ID` | `action` with `actionId` |
| `T keys KEY …` | `keys` with one key in `text`; for a sequence, `rpc` with `rpcType: "keys"` and `params: {"keys":[{"key":"down"},{"key":"enter"}]}` |
| `T dialogs`, `T dialog-answer ID JSON` (also `dialog_answer`) | `dialogs`, `dialog_answer` with `dialogId` and `answer` |
| `T rpc TYPE [JSON]`, or `T TYPE` with no parameters | `rpc` with `rpcType` and optional `params`; hyphenated CLI shorthand names map to underscored RPC types |
| `T rpc settings_get`, `T rpc settings_set` / `settings_unset` | `settings` with optional path in `text` to read; `rpc` for layered reads and writes (`path`, `scope`, and `value` for a set) |
| `T rpc set_model` / `set_thinking_level` / `set_fast_mode` | `rpc` with `params: {"provider":"…","modelId":"…"}`, `{"level":"high"}`, or `{"enabled":true}`, respectively |
| Self-target: CLI selects the session explicitly by id or pane | Omit `target` or use `self` to read and write the calling session. It must have a published control socket; the tool never guesses another session. |
| `pipe T [--label LABEL]` | **CLI only.** `pipe` maintains a bidirectional stdin/stdout connection for event streams, subscriptions and connection-scoped services. The tool returns one response per call and closes its connection. |

## Notes
The human's draft is never overwritten. `app.suspend` and external editors are exempt.
