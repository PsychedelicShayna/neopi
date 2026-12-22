# NeoPi terminal interfaces

## Menu Navigation

Vim navigation is opt-in through `tui.vimMode` (default `false`), which also enables modal prompt and search editing. With it disabled, retain ordinary navigation and literal text editing; do not consume Vim-only motions or advertise them in hints. Read the live preference through `getMenuSearchVimMode()` in `packages/tui/src/components/menu-navigation.ts`, including in direct handlers and native adapters.

Open menus, pickers, overlays and lists in navigation unless explicitly search-first. Use `MenuKeyReader` and `MenuViewport`; `SelectList` is the reference consumer. The Vim motions below apply only with Vim mode enabled. Ordinary arrows, PageUp/PageDown, Enter, Esc, search focus, context switching and surface actions remain available independently.

| Keys | Meaning in normal navigation |
| --- | --- |
| `j`/`k` | Next/previous row. |
| `h`/`l` | Context-dependent: switch pane, collapse/expand, reorder, or adjust a value (effort). Pick one meaning per surface and show it in the hint line. |
| `Ctrl-d`/`Ctrl-u` | Half page down/up. PageDown/PageUp: full page. |
| `gg`/`G` | First/last row. |
| `Ctrl-e`/`Ctrl-y` | Scroll the view one line; the selection stays where it is. |
| `Space` | Toggle a checkbox, or soft-activate (preview without closing). |
| `Tab`/`Shift-Tab` | Next/previous context: tab, section, or focus region. |
| `/` | Focus the surface's filter or search field. |
| `Ctrl-o`/`Ctrl-i` | Back/forward through the menu history (`Alt-o` is the forward fallback where the terminal sends Tab for `Ctrl-i`). |

