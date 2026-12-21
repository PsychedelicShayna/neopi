# Keybindings

Run `/hotkeys` inside an `omp` session for the built-in shortcut reference. Application-action rows reflect remaps loaded from disk; navigation/editing examples use fixed chords. This is not an inventory of extension-registered shortcuts.

Base editor, input, and selector actions use `tui.editor.*`, `tui.input.*`, and `tui.select.*`; application actions use `app.*`. Definitions live in `packages/coding-agent/src/config/keybindings/tui-keybindings.ts` and `packages/coding-agent/src/config/keybindings/app-keybindings.ts`; the keymap that loads `keybindings.yml` and matches keys is `packages/coding-agent/src/config/keybindings/keybindings.ts`.

The `tui.select.*` actions (`up`, `down`, `pageUp`, `pageDown`, `confirm`, `cancel`) drive every list: pickers, menus, settings pages, dialogs and the setup wizard. The `tui.editor.*` actions and `tui.input.newLine` drive every text field, the prompt included; `tui.input.submit` submits single-purpose inputs (renames, labels, form fields). Home/End, Space, Tab and ←/→ in lists, and Alt+Enter as a new line in fields, stay fixed. Key hints and button tooltips show the keys you bound.

## Customize keybindings

User remaps live in `~/.omp/agent/keybindings.yml`. The file is a YAML mapping whose keys are keybinding action IDs and whose values are either one chord string or an array of chord strings. It is not read from `~/.omp/agent/config.yml`, and there is no nested `keybindings` object.

With a named profile, bindings from the default profile's agent directory are loaded first and the active profile's `keybindings.yml` overrides them action by action. The inherited file is read-only during that profile's startup.

```yaml
app.model.cycleForward: Ctrl+P
app.model.selectTemporary: Alt+P
app.plan.toggle: Alt+Shift+P
```

Chord names are case-insensitive and use the same notation shown in the UI, such as `Ctrl+P`, `Alt+Shift+P`, `Shift+Enter`, and `Ctrl+Backspace`. Modifier order does not matter (`Shift+Ctrl+P` is `Ctrl+Shift+P`), `Esc`/`Return` mean `Escape`/`Enter`, and a symbol typed with Shift is written as the symbol itself: `?` and `Shift+?` are the same key.

Set an action to an empty array to disable it:

```yaml
app.history.search: []
```

## Common action IDs