Text input is the exception. Focused fields keep printable keys and editing bindings literal. Search/filter fields use `MenuSearchField`: Enter confirms and retains the pattern without activating a result; Esc clears it and returns to navigation. Navigation keys MUST stay in the field while editing. `/` refocuses the active pattern. Ordinary patterns remain fuzzy; `/`-prefixed and `re:` patterns share the Vim translator in `menu-search.ts`, very-magic by default (`\m` selects default-magic), including inline errors and no matches for invalid regex. See [Menu search](../keybindings.md#menu-search) for the dialect. Rename/form fields retain their own submit/cancel contracts; the composer is out of scope.

Before binding a single printable key on a menu surface, check the table: a surface action that collides with a navigation key moves to another key rather than shadowing navigation. Leave a key unbound where its meaning would be nonsensical for that surface instead of forcing parity, and record the decision in the issue's menu inventory. Opening a single-instance menu goes through `SelectorController`'s menu registry so the menu history can return to it with its state.

For list presentation, use `resolveListState` (`packages/tui/src/components/list-state.ts`) with the true source count, visible count, and current filter error. An empty collection explains how to add the first item; a filter that removed all results explains how to clear or widen it. A blocked source reports loading, the error, or the missing prerequisite instead. If part of a source is still usable, keep those rows and show a warning. Use the resolved message in every renderer, never a selectable placeholder, and omit target-only actions until an eligible row exists.

Settings' Personality and Live Persona rows are links, not value editors. Following a link makes Settings modal immediately, including while the editor loads. The editor pins its settings target, and **Inherit** clears only that layer's selection. Its field and discard guards run before Esc returns to Settings. The original search keeps its matches and selection when the linked value changes, but rebuilds its matches if the scope changes or a result is no longer visible. Only the slash-command entry points own independent menu-history visits.

Settings shows the write scope in a separate strip under the title; its root search doesn't lock the scope. The values band shows the three file layers and the effective source for the hovered row (ANSI) or the selected row. Hover only previews; Enter, Space and Backspace act on keyboard selection. F2 opens the full, scrollable help and values when the frame is too small. A short ANSI frame gives an active editor priority over the parent tabs and inspector. When a resize shrinks a choice picker, the final viewport reveals its selected option without another keypress. Pending Apply and external edits block Close and menu history, even if the composer has focus.

Tern's native list and Preferences don't send setting-row hover events, so both follow selection. Preferences has no fixed header/footer slots: the scope tabs, dedicated values band and key hints scroll with the document. The selected row's hint repeats only the write target and effective source, separated from the description. Scroll to the top or use F2 to see all three layer values. Revisit this placement if Tern adds sticky slots or row hover.

## Editable configuration scopes

Use `ScopeSection` for menus that edit **User → Project → Session** configuration (`SettingsFileScope` IDs: `global`, `project`, `session`). Give it its own row under the title and above the body, separated by a rule. Show the active scope even on narrow layouts. Keep keyboard shortcuts in the footer, never in the title. Read-only filters and temporary destinations are not configuration scopes.

- Start in the roster or main navigation; don't insert the scope row into the Tab order. Ctrl+S advances one scope and Ctrl+Shift+S goes back, wrapping in both directions. If the row supports focus, reach it with Up from the first roster row and cycle with Left/Right there, not globally. Terminals that send both chords as the same bytes advance on those bytes; use the arrows or click a scope to go back.
- The host owns `ScopeView`: `scope`, `isLocked`, `lockReason`, `requestScope(scope)`, and `cycleScope(delta)`. `cycleScope` delegates to the same guarded `requestScope` used by pointer and native scope intents. Route focused input, nested screens, and field-local shortcuts before scope keys. While editing, filtering, confirming, generating, using an external editor, or persisting, reject scope intents even if a stale control is still actionable. A dirty draft stays bound to its original scope and concrete target until saved or discarded.
- Preflight history jumps with `MenuHistoryParticipant.menuHistoryBlockedReason` before the cursor moves. Keep pending operations attached and reject jumps that would discard a draft or leave a nested flow. Show why in the active menu on both ANSI and native, not just in the transcript the fullscreen view covers. Pages of the same pinned target may restore navigation without rewinding edits; a clean editor can return to its same-scope roster.
- Native pickers use the horizontal tabs and footer actions from `ScopeSection`; native compositions use its row and place a rule beneath it. Both feed `handleNativeEvent`; pass `PICKER_KEY` for `dockedPicker`, or the host's own local picker keypath. For async hosts, commit new rows and scope together only on success; ignore stale results after close or target change.
- Keep Session visible without a durable session. Explain unavailable writes or explicitly temporary settings; never redirect to another scope. Keep owned definitions, built-ins, and effective/inherited state distinct. Show legacy Project files as labeled paths, not extra scopes. Scope navigation must not migrate files, implicitly copy a definition, or change what is active.
- Agents, Persona, and Personality reserve Tab for roster and detail/preview movement. Do not add a focus stop or arrow navigation for the strip in these menus. A linked Settings editor keeps its scope pinned.

## Prompt generation

Use `AuthorGeneration` for attended prompt authorship. The host pins the definition destination and supplies reference and generation adapters; the panel owns the brief, selections, optional one-run author target, and cancellation. Keep the destination locked until the editable draft is explicitly saved or discarded. The author target is separate from the definition's runtime settings, and generation never writes or activates a definition.
Persona history can cross retired entries for a saved or discarded draft, or an earlier project or session. It rebuilds the roster from the current document rather than replaying the old definition or selection. A dirty editor blocks jumps out of its current destination.

## TUI Sanitization

All text displayed in tool renderers must be sanitized. Raw content (file contents, error messages, tool output) breaks terminal rendering: tabs → visual holes, long lines → overflow, paths → leak home directory.

**Rules:**

- **Tabs → spaces** via `replaceTabs()` (from `@oh-my-pi/pi-tui/text/width` or `src/utils/text-width.ts`).
- **Truncate** lines with `truncate()` (`@oh-my-pi/pi-tui/text/width`) / `truncateToWidth()` (`src/utils/text-width.ts`). Use `TRUNCATE_LENGTHS` constants (`src/utils/render-utils.ts`).
- **Shorten paths** with `shortenPath()` (`src/utils/render-utils.ts`; replaces home with `~`).
- **Preview limits** from `PREVIEW_LIMITS` (`src/utils/render-utils.ts`). No ad-hoc numbers.

**Apply to every render path**, not just the happy one:

- Success output (file previews, command output, search results).
- **Error messages** — these often embed file content (e.g., patch failure messages include unmatched lines). If a message contains file content, it needs `replaceTabs()`.
- Diff content (added and removed).
- Streaming previews.

### Streaming tool previews

Tool-call previews can have **multiple render paths**. If you add preview-only fields or depend on partially streamed args, update every path — not only the final renderer. Streamed argument buffers decode into display args via `decodeStreamedToolArgs` / `ToolArgsRevealController` (`modes/controllers/tool-args-reveal.ts`); both the live event path and transcript rebuilds must go through them — never spread provider-parsed `arguments` next to a raw `__partialJson` (parsed args lag the stream by a throttled parse window).

For the bash tool specifically:

- The pending preview may need raw `partialJson`, not just parsed `arguments`. Parsed args lag until a JSON object closes, which makes inline env assignments appear only at the end.
- Preserve preview-only fields (e.g. `__partialJson`) through `modes/controllers/event-controller.ts`, transcript rebuilds in `modes/utils/ui-helpers.ts`, and merged call/result rendering in `ui/transcript/tool-block.tsx`. Missing one path causes inconsistent previews.
- `ToolCall.#buildRenderContext()` (`ui/transcript/tool-block.tsx`) for bash must work even before a result exists — the renderer uses call args plus render context to show the command preview while streaming.
- Verify both live streaming and rebuilt transcript paths after any bash preview change. A fix in one path does not fix the other.