| Action ID                    | Default                                                               | Meaning                                                                                                                                                                              |
| ---------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `app.interrupt` | `Ctrl+C` | Cancel active work, including a pending ask, without quitting or clearing the draft |
| `app.navigation.dismiss` | `Esc` | Leave the current view or Vim mode; does not cancel active work |
| `app.agent.menu` | `Ctrl+D` | Open the Agent Menu from an empty composer, or force exit once teardown is committed |
| `tui.editor.deleteCharForward` | `Delete`, `Ctrl+D` | Delete the character forward (`Ctrl+D` opens the Agent Menu from an empty composer) |
| `tui.editor.redo` | `Ctrl+R`, `Alt+U` | Redo an undone edit in Vim Normal mode |
| `app.model.cycleForward`     | `Ctrl+P`                                                              | Cycle role models forward                                                                                                                                                            |
| `app.model.cycleBackward`    | `Shift+Ctrl+P`                                                        | Cycle role models backward                                                                                                                                                           |
| `app.model.selectTemporary`  | `Alt+P`                                                               | Open the session-only model picker (`/model`): Big Pickle by default, or Small picker via `models.sessionPicker` |
| `app.model.select`           | `Alt+M`                                                               | Open the role-management hub (`/roles`)                                                                                                                                                |
| `app.settings.open`          | `Alt+S`                                                               | Open Settings without changing the draft |
| `app.plan.toggle`            | `Alt+Shift+P`                                                         | Toggle plan mode                                                                                                                                                                     |
| `app.history.search` | `Ctrl+H` | Search prompt history. Kitty and xterm modifyOtherKeys can distinguish `Ctrl+H` from Backspace. If your terminal sends the same byte for both, Backspace keeps editing the draft; remap this action to an unused key. |
| `app.navigation.back`        | `Ctrl+O`                                                              | Return to the previously visited menu (with its state) or the conversation; see [Menu navigation](#menu-navigation)                                                                 |
| `app.navigation.forward`     | `Ctrl+I`, `Alt+O`                                                     | Go forward in the menu history. `Ctrl+I` arrives distinct from `Tab` only under the Kitty keyboard protocol or xterm modifyOtherKeys; `Alt+O` works everywhere                       |
| `app.tools.expand`           | `Alt+E`                                                               | Toggle tool-output expansion                                                                                                                                                         |
| `app.tools.toggleVisibility` | `Ctrl+Shift+O`                                                        | Show or hide tool activity                                                                                                                                                           |
| `app.ask.hide`               | `Alt+H`                                                               | Hide a pending `ask` question to one line and hand the keys to the composer (the Hide button in Tern); the same key shows it again from the ask or the composer, as does `Enter` on the hidden row |
| `app.ask.cancel` | `Alt+X` | Dedicated alternative to `Ctrl+C` to cancel a pending ask. `Esc` returns focus to the composer without cancelling. |
| `app.ask.note` | `N`, `Alt+N` | Add or edit a note on the highlighted `ask` option; dropdowns use the first key that does not type text, since letters jump to options. |
| `app.thinking.toggle`        | `Ctrl+T`                                                              | Toggle thinking-block visibility                                                                                                                                                     |
| `app.thinking.cycle`         | `Shift+Tab`                                                           | Cycle thinking level                                                                                                                                                                 |
| `app.editor.external`        | `Ctrl+G`                                                              | Edit the draft in `$VISUAL` / `$EDITOR`                                                                                                                                              |
| `app.message.followUp`       | `Ctrl+Q`, `Ctrl+Enter`                                                | Queue a follow-up message                                                                                                                                                            |
| `app.message.chain`          | `Ctrl+Alt+C`                                                          | Send the composer text through the active post-processing chain (see `/chain`); asks which chain when none is active |
| `app.chain.skipStep`         | `Ctrl+Alt+S`                                                          | While a chain runs, skip its current step: that step's input passes on to the next step unchanged. Each press skips one step and never aborts. `Ctrl+C` aborts the chain without sending. |
| `app.repl.toggle`            | `Alt+Shift+R`                                                         | Toggle REPL mode between the agent and the last kernel (see `/repl`)                                                                                                                 |
| `app.repl.execute`           | `Ctrl+Q`, `Ctrl+Enter`                                                | In REPL mode, run the composer in the selected kernel; outside REPL mode these chords stay follow-up                                                                                 |
| `app.message.dequeue`        | `Alt+Up`, `Shift+Up`                                                  | Dequeue a queued message back into the editor                                                                                                                                        |
| `app.btw.inject` | `Alt+I` in the `/btw` answer sheet | Send a `/btw` answer's steering prompt to the main session (needs `btw.inject`); in the main composer `Alt+I` opens the IRC client. |
| `app.retry` | `Ctrl+Alt+R` | Retry the last failed assistant turn |
| `app.display.reset`          | `Alt+L`                                                               | Reset terminal display                                                                                                                                                               |
| `app.clipboard.copyLine`     | `Alt+Shift+L`                                                         | Copy the current line                                                                                                                                                                |
| `app.clipboard.copyPrompt`   | `Alt+Shift+C`                                                         | Copy the whole prompt                                                                                                                                                                |
| `app.clipboard.pasteTextRaw` | `Ctrl+Shift+V`, `Alt+Shift+V`                                         | Paste clipboard text without collapsing it                                                                                                                                           |
| `app.clipboard.pasteImage`   | Linux: `Ctrl+V`; macOS: `Ctrl+V`, `Cmd+V`; Windows: `Ctrl+V`, `Alt+V` | Paste from the clipboard (image preferred, text fallback)                                                                                                                            |
| `app.stt.pushToTalk` | `Space` | Hold to record and release to transcribe. Remap this action or set it to `[]` to disable push-to-talk without disabling speech-to-text. |
| `app.stt.toggle`             | `ctrl+space` (reserved)                                              | Record a complete utterance for native xAI transcription. Press once to record and again to stop; pauses never split the recording. Uses existing xAI credentials independently of configured dictation. Ctrl+Space is system-reserved: user overrides of this binding are ignored, Ctrl+Space is stripped from every other binding, and extension shortcuts on it are refused. |
| `app.dictation.toggle`       | `ctrl+alt+space`                                                      | Toggle the configured Dictation model. The separate Space-hold gesture also uses this pipeline and requires `stt.enabled`: hold Space to talk, release to stop. Press Backspace while holding Space to latch the recording; after releasing, tap Space or Backspace to stop. Neither route stops a Ctrl+Space recording. |
| `app.live.toggle`            | `Ctrl+L`                                                              | Start or stop live voice mode (same as `/live`). The composer stays usable during the call; your speech types into it.                                                                |
| `app.live.mute`              | `Alt+Shift+M`                                                         | Mute or unmute the microphone during live voice mode                                                                                                                                 |
| `app.live.destination.cycle` | `Ctrl+Alt+L`                                                          | During live voice mode, cycle where Enter sends composer text: main agent (default) → voice agent only → both. Slash, `!`, and `$` commands always go to the harness. The status-line mic shows `voice` or `both` when not sending to the main agent. |
| `app.agents.hub`             | `Alt+A`                                                               | [Open the Agent Hub](./agent-hub.md); in its roster, `Shift+R` restarts the selected live advisor. |
| `app.session.delete` | `Backspace`, `Delete` | Ask to delete the selected session in the resume picker; a key that also deletes backward edits a typed search query instead |
| `app.irc.viewer` | `Alt+I` | [Open or close the IRC client](./agent-hub.md#irc-client) |
| `app.irc.traffic` | `Alt+Shift+I` | Open IRC Traffic at the newest message |
| `app.irc.quickReply` | `Alt+R` | From the main composer, reply to the latest IRC notification, or open the ordinary IRC client if there was none. In IRC, reply to the selected message's room or privately to its sender. Esc closes quick reply without discarding the draft. |
| `app.sidebar.toggle` | `Alt+T` | [Open and focus the side panel](#side-panel-views); Tab cycles Todo, Agents, and IRC |
| `app.tree.previousBranch`    | Unbound                                                               | Jump to the previous visible branch in `/tree` ([details](./tree.md))                                                                                                                |
| `app.tree.nextBranch`        | Unbound                                                               | Jump to the next visible branch in `/tree` ([details](./tree.md))                                                                                                                    |
| `app.links.hint` | Unbound | Tag visible extension links to pick them; press the binding again or `Page Up` to browse all. Assign a binding in keybindings; NeoPi retains `Alt+O` for menu history forward. |
| `app.transcript.copyMode` | `Ctrl+\` `Ctrl+N` (in Vim Normal mode) | Open [copy mode](#copy-mode) over the whole transcript. The two keys are an ordered sequence pressed while the composer is in Vim Normal mode; neither does anything alone. Rebind it with a space-separated pair such as `"ctrl+\\ ctrl+n"`. |
| `app.approval.approve` | `Ctrl+Enter`, `Ctrl+Q` | Approve a pending tool call; `Ctrl+C` denies. |
| `app.local.open` | `Alt+G` | Pick a session local file for the external editor. |
| `app.session.pin` | `Alt+K` | Pin the selected resume-picker session. |
| `app.session.unpin` | `Alt+Shift+K` | Unpin the selected resume-picker session. |

`Ctrl+G` opens `$VISUAL` / `$EDITOR` with the currently painted terminal viewport above `<!-- omp:message starts here -->`. The visible conversation and status are reference only: saving sends just the text below that marker back to the composer. Keep the marker intact; removing it leaves the original draft unchanged.

In the `/spawn` multiline assignment editor, `Ctrl+G` instead opens just the
assignment. For bare `/spawn`, `Esc` returns from a field editor to the launch
screen; `Ctrl+C` cancels the launch. See [launch an agent yourself](./task-agent-discovery.md#launch-an-agent-yourself).

Inside either session-model picker, press the configured `app.model.selectTemporary` shortcut again (normally `Alt+P`) to switch between the session model and a temporary Task-subagent override. The Task target has a red frame and a session-only cue; it does not change saved role assignments.

Model hubs open from cache. Moving the sidebar highlight does not start discovery; entering a provider refreshes it only when its catalog is stale. In the fullscreen hub, `Alt+R` forces a refresh of the current provider (including command-backed credentials), and `Ctrl+R` refreshes all catalogs where available. Cached rows remain usable during discovery. See [Models](./models.md#assigning-roles) for the background cadence and staleness settings.

### Agent Menu

`Ctrl+D` opens the Agent Menu from an empty startup or main composer; with text in the composer it deletes forward instead. A rebinding of `app.agent.menu` that does not also bind forward-delete can open the menu with a draft. **Detach from Agent** and **Reattach to Agent** are disabled pending NeoCore. **Shutdown Agent** is selected by default and runs the same graceful close as `/exit`. **Restart Agent** runs `/restart`. **Force Shutdown** restores the terminal and exits immediately without waiting for normal teardown. Use Up/Down (`j`/`k` with Vim mode), Enter to choose, and Esc or `q` to return without taking action.

While `/exit` still waits for confirmation, `Ctrl+D` opens the menu normally. Once teardown is committed, `Ctrl+D` restores the terminal and exits with status 130 without opening the menu, even during final process cleanup. `Ctrl+C` never exits. If you customized `app.exit`, move that binding to `app.agent.menu`; `app.clear` has been removed. Move an old Escape remap from `app.interrupt` to `app.navigation.dismiss` if you want it to stay a navigation key.

## Menu navigation

Vim navigation is **off by default**. Enable **Vim Navigation and Editing** in `/settings` (Interaction → Input), or set `tui.vimMode: true`, to use the Vim motions below across menus, pickers, lists, overlays and viewers. The same setting enables [modal composer editing](#vim-editing-mode); there is no separate menu toggle. Changes apply to open menus as well as newly opened ones.

Without Vim mode, arrows, PageUp/PageDown, Home/End, Enter, Esc, `/` search focus, context switching and menu history remain available. Printable Vim motion keys are not intercepted as navigation, and Vim-only motion hints are hidden. Surface actions such as Space activation remain available in either mode. Menus normally open in navigation, not a text field; the search-first exceptions below are unchanged.

| Keys | Action |
| --- | --- |
| `j` / `k` | Next / previous row |
| `h` / `l` | Surface-dependent: switch pane, collapse/expand, reorder, or adjust a value (the hint line names it) |
| `Ctrl+D` / `Ctrl+U` (`tui.select.halfPageDown` / `halfPageUp`) | Half page down / up where the surface owns those keys; PageDown / PageUp move a full page. The interactive agent menu binding defaults to `Ctrl+D`. |
| `gg` / `G` (also `tui.select.first` / `last`: Home / End) | First / last row |
| `Ctrl+E` / `Ctrl+Y` (`tui.select.scrollDown` / `scrollUp`) | Scroll the view one line; the selection stays put until the next motion |
| `Space` (`tui.select.toggle`) | Toggle a checkbox or existing radio control, or confirm a nondestructive single-choice row; destructive and credential actions require Enter |
| `Tab` / `Shift+Tab`, also `Ctrl+N` / `Ctrl+P` (`tui.select.nextContext` / `prevContext`) | Next / previous tab, section, or focus region; an existing surface-specific binding takes precedence |
| `/` (`tui.select.search`) | Focus the search or filter field |

While a search, rename, or form field has focus, every printable key (including `h`, `j`, `k`, `l`, `g`, `/`, Space) types literally and the field keeps its editing keys. Search fields consume navigation keys while editing: arrows and page keys do not move the list. Enter confirms the pattern and returns to navigation without activating a result; Esc clears the search and returns to the unfiltered list. Press `/` again to edit the retained pattern. Rename and form fields keep their own submit/cancel behavior. Esc on a nested page returns to its parent; Esc at the root closes.

The prompt-history search (`Ctrl+H` by default) and move-path chooser are search-first exceptions: their text field opens focused. With Vim mode enabled, pure viewers use `j`/`k` and `Ctrl+E`/`Ctrl+Y` to scroll a line, half/page keys for larger movement, and `gg`/`G` for top/bottom. Ordinary arrow, page and boundary navigation does not require Vim mode.

With Vim mode enabled, advisor, chain, and persona roots use `h`/`l` to switch between their list and preview; the preview accepts viewer motions, and Enter on the list opens a detail page. Existing radio-with-editor rows keep Space activation and Enter editing in either mode. Inside nested configuration pages, Vim `h` returns to the parent and `l` opens a navigable child, never an action; ordinary arrow/context keys and Esc remain available without Vim mode.

In `/agents`, Tab and Shift+Tab switch between the roster and the definition without closing the draft or moving the selected field. Enter on an agent focuses its definition; Enter on a field edits it. Press `n` from navigation to start a new agent. Search and edit fields keep Tab and printable keys for text entry.

In model Roles, Vim `y`/`Y`/`p` copy an entry, copy its fallback chain, or append copied entries. `Alt+Y`, `Alt+Shift+Y` and `Alt+P` provide the same actions in either mode.

Ask choices use ordinary list paging unless the selected answer's preview is taller than the viewport. For that oversized preview, PageUp/PageDown keep reading its content; row motions still change the choice. With Vim mode enabled, half-page motions also change the choice, and `Ctrl+E`/`Ctrl+Y` scroll the viewport without selecting or submitting an answer.

In Ask, `a` adds a separate note to the highlighted offered option without selecting it. Repeat it for more notes, including on options you will not choose. `A` edits that option's latest note; submitting an empty edit removes that note. `n` keeps the existing single answer-level note. Option notes stay attached to their original labels when selections change and are included in review and the agent's answer.

Nested configuration pages are history visits too. Back/forward inside an open menu restores its page without closing it. Tabs, sections, panes, and reply-field focus are contexts saved in the current snapshot, not extra visits. Blocking approvals and authentication challenges are not history destinations and cannot be dismissed or replayed by history. A focused prompt reports “Finish or cancel the prompt first”; a custom view reports “Close this view first (Esc)” because its one-shot result cannot be replayed. Two-press destructive confirmations are discarded on departure, never revived.

One-shot custom dialogs are excluded from history even when built in: the `/move` directory chooser, annotation source/code/text review dialogs, plan-save path chooser, experiment dashboard, and interactive shell. Their internal controls still follow the menu or literal-text contract; history never replays a filesystem action, review result, save, or live shell command. Plan approval is likewise a blocking decision, not a history destination.

Native TSP lists and pickers retain selection, filtering, and history. Their terminal consumer owns scrolling and the protocol does not expose a viewport position, so `Ctrl+E`/`Ctrl+Y` cannot scroll their native viewport independently; they never move the selection as a substitute. Native viewers forward line, page, and start/end requests, but half-page and absolute viewport restoration are unsupported. Native Git diffs also cannot restore a hunk cursor/range. ANSI menus and viewers support the full navigation and viewport contract.

`Ctrl+O` and `Ctrl+I` walk a timeline of visited views: each reopenable menu and return to the conversation is an entry. Esc out of `/statusline`, press `Ctrl+O`, and `/statusline` reopens where you left it; `Ctrl+I` returns to the conversation. Opening a menu from an older position adds it at the newest end without dropping the newer entries, and `Ctrl+O` from that new menu first returns to where you opened it: after `Ctrl+O` from `/statusline` back to the conversation and opening `/model`, `Ctrl+O` returns to the conversation, `Ctrl+I` to `/statusline`, and `Ctrl+I` again to `/model`.

### Menu search

Press `/` to enter pattern mode. Results preview the last valid draft live; Enter confirms the pattern and returns to navigation without activating a result. Arrows, Tab and Ctrl-keys stay in the field while typing; they cannot switch panes or move results. Esc cancels the draft and restores the confirmed pattern. With Vim enabled, the first Esc leaves Insert mode and the next cancels editing. Ctrl+C clears the search immediately. A native Close action leaves the focused search in one action in either mode. Leaving the field without Enter discards its edits.

In settings, Esc restores the tab, section sidebar focus, selected setting and scroll position from before `/`. After confirmation, the footer shows navigation hints instead of pattern-entry hints; Vim half-page and boundary motions appear only when Vim mode is enabled.

Ordinary patterns use fuzzy matching, but punctuation-bearing words match their literal spelling rather than losing punctuation: `.{1000}` does not search for `1000`. Use `/pattern/` for **Vim search syntax, very-magic by default**. From navigation, type `//^claude/` then Enter: the first slash opens the field, and `/^claude/` is the pattern. The existing `/pattern` and `re:pattern` forms use the same dialect. Invalid or unsupported expressions show an inline error, retain the last valid preview, and cannot be confirmed.

| Pattern text | Meaning |
| --- | --- |
| `/live\|voice/` or `re:live\|voice` | Match either `live` or `voice` (the pattern contains a bare pipe) |
| `/<voice>/` | Match the whole word `voice`, not `revoice` |
| `/^(live\|voice)\s\d+$/` | Bare groups/alternation, whitespace, one or more digits |
| `/\CVoice/` / `/\cVoice/` | Case-sensitive / case-insensitive matching (the default is insensitive) |

Very-magic mode treats punctuation such as `|`, `()`, `+`, `?`, and `{n,m}` as operators without backslashes. `<` / `>` mark word start/end; `\d`, `\w`, and `\s` remain character classes. Escape punctuation to match it literally. Use `\m` inside a pattern for Vim's default-magic dialect (`/\m\(live\|voice\)`); `\M` and `\V` select nomagic and very-nomagic modes. These menu patterns do not change the ECMAScript `re:` syntax used by saved model selectors.

Supported search atoms:

- Literal text, dot, anchors, alternation, capturing and noncapturing groups (`%(` in very-magic, `\%(` in default-magic), backreferences `\1`–`\9`, and word boundaries. Default-magic `^` / `$` are literal away from branch boundaries.
- Greedy and lazy repetition: `*`, `+`, `?` / `=`, `{n,m}` and `{-}` / `{-n,m}` in very-magic; the corresponding Vim backslash forms in default-magic.
- Vim character classes `\a`, `\l`, `\u`, `\d`, `\x`, `\o`, `\h`, `\w`, `\s`, `\p` and their uppercase complements; `\l` and `\u` remain case-specific. Collections support ranges, negation and POSIX classes (`alnum`, `alpha`, `blank`, `cntrl`, `digit`, `graph`, `lower`, `print`, `punct`, `space`, `upper`, `xdigit`, `return`, `tab`, `escape`, `backspace`). Collection escapes follow Vim: `[\d]` matches a literal `d`, not a digit.
- Postfix lookaround (`@=`, `@!`, `@<=`, `@<!` in very-magic; `\@…` in default-magic), case flags, magic switches, and `\zs` / `\ze` for row membership. Menu search tests whether a row matches; it does not expose match-span boundaries.

This is not a complete Vim engine. Unknown atoms, numeric/positional `%` atoms, atomic `@>` groups, conjunction/replacement atoms, and collating/equivalence collections are rejected rather than silently interpreted as literal letters.


## Side panel views

`Alt+T` (`app.sidebar.toggle`) opens the side panel and gives it keyboard focus, showing Agents by default or the last view you chose. With the panel open, `Alt+T` moves focus back and forth between the panel and the transcript; clicking inside the panel also focuses it. The selected view persists as `sidebar.view`.

While the panel has focus:

| Key | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Next / previous view: Todo → Agents → IRC (right-click cycles too) |
| `↑` / `↓` | Select the previous / next agent or message (Todo scrolls) |
| `→` / `Enter` | Open the selection: an agent's transcript, or the selected message in the IRC client |
| `←` / `Esc` / `Ctrl+C` | Return focus to the transcript; the panel stays open |
| `q` | Close the panel |
| `i` | Agents: message the selected agent (fills `/irc <agent> ` in the composer) |
| `r` / `x` | Agents: revive / kill the selected agent, as in the Agent Hub |
| `f` | Agents: filter popup; arrows move, `Space` toggles a filter, autoscroll or the sort direction live, `Esc` closes |
| `?` | Help: navigation keys and the panel's own keys |

With Vim navigation (`tui.vimMode`), `j`/`k`, `h`/`l`, `gg`/`G`, `Ctrl+U`/`Ctrl+D` and `Ctrl+E`/`Ctrl+Y` work as they do in menus. Two digits jump by percentage (`3` `0` jumps to 30%). The bottom of the focused panel lists only the current view's own keys and `?`.

Wide terminals dock the panel beside the chat; below `sidebar.splitAt` it opens fullscreen, where returning focus to the transcript closes it. With `tui.mouse` on, drag the divider to resize the docked panel; the width is kept as `sidebar.width.columns`, and right-clicking the divider returns to the ratio and bounds (`sidebar.width.*`). While docked, Todo replaces the todo list above the editor and Agents replaces the pinned subagents list; each comes back when the panel closes or switches views. Other activity rows, such as waiting on subagents, stay where they are.

The Agents view starts with running subagents and advisors. Its bottom filter row shows and toggles running, idle, parked, advisors, ended agents, and autoscroll; click a control (`tui.mouse` is required when docked) or press `f`, whose popup also holds the sort direction. Filters and autoscroll are remembered. The **Agent order** appearance setting (`sidebar.agents.order`) puts the latest state changes at the bottom by default, or at the top. Parked agents stay grouped and a revived agent returns to the newest end of its new group. Autoscroll pauses while an agent is selected.

Clicking a subagent opens its transcript; clicking it again or clicking empty panel space returns to the main session. Advisors and aborted agents open their read-only transcripts in the Agent Hub. Clicking an IRC message opens that message in the IRC client.

### Click to dictate in Tern

With `stt.enabled` on, the native composer shows a microphone beside Send. Click it to start recording without holding a key. While the speech model loads, the button shows **Starting…**; click it again to cancel. Once it changes to **Recording · Stop**, click it to stop, then wait for **Transcribing…** to finish.

Dictation started with this button stays in the draft, regardless of `stt.submitTrigger`. Review or edit the text, then press Enter or click Send. While dictation is recording or transcribing into the draft, Enter and Send do nothing.

For live English transcription, select **Nemotron 0.6B (live streaming, English)** in `omp setup speech`, or set `modelRoles.dictation` to `local/nemotron-streaming-en-0.6b`. Words appear in the draft while you speak. The first recording waits for the model to load before opening the microphone; start speaking when the button says **Recording · Stop**. Later recordings reuse the loaded model. See [local speech models](local-models.md#speech-to-text) for download and language details.
## Recover a cleared prompt

Press `Ctrl+C` to clear an unsent composer draft, then `Up` to recall it. Older drafts and submitted prompts share the existing Up/Down navigation. Recalled drafts remain editable and are never sent until you submit them.

Cleared drafts preserve whitespace, collapsed pastes, and image attachments in the current editor's bounded history (100 entries). They are not written to persistent prompt history and do not appear in prompt-history search. Closing the process discards these canceled drafts; the separate save-on-exit behavior still applies to text currently in the composer. This is not a per-agent stash: history follows the editor, including when Agent Hub changes focus.

The existing double-`Ctrl+C` exit behavior is unchanged. Empty clears do not add history entries.

Recovery is on by default. Turn off **Recall Cleared Drafts** in `/settings` under Interaction > Input, or set `composer.recallClearedDrafts: false`. This takes effect on the next clear without restarting; previously retained drafts remain in history until evicted or the editor closes.

On Windows Terminal, `Ctrl+V` may be handled by the terminal paste command before `omp` sees it; use the `Alt+V` fallback when clipboard image paste appears to do nothing. When the clipboard holds no image, `app.clipboard.pasteImage` pastes the clipboard text instead, so hosts that deliver only this chord (VS Code's integrated terminal when configured to forward `Ctrl+V`, Windows clipboard history via `Win+V`) work for both payload kinds. Windows Terminal also swallows `Ctrl+Enter`, so the `app.message.followUp` chord also binds `Ctrl+Q` — the same chord GitHub Copilot CLI uses — and the same chord submits the agent dashboard's new-agent description and hook-editor prompts. If your existing `keybindings.yml` already assigns `Ctrl+Q` to another action, that user remap wins and follow-up keeps `Ctrl+Enter` unless you explicitly bind `app.message.followUp`.

Terminals that implement OSC 5522 enhanced paste can send clipboard MIME data directly to `omp`; image pastes are attached as `[Image #N]`, while text/plain paste events keep normal paste behavior. When OSC 5522 is unavailable, bracketed paste still handles text, and a pasted single image-file path is loaded as an image when the file is readable from the `omp` host.

Older unqualified action names are migrated when `keybindings.yml` is loaded, but new docs and new configs should use the namespaced action IDs above. Existing `keybindings.json` files are still accepted and migrated to `keybindings.yml`; `keybindings.yaml` is also accepted.

## Vim editing mode

Off by default. Turn it on with **Vim Navigation and Editing** in `/settings` (Interaction → Input), or set it directly. This single setting also enables the [menu and viewer Vim motions](#menu-navigation) and modal editing in search composers:

```yaml
tui.vimMode: true
```

Each prompt starts in Insert mode, or in Normal mode with **Vim Start Mode** (`tui.vimStartMode: normal`): at startup, after every message you send, and in dialog text boxes. `Escape` switches to Normal mode; the prompt border changes color to show the mode (bash/python mode colors take precedence). The software cursor underlines the current character in Insert mode and uses a block in Normal mode; at line end Insert uses a bar, and Visual mode highlights the selection. The terminal cursor shape is set via DECSCUSR to a bar in Insert and a block in Normal/Visual, and restored on exit. This is a useful subset of Vim, not a full implementation.

The status line also shows the mode, the command being typed, and multi-line Visual selection size. **Vim Mode Indicator** (`tui.vimModeDisplay`) selects `text` (default), `icon`, or `none` (hides the mode). **Vim Show Command** (`tui.vimShowCommand`, on by default) echoes a half-typed command like Vim's `showcmd`, so `15d` shows before its last `d`; it shows even when the mode is hidden. Turn it off to hide it.

Text boxes in dialogs use the same Vim mode: ask-form textareas, one-line text fields, "Other" answers, and option notes, and the ask tool's typed answers and extension text prompts. There `Escape` first leaves Insert mode, and only a second `Escape` closes the note, hands the keys back to the composer, or cancels the prompt. Password fields stay plain. The terminal cursor shape follows whichever box has the keys. On an ask form's option rows and Submit, `j` and `k` move down and up like the arrow keys, and in a text box in Normal mode they leave it from its last or first line. A dropdown keeps `j` and `k` for its letter type-ahead; use the arrow keys there.

| Mode        | Enter with              | Leave with                             |
| ----------- | ----------------------- | -------------------------------------- |
| Insert      | `i` `a` `I` `A` `o` `O` | `Escape`                               |
| Normal      | `Escape` from Insert    | any Insert-mode key                    |
| Visual      | `v`                     | `Escape`, or an operator (`y` `d` `c`) |
| Visual line | `V`                     | `Escape`, or an operator (`y` `d` `c`) |

### Normal mode

| Keys                                | Meaning                                                                                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `h` `j` `k` `l`                     | Move by character and line (arrow keys work too). Vertical motions, including `-` and `+`, stop at the draft boundaries instead of loading a different prompt. |
| `gj` `gk`                           | Move by screen row through a wrapped line, keeping the screen column (`j`/`k` move by whole lines, as in Vim)                                                                     |
| `0` `^` `$`                         | Line start / first non-blank / line end                                                                                                                                           |
| `-` `+` `_`                         | Previous / next / current line, on its first non-blank; linewise under an operator (`d-`, `c+`, `2d_`)                                                                            |
| `w` `b` `e` `ge` / `W` `B` `E` `gE` | Move by word / whitespace-delimited WORD, across lines like Vim (an empty line counts as a word)                                                                                  |
| `f` `F` `t` `T` + char              | Find / till that character on the line (`;` repeats, `,` reverses)                                                                                                                |
| `gg` `G`                            | First line, last line, on its first non-blank (`5gg` and `5G` jump to line 5)                                                                                                     |
| `1`–`9` prefix                      | Repeat a motion or operator, e.g. `3w`, `5j`, `2dd`                                                                                                                               |
| `i` `a` `I` `A`                     | Insert before / after cursor, at line start / line end; a count repeats the typed text (`3ix` types `xxx`)                                                                        |
| `o` `O`                             | Open a line below / above and insert (`2ofoo` opens two)                                                                                                                          |
| `gi`                                | Insert where Insert mode was last left                                                                                                                                            |
| `x` `X`                             | Delete the character under / before the cursor                                                                                                                                    |
| `D` `C` `Y`                         | `d$`, `c$`, and `yy` (`2D` deletes to the end of the next line)                                                                                                                   |
| `s` `S`                             | Substitute: `s` is `cl` (`3s` changes three characters), `S` is `cc` (`2S` changes two lines)                                                                                     |
| `r` + char                          | Replace the character under the cursor (`3rx` replaces three)                                                                                                                     |
| `R`                                 | Replace mode: typed characters overwrite until Escape                                                                                                                             |
| `~`                                 | Toggle the case of the character under the cursor and move right (`3~` toggles three)                                                                                             |
| `%`                                 | Jump to the matching `()` `[]` `{}` `"` `'` on or after the cursor. Quotes stay on the line; brackets can cross lines. With a count, `50%` goes to that percentage of the buffer. |
| `{` `}`                             | Previous / next paragraph (blank-line boundary)                                                                                                                                   |
| `J` `gJ`                            | Join lines; `J` drops the indent of the following line (an empty line joins without a space), `gJ` keeps all whitespace                                                           |
| `>>` `<<`                           | Indent / outdent by two spaces (`3>>` shifts three lines; `>}` shifts a motion). Empty lines are left alone.                                                                      |
| `d` `y` `c` + motion                | Operate over a motion, e.g. `dw`, `d$`, `yb`, `cw`; a multi-line delete that starts in the indent becomes linewise, as in Vim                                                     |
| `g~` `gu` `gU` + motion             | Toggle / lower / upper case over a motion or text object (`gUiw`); doubled (`gUU`, `guu`, `g~~`) for whole lines                                                                  |
| `dd` `yy` `cc`                      | Linewise delete / yank / change; `cc` keeps one empty line and stores the old lines whole, so `p` puts them back as lines                                                         |
| `d` `y` `c` + text object           | Operate over a text object, e.g. `diw`, `ca(`, `ci"`, `dap`                                                                                                                       |
| `p` `P` / `gp` `gP`                 | Put after / before the cursor; `gp` and `gP` leave the cursor just past the put text                                                                                              |
| `"x` prefix                         | Use register `x` for the next yank, delete, or put (see [Registers](#registers))                                                                                                  |
| `u` `Ctrl+R`                        | Undo / redo, with counts (`3u`); a whole Insert session, or a whole `.`, is one step, and the cursor returns to where the change began                                            |
| `/` `?`                             | Open prompt-history search, the same one `Ctrl+R` opens                                                                                                                           |
| `:`                                 | On an empty prompt, start a slash command: types `/` in Insert mode, so the command menu opens. With a draft it does nothing                                                      |
| `.`                                 | Repeat the last change, including text typed in the Insert session it opened; a count replaces the original one (`3.`)                                                            |
| `gv`                                | Reselect the last Visual selection                                                                                                                                                |

### Text objects

A text object follows an operator (`diw`) or extends a Visual selection (`viw`). `i` takes the inside, `a` takes the surroundings; counts apply, e.g. `d2aw`.

| Object              | Covers                                                                 |
| ------------------- | ---------------------------------------------------------------------- |
| `iw` `aw`           | Word; `aw` also takes the adjoining whitespace                         |
| `iW` `aW`           | Whitespace-delimited WORD                                              |
| `i"` `i'` `` i` ``  | Inside the quotes on the current line (`a"` takes the quotes too)      |
| `i(` `i[` `i{` `i<` | Inside the innermost matching pair, nesting-aware and across lines; with none around the cursor, the next pair ahead, as in Vim 9.2 |
| `a(` `a[` `a{` `a<` | The same pair including its delimiters (`b` and `B` alias `(` and `{`) |
| `ip` `ap`           | Paragraph — the run of non-blank (or blank) lines, linewise            |

### Visual mode

`v` starts a character-wise selection and `V` a line-wise one; motions move the free end, and `$` extends through the line break. `y` copies the selection to the register, so `p` puts it back (the system clipboard only with `"+` or `tui.vimYankToClipboard`, see [Registers](#registers)), `d` deletes it, and `c` deletes it and drops into Insert mode. `x` deletes like `d`, `s` changes like `c`, `r` + char replaces every character, `u` / `U` / `~` lower / upper / toggle its case, and `J` / `gJ` join its lines. `X`, `D`, `Y`, `C`, `S`, and `R` act on every line the selection touches, even a character-wise one. `p` and `P` replace the selection with the register (`p` then keeps the replaced text in the register; `P` leaves the register alone). `o` jumps to the other end of the selection. `Escape` cancels.

### Registers

Yanks and deletes fill registers the way Vim's do. An unnamed `p` puts the latest one; `"x` picks another:

| Register  | Holds                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `"a`–`"z` | Named registers; `"A`–`"Z` append to them                                                                 |
| `"0`      | The last yank made without a register name                                                                |
| `"1`–`"9` | Deletes of whole lines or several lines, newest in `"1`                                                   |
| `"-`      | The last delete within a line                                                                             |
| `"_`      | Black hole: the delete is not stored anywhere                                                             |
| `"+` `"*` | The system clipboard: `"+y` copies to it and `"+p` puts it (text ending in a newline puts as whole lines) |

Text killed in Insert mode (`Ctrl+K`, `Ctrl+W`) is what an unnamed `p` puts until Vim stores something newer, and Vim's yanks and deletes stay on the kill ring for `Ctrl+Y`.

Only `"+y` and `"*y` copy to the system clipboard, as in Vim. Turn on **Vim Yanks Copy to Clipboard** (`tui.vimYankToClipboard: true`) to make every yank copy there too, as in Vim with `clipboard=unnamed`. Deletes reach the clipboard only through `"+` / `"*`.

A selection that would cut through an attachment placeholder such as `[Image #1, 800x600]` or `[Paste #2, +30 lines]` takes the whole placeholder with it, so a delete can never leave a corrupt fragment behind.

### Escape

`Escape` (or `Ctrl+[` in Vim modes) navigates without cancelling active work:

- **Insert mode** → switch to Normal mode (an open autocomplete popup gets the first Escape to dismiss it).
- **Visual mode**, or a half-typed count or operator → cancel back to a quiet Normal mode.
- **Replace mode** (`R`) → switch to Normal mode, stepping back onto the last overwritten character.
- **Normal mode with nothing pending** → dismiss autocomplete or a view, or run the configured double-Escape navigation with an empty editor. The draft is preserved.

`Ctrl+C` cancels active work in either mode without clearing the draft. In Normal mode, `u` undoes an edit and `Ctrl+R` or `Alt+U` redoes it. Neither redo chord is bound by default in Insert mode or with Vim mode off.

Vim keys do not shadow app chords: `Enter` still submits from Normal mode, and `Tab` and app shortcuts keep their normal behavior. A shortcut also cancels a half-typed command (`d`, `r`, `f`) first, so the command never carries over into the next prompt. Prompt history stays on `Up`/`Down` in Insert mode only — in Normal mode those keys are `k` and `j`, so navigating a multi-line draft never loads a previous prompt.

## Copy mode

Copy mode replays the whole session transcript fullscreen as a read-only buffer, so text that has scrolled away in a terminal without scrollback (such as Tern) can be read and copied again. With Vim editing on, press `Ctrl+\` then `Ctrl+N` (Neovim's terminal escape) while the composer is in Normal mode. The draft is left as it was. The footer shows the mode (`COPY`, `VISUAL`, `V-LINE`, `V-BLOCK`), any pending keys or search prompt, and `line:column/lines`.

| Keys | Meaning |
| --- | --- |
| `h` `j` `k` `l`, arrows | Move by character and line |
| `w` `b` `e`, `W` `B` `E` | Word motions, across lines |
| `0` `^` `$` | Line start / first non-blank / line end |
| `f` `F` `t` `T` + char, `;` `,` | Find on the line, repeat, reverse |
| `gg` `G`, `H` `M` `L`, `%`, `{` `}` | Top / bottom (with a count, that line), screen top / middle / bottom, matching bracket (with a count, that percentage), paragraphs |
| `Ctrl+D` `Ctrl+U`, `Ctrl+F` `Ctrl+B`, `Ctrl+E` `Ctrl+Y`, `zz` `zt` `zb` | Scroll half a page, a page, a line; put the cursor line at the middle, top or bottom |
| `]]` `[[`, `]u` `[u`, `]t` `[t`, `]c` `[c` | Next / previous message, prompt, tool call, code block |
| `m` + letter, `'` / `` ` `` + letter, `''` | Set a mark, jump to its line / position, jump back |
| `/` `?`, `n` `N`, `*` `#` | Search forward / backward (matches highlight as you type; an uppercase letter makes it case-sensitive), next / previous, whole word under the cursor |
| `v` `V` `Ctrl+V` | Character / line / block selection; `o` swaps its ends |
| `y` | Copy the selection and return to Normal mode; copy mode stays open |
| `yy` `Y`, `y` + motion, `y` + text object | Copy lines, over a motion, or a text object |
| `Enter` in a selection | Copy it and close copy mode |
| `q`, `Esc` | Close (`Esc` first cancels a selection or pending keys); `Ctrl+C` always closes |

Counts work with motions and `yy`. Text objects are those of the composer (`iw`, `i"`, `i(`, `ip`, …) plus `im` / `am` for the message under the cursor and `ic` / `ac` for the code block. Copied lines lose the transcript's indent; a block selection drops trailing spaces. Copies go through the same clipboard path as the composer's `y`, including OSC 52 over SSH and Tern. Editing, registers, macros and `.` are left out: there is nothing to edit.
