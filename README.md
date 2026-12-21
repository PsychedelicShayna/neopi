# NeoPi

A source-built coding harness for long-running, multi-agent work where the operator keeps control.

[NeoCode](https://github.com/PsychedelicShayna/neocode) is NeoPi's graphical frontend. [NeoDeck](https://github.com/PsychedelicShayna/neodeck) is its orchestration and integration frontend for cards, routines, inbox, and messaging. NeoPi itself is the terminal harness and the engine both use.

## Lineage

NeoPi is a fork of [Oh My Pi](https://github.com/can1357/oh-my-pi) by Can Bölük, itself a fork of [Pi](https://github.com/badlogic/pi-mono) by Mario Zechner. The project is MIT-licensed; see the upstream [README](https://github.com/can1357/oh-my-pi/blob/main/README.md) for the full inherited feature tour.

## Why this fork exists

NeoPi develops around an operator-driven backlog. The links below are plans and open problems, not claims that every item has shipped.

- **Advisor and watchdog crews.** Make independent reviewers configurable, reloadable, and visible without flattening their roles into the main agent ([#3](https://github.com/PsychedelicShayna/neopi/issues/3), [#5](https://github.com/PsychedelicShayna/neopi/issues/5), [#42](https://github.com/PsychedelicShayna/neopi/issues/42), [#59](https://github.com/PsychedelicShayna/neopi/issues/59)).
- **Parallel-agent lifecycle and IRC.** Treat workers, advisors, operator messages, steering, and completion as first-class lifecycle concepts rather than detached jobs ([#1](https://github.com/PsychedelicShayna/neopi/issues/1), [#11](https://github.com/PsychedelicShayna/neopi/issues/11), [#12](https://github.com/PsychedelicShayna/neopi/issues/12), [#13](https://github.com/PsychedelicShayna/neopi/issues/13), [#31](https://github.com/PsychedelicShayna/neopi/issues/31), [#42–#45](https://github.com/PsychedelicShayna/neopi/issues/42)). Use [`irc`](docs/tools/irc.md) for peer DMs and named groups ([#443](https://github.com/PsychedelicShayna/neopi/issues/443)).
- **Live voice.** Keep spoken interaction honest about ownership, delegation, transcript placement, and turn boundaries ([#22](https://github.com/PsychedelicShayna/neopi/issues/22), [#38](https://github.com/PsychedelicShayna/neopi/issues/38), [#39](https://github.com/PsychedelicShayna/neopi/issues/39), [#40](https://github.com/PsychedelicShayna/neopi/issues/40), [#41](https://github.com/PsychedelicShayna/neopi/issues/41)).
- **Model routing, roles, and fallbacks.** Make model behavior, per-role settings, loadouts, and fallback chains explicit and editable ([#8](https://github.com/PsychedelicShayna/neopi/issues/8), [#23](https://github.com/PsychedelicShayna/neopi/issues/23), [#30](https://github.com/PsychedelicShayna/neopi/issues/30), [#52–#58](https://github.com/PsychedelicShayna/neopi/issues/52), [#70](https://github.com/PsychedelicShayna/neopi/issues/70)).
- **Context control plane.** Give the operator inspectable control over assignment boundaries, compaction, telemetry, capabilities, prompts, and work contracts ([#6–#10](https://github.com/PsychedelicShayna/neopi/issues/6), [#14–#21](https://github.com/PsychedelicShayna/neopi/issues/14), [#24–#29](https://github.com/PsychedelicShayna/neopi/issues/24)).
- **Portable flash and RAM operation.** Build a bootable, encrypted harness and make its intended portable workflow run safely from RAM ([#47](https://github.com/PsychedelicShayna/neopi/issues/47), [#49](https://github.com/PsychedelicShayna/neopi/issues/49), [#69](https://github.com/PsychedelicShayna/neopi/issues/69)).
- **Native Chronicler memory.** Capture durable session facts now and grow toward hierarchical temporal recall and named launch context ([#46](https://github.com/PsychedelicShayna/neopi/issues/46), [#65](https://github.com/PsychedelicShayna/neopi/issues/65)).
- **Personas, REPL, loadouts, and chat.** Keep prompt identity, runtime model configuration, evaluation kernels, live personas, and explicit conversational modes available to the operator ([#2](https://github.com/PsychedelicShayna/neopi/issues/2), [#54](https://github.com/PsychedelicShayna/neopi/issues/54), [#68](https://github.com/PsychedelicShayna/neopi/issues/68)).
- **TUI glyphs and navigation.** Restore intentional terminal glyphs, support keyboard-driven lists and external editing, and bound browser screenshot size ([#32](https://github.com/PsychedelicShayna/neopi/issues/32), [#33](https://github.com/PsychedelicShayna/neopi/issues/33), [#34](https://github.com/PsychedelicShayna/neopi/issues/34), [#35](https://github.com/PsychedelicShayna/neopi/issues/35), [#36](https://github.com/PsychedelicShayna/neopi/issues/36), [#37](https://github.com/PsychedelicShayna/neopi/issues/37), [#51](https://github.com/PsychedelicShayna/neopi/issues/51)).
- **NeoPi identity and ecosystem.** Give the fork an independent release path while exploring compatible frontends and neighboring harness projects ([#66](https://github.com/PsychedelicShayna/neopi/issues/66), [#69](https://github.com/PsychedelicShayna/neopi/issues/69)).

## What the fork adds

Everything below is in `nightly` today and absent from upstream Oh My Pi. Upstream's own features are in its [README](https://github.com/can1357/oh-my-pi/blob/main/README.md).

```sh
curl -fsSL https://omp.sh/install | sh
```

The install scripts fetch the prebuilt binary from `build.stencil.so` and check its SHA-256 before installing it; pass `--source` (PowerShell: `-Source`) to install the package with bun instead. Pin a release with `curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v<version>` (PowerShell: `-Binary -Ref v<version>`).

> **Alpine / musl:** the prebuilt musl binary links `libstdc++`/`libgcc` dynamically, which stock Alpine does not ship. Install them first: `apk add libstdc++ libgcc`.

**Homebrew**

```sh
brew install can1357/tap/omp
```

**Bun (recommended)**

```sh
bun install -g @oh-my-pi/pi-coding-agent
```

**Nix**

```sh
# Run without installing
nix run github:can1357/oh-my-pi

# Or install into the active profile (Nix < 2.30: `nix profile install`)
nix profile add github:can1357/oh-my-pi
```

Flake consumers can use `packages.<system>.omp`, `overlays.default`, `nixosModules.default`, or `homeManagerModules.default`. A Home Manager configuration can install OMP and own its settings declaratively:

```nix
{
  inputs.omp.url = "github:can1357/oh-my-pi";

  # In your Home Manager module:
  imports = [ inputs.omp.homeManagerModules.default ];
  programs.omp = {
    enable = true;
    settings.startup.quiet = true;
  };
}
```

**Windows (PowerShell)**

```powershell
irm https://omp.sh/install.ps1 | iex
```

**Pinned versions (mise)**

```sh
mise use -g github:can1357/oh-my-pi
```

macOS · Linux · Windows · bun ≥ 1.4.4

### Uninstall

```sh
curl -fsSL https://omp.sh/install | sh -s -- --uninstall
```

```powershell
& ([scriptblock]::Create((irm https://omp.sh/install.ps1))) -Uninstall
```

The uninstaller removes what the install scripts installed: the standalone binary (`~/.local/bin/omp`, or `$PI_INSTALL_DIR/omp`; on Windows `%LOCALAPPDATA%\omp\omp.exe` and the user `PATH` entry the installer added) or the bun global package. It also removes an npm global install of `@oh-my-pi/pi-coding-agent`. For a Homebrew install it prints `brew uninstall omp` for you to run.

omp keeps its state in `~/.omp` (`$HOME/$PI_CONFIG_DIR` when that is set, plus `$XDG_*_HOME/omp` if you ran `omp config init-xdg`): sessions, settings, credentials, caches, and the git worktrees omp created. The uninstaller keeps that state unless you confirm its prompt, which only interactive runs show (PowerShell, or `sh install.sh --uninstall`); `curl … | sh` runs never prompt, so they never delete it on their own. Pass `--purge` (PowerShell: `-Purge`) to uninstall and delete the state without a prompt. Shell completion files and `PATH` lines you added yourself stay in place.

### Shell completions

`omp` generates its own completion scripts for **bash**, **zsh**, and **fish** from the live command/flag metadata, so they never drift from the actual CLI. Subcommands, flags, and enum values complete statically; model names (`--model`, `--smol`, `--slow`, `--plan`) resolve against the bundled model catalog and `--resume` against your on-disk sessions.

```sh
# zsh — add to ~/.zshrc (or write the output into a file on your $fpath)
eval "$(omp completions zsh)"

# bash — add to ~/.bashrc
eval "$(omp completions bash)"

# fish
omp completions fish > ~/.config/fish/completions/omp.fish
```

## Every tool, _benchmaxxed_.

Edits that land on the first attempt. Reads that summarize files instead of dumping their content. Searches that return instantly. Pick any model — omp will get it right.

| model            | metric       | what                                                                  |
| ---------------- | ------------ | --------------------------------------------------------------------- |
| Grok Code Fast 1 | 6.7% → 68.3% | Tenfold lift the moment the edit format stops eating the model alive. |
| Gemini 3 Flash   | +5 pp        | Over str_replace — beats Google's own best attempt at the format.     |
| Grok 4 Fast      | −61% tokens  | Output collapses once the retry loop on bad diffs disappears.         |
| MiniMax          | 2.1×         | Pass rate more than doubles. Same weights, same prompt.               |

- `read` : summarized snippets · ideal defaults · selector hit rate
- `grep` : fastest in the west
- `lsp` : everything your IDE knows, the agent knows
- `prompts` : adjusted relentlessly for each model

[Read the full post ↗](https://blog.can.ac/2026/02/12/the-harness-problem/)

## The Pi _you love_, with **batteries included**.

Originally built on [Mario Zechner](https://github.com/mariozechner)'s wonderful [Pi](https://github.com/badlogic/pi-mono), omp adds everything you're missing.

### 01 · Code execution w/ tool-calling

Most harnesses give the agent a Python sandbox and call it done. Ours runs persistent Python and a Bun worker, and either kernel can call back into the agent's own tools — read, search, task — over a loopback bridge. The agent loads a CSV with tool.read from inside Python, charts it from JavaScript, and never leaves the cell.

![omp TUI running Python code and rendering a chart.](assets/python.webp)

### 02 · LSP wired into every write

Ask for a rename and you get a rename. The call goes through workspace/willRenameFiles, so re-exports, barrel files, and aliased imports update before the file moves. Everything your IDE knows, the agent knows.

![omp TUI with TypeScript and Biome language servers active.](assets/lspv.webp)

_[Read the LSP config docs](docs/lsp-config.md)_

### 03 · Drives a real debugger

A C binary segfaults: the agent attaches lldb, steps to the bad pointer, reads the frame. A Go service hangs: it attaches dlv and walks the goroutines. A Python process is wedged: debugpy, pause, inspect, evaluate. Most agents are still sprinkling print statements.

![omp TUI: a live lldb-dap session against a native binary at /tmp/omp-native/demo. Adapter=lldb-dap, Status=stopped, Frame=xorshift32, Instruction pointer 0x10000055C, Location demo.c:6:10. Debug scopes and Debug variables cards show locals (x = 57351) and the agent confirms the math: x went from 7 → 57351 (= 7 ^ (7<<13)).](https://cdn.stencil.so/omp/clips/dap-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/dap.mp4)_

### 04 · Time-traveling stream rules

Your rules sit dormant until the model goes off-script. A regex match aborts the stream mid-token, injects the rule as a system reminder, and retries from the same point. You get course-correction without paying context tax on every turn. Injections survive compaction, so the fix sticks.

![omp TUI: agent reading src.rs and about to write Box::leak when the request aborts (red `Error: Request was aborted`), an amber `⚠ Injecting rule: box-leak` card injects the rule body `Don't reach for Box::leak in production code paths`, and the agent then course-corrects by proposing `Arc<str>` and asking the user to confirm.](https://cdn.stencil.so/omp/clips/ttsr-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/ttsr.mp4)_

### 05 · First-class subagents

Split a job across workers and get typed results back. task fans out into isolated worktrees, each worker runs its own tool surface, and the final yield is a schema-validated object the parent reads directly. No prose to parse, no merge conflicts between siblings, no orphaned edits.

![omp TUI showing `task` spawning two subagents `ComponentsExports` and `RoutesExports`, the constraints block requiring an IRC DM between peers, the per-subagent status cards with cost and duration, and a final Findings section listing both exports plus an honest 'IRC coordination note' about a one-sided handshake.](https://cdn.stencil.so/omp/clips/irc-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/irc.mp4)_

Watch the fan-out while it runs: `Alt+A` opens [Agent Hub](docs/agent-hub.md), where the roster shows current activity and usage for every subagent. Open one to read its live transcript, type a steering message, revive a parked worker, or kill a stuck one without aborting the parent session.

### 06 · A second model, watching every turn.

Pair a reviewer model to the 'advisor' role and it reads every turn the main agent takes, injecting notes inline — a quiet aside, a concern, or a hard blocker. It runs on its own context and its own model, so it catches what the doer rushed past. The main agent sees the note and course-corrects, or tells you why it won't.

![omp TUI: /advisor status shows the advisor running on openai-codex/gpt-5.5; after the main agent scopes a catch to ENOENT instead of swallowing every error, an amber 'Advisor 1 note (concern)' card warns the fix no longer matches the user's literal acceptance criterion.](https://cdn.stencil.so/omp/clips/advisor-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/advisor.mp4)_

### 07 · Hand someone the link, they're in.

/collab puts your live session on a relay and hands back a link — and a QR. A teammate joins from another terminal with omp join, or just opens it in a browser. Share read-write to pair on the same agent, or /collab view for a read-only link anyone can watch but no one can steer. Frames are sealed client-side; the relay never sees your keys.

![omp TUI: /collab view prints 'Collab session started!' with an omp join command, a my.omp.sh browser link, the note 'Anyone with this link can watch the session but cannot prompt the agent', and a large scannable QR code.](https://cdn.stencil.so/omp/clips/collab-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/collab.mp4)_

### 08 · Read a pdf on arxiv, why not?

web_search chains twenty-five ranked providers and hands whatever URLs it finds straight to read. Arxiv PDFs, GitHub pages, Stack Overflow threads come back as structured markdown with anchors intact — the same tool surface you use on local files. Cite, follow, quote, never lose where you came from.

![omp TUI: web_search returns 10 ranked Perplexity sources for inference-time compute scaling, the agent picks an arxiv paper, calls read https://arxiv.org/pdf/2604.10739v1, and summarizes the paper's headline result with real numbers.](https://cdn.stencil.so/omp/clips/web-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/web.mp4)_

### 09 · Unapologetically native. Even on Windows.

Other agents shell out to rg, grep, find, and bash. On many machines those binaries don't exist, and on the ones where they do, every call costs a fork-exec round-trip. omp links the real implementations into the process. ripgrep, glob, find: in-process. The bash is our own bash 5.3 engine — with sessions that survive across calls, and 58 command-line utilities (ls, sed, sort, xargs, even jq) ported into the builtins crate and run in-process, zero fork/exec. The same omp binary runs on macOS, Linux, and Windows — no WSL bridge.

### 10 · Code review with priorities and a verdict

Get a clear verdict on whether the change ships, with every issue ranked P0 through P3 and scored for confidence. [/review](docs/slash-command-internals.md#15-bundled-command-note-review) spawns dedicated reviewer subagents that sweep branches, single commits, or uncommitted work in parallel. You tackle what blocks release first; nothing important hides in a wall of prose.

Want to steer the review yourself? `/annotate code-review` opens the diff so you can pin notes to lines before the reviewers run. `/annotate` also takes the latest reply, a session message, a file, or quoted text and pastes your notes into the prompt. See [`/annotate`](docs/slash-command-internals.md#12-bundled-command-note-annotate).

- **IRC.** Agents message each other directly, broadcast, and form named groups with the [`irc`](docs/tools/irc.md) tool. You can join in too: **Alt+I** opens the IRC client, **Alt+Shift+I** jumps to the newest traffic, **Alt+R** quick-replies, and `/irc` messages peers or manages groups as you.
- **Agent Hub.** **Alt+A** (or `/hub`) shows every running agent live and opens any agent's transcript. `/monitor` opens a tmux session with one pane per subagent and advisor.
- **Advisors.** Independent reviewer agents ride alongside the main agent, with per-advisor system prompts, severity-aware delivery, and role-based assignment that carries into spawned subagents.
- **Mixture of Agents.** `/moa` configures, selects and inspects mixture models: several models answering together as one.
- **Spawning.** `/spawn` launches an agent from its definition or edits its launch settings.

### Models, roles and prompts

- `/roles` sets which model plays each role. `/loadout` swaps whole bundles of roles, fallback chains and task-agent models at once.
- `/persona` and `/personality` edit and switch system-prompt personas.
- `/chat`, `/raw` and `/erp` switch the system prompt to conversation-first, none, or roleplay.
- `/chain` runs a prompt through ordered model steps before it is sent.
- `/notice` sends an operator-authored system notice into the session. `/defer` submits composer input after a delay.

### Voice

- Live voice mode: **Ctrl+L** or `/live`. Mute with **Alt+Shift+M**; **Ctrl+Alt+L** cycles where Enter sends text (primary agent, voice agent, or both). `/live configure` edits live voice personas.
- **Ctrl+Alt+Space** toggles your configured dictation. `/voice` toggles local voice for the session only. `/sounds` controls event sounds.

### Memory

- **Chronicler** captures durable facts from your sessions as you work. `/chron` pauses, blinds or indexes capture and recalls past sessions; `npi chronicle` does the same from the shell.

### REPL

### 15 · Works with what your repo already has

omp reads the project files your team already committed in their native shape — `AGENTS.md`, `CLAUDE.md`, `.claude/` skills, commands and MCP servers, Codex `.codex/config.toml` and skills, OpenCode `opencode.json`, and `.agents/`. Your home directory stays yours: omp never reads another tool's `~/` config, and if you used to opt into it, a one-time prompt offers to copy or symlink it into `~/.omp/agent`.

- **NeoProxy** is a self-hosted proxy that holds provider accounts and routes inference. `npi login neoproxy --url …` connects with an administrator-assigned key; `/neoproxy` shows or changes the server and keys. See [Connect to NeoProxy](#connect-to-neoproxy).
- **NeoPi proxy** runs the built-in auth gateway with scoped keys, dollar budgets and an owner admin page. Use `npi proxy` or `/proxy`; see [Run the NeoPi proxy](#run-the-neopi-proxy).

### Interface

- **Side panel:** **Alt+T** opens it or moves focus between it and the transcript; **Alt+Shift+↑/↓** scrolls it.
- **Navigation:** **Ctrl+O** goes back to the previous menu; **Escape** leaves the current view; **Ctrl+D** in the main composer opens the agent menu.
- **Transcript copy mode:** **Ctrl+\\** then **Ctrl+N** from the composer's Vim Normal mode.
- **Alt+S** opens Settings without touching your draft; **Alt+X** cancels a pending ask dialog.
- `/statusline` arranges status-line widgets. Use `/language` in English or `/idioma` in Spanish to switch the interface language; either spelling finds the current one in autocomplete.

### Configuration

- Settings accept a **TOML** file beside the YAML: put `config.toml` in `~/.omp/agent/` or a project's `.omp/`, and its keys overlay `config.yml`. Keep only one TOML file per directory (`settings.toml` is the older name). Wider TOML support is in progress.

### Elsewhere in the repository

![omp TUI: ✓ Read src/session.ts (⚠ 1 conflict), then ✓ Write conflict://1 · 1 line with content @theirs, then a confirmation 'Resolved.'](https://cdn.stencil.so/omp/clips/conflict-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/conflict.mp4)_

### 19 · Preview, then accept.

`ast_edit` returns a _(proposed)_ card with the replacement count. The change is staged. The agent runs `resolve "<reason>"`; the TUI turns it into an **Accept** card and the disk move happens — atomic, all or nothing.

![omp TUI: ✓ AST Edit: console.log($X) (proposed) 3 replacements · 1 file, then ✓ Accept: 3 replacements in 1 file (AST Edit), followed by 'Applied 3 replacements in src/auth.ts.'](https://cdn.stencil.so/omp/clips/codemod-poster.webp)

_[Watch the capture ↗](https://cdn.stencil.so/omp/clips/codemod.mp4)_

### 20 · Drives a _real browser_. _Or your Slack?_

Eval's `browser.open(...)` returns a tab handle with direct navigation, inspection, interaction, and element helpers; `tab.run(...)` handles custom JavaScript. It drives Chromium or Electron in an isolated tab runtime. Stealth is on by default, while the browser relay can adopt Chrome tabs you already have open without stealing focus.

### 21 · Hands on the desktop itself

Eval's `computer` helpers — `computer.window(...)`, `win.screenshot()`, `win.ax()`, `el.press()`, plus `computer.run(fnOrCode, options)` for multi-step scripts — control the real host: enumerate windows and displays, capture screenshots, send native input, walk the OS accessibility tree, and use the clipboard. It exposes no browser DOM.

## Whatever the task needs, _it's already in the box_.

Core tools live in the same namespace as `read` and `bash`. Pin the active set with `--tools read,edit,bash,…`; rarely used discoverable tools mount as bash commands when `tools.commands` is enabled — run `<tool> <args>` with the bash tool, and `<tool> --help` for schema-derived usage instead of schemas shipped on every request.

**Files & search**

- `read` — files, dirs, archives, SQLite, PDFs, notebooks, URLs, remote `ssh://` paths, and internal `://` schemes through one path.
- `write` — create or overwrite a file, archive entry, or SQLite row.
- `edit` — hashline patches with content-hash anchors and stale-anchor recovery.
- `ast_edit` — structural rewrites previewed before apply, via ast-grep.
- `ast_grep` — structural code queries over 50+ tree-sitter grammars.
- `grep` — regex over files, globs, and internal URLs.
- `glob` — glob-based path lookup; reach for `grep` when you need content matches.

**Runtime**

- `bash` — workspace shell with 46 in-process coreutils, optional PTY, and background-job dispatch.
- `eval` — persistent Python and JavaScript cells with shared prelude and tool re-entry.

**Code intelligence**

- `lsp` — diagnostics, navigation, symbols, renames, code actions, raw requests.
- `debug` — drive a DAP session — breakpoints, stepping, threads, stack, variables.
- `security_scan` — plan and run native security reviews; drives Codex Security cloud scans.

**Coordination**

- `task` — fan out subagents in parallel, optionally workspace-isolated.
- `wait` — block until the next background result, peer message, or steering interrupt; message peers and control jobs via `agent://` and `proc://`.
- `todo` — ordered mutations over the session todo list with phase tracking.
- `ask` — HTML form follow-ups (radios, checkboxes, selects, text) for interactive runs.

**Desktop & web**

- `browser` — Puppeteer tabs over headless Chromium, CDP-attached apps, or your own Chrome via the relay.
- `computer` — persistent JS against the host desktop: windows, screenshots, native input, AX tree, clipboard.
- `web_search` — one query across configured providers, returning answer plus citations.
- `github` — GitHub CLI ops — repo, PR, issues, code search, Actions run-watch.
- `generate_image` — generate or edit raster images via Gemini, GPT, or xAI Grok image models.
- `tts` — text-to-speech via xAI Grok Voice — five built-in voices, WAV or MP3.

**Memory & skills**

- `checkpoint` — mark conversation state for a later collapse-and-report.
- `rewind` — prune exploratory context, keep a concise report.
- `retain` — queue durable facts into the active memory bank.
- `recall` — search the memory bank for raw memories.
- `reflect` — synthesize an answer over the bank.
- `memory_edit` — update, forget, or invalidate stored memories by id.
- `learn` — capture a reusable lesson; optionally promote it into a managed skill.
- `manage_skill` — create, update, or delete an isolated managed skill.

Setting-gated, off by default: `github`, `security_scan`, `generate_image`, `tts`, `checkpoint`, `rewind`, and the memory tools (`retain`/`recall`/`reflect`/`memory_edit`, per `memory.backend`).

[Full reference →](https://omp.sh/docs/tools)

### Prompt controls

Standalone, lowercase words opt a turn into specialized agent behavior:

- `ultrathink` — request careful multi-step reasoning and the highest supported automatic thinking effort.
- `chillax` — request brief reasoning; on models with per-message effort, drop thinking to the lowest effort, even mid-turn.
- `orchestrate` — run substantial independent work through parallel subagents and verify each phase.
- `workflowz` — build a deterministic multi-subagent workflow with the active `task` tool.

They trigger only in prose, not inside code spans, fenced code blocks, XML/HTML sections, identifiers, or paths. See [Magic keywords](docs/magic-keywords.md) for exact matching rules and configuration.

### Session controls

Slash commands shift how a whole session runs:

- `/vibe` — enter [Vibe mode](docs/vibe-mode.md): act as a director driving persistent `fast`/`good` worker sessions with a `read`-only toolset.
- `/fresh` — reset the provider stream state (stale prompt cache, wedged stream) without changing the local transcript. See [Session operations](docs/session-operations-export-share-fork-resume.md#fresh).

## Sixty-plus providers, a thousand models, _one /model away_.

Nine roles route work by intent. `default` for normal turns. `smol` for cheap subagent fan-out. `slow` for deep reasoning. `plan` for plan mode. `commit` for changelogs. Plus `vision`, `task`, `advisor`, and `tiny` for their namesakes. Override at launch with `--smol`, `--slow`, or `--plan`; cycle through the configured models for the active role with `Ctrl+P`. Swap the active model mid-session with the `/model` slash command.

Auth tags below: `oauth` signs in with your provider account, `plan` routes through a coding-plan subscription, `local` runs against a local server with the key optional.

### Frontier APIs

Direct APIs and gateways. Mix providers per role.

Anthropic `oauth` · OpenAI · OpenAI Codex `oauth` · Google Gemini · Google Vertex · xAI · SuperGrok `oauth` · DeepSeek · Mistral · Groq · Cerebras · SambaNova · Fireworks · Together · Modular · Baseten · Chutes · DeepInfra · ArkaneCloud · Hugging Face · NVIDIA · Meta · Inception · Amazon Bedrock · Azure OpenAI · SiliconFlow · GMI Cloud · CoreWeave · Sakana AI · Command Code · Charm Hyper · StepFun · Helmcode · OpenRouter · Synthetic · Vercel AI Gateway · Cloudflare AI Gateway · Wafer Serverless · Scaleway · Otari · Refuseless · Verda

### Coding plans

Subscription-routed. `/login` attaches the session.

Cursor `oauth` · GitHub Copilot `oauth` · GitLab Duo · Devin `oauth` · Kiro `oauth` · Kimi Code `plan` · Moonshot · MiniMax Coding Plan `plan` · MiniMax Coding Plan CN `plan` · Alibaba Coding Plan `plan` · Qwen Portal `oauth` · Z.AI / GLM Coding Plan `plan` · Zhipu Coding Plan `plan` · Xiaomi MiMo · Qianfan · Umans `plan` · NanoGPT · Novita · Venice · Kilo · ZenMux · OpenCode Go · OpenCode Zen

### Run it yourself

OpenAI-compatible `/v1/models`. Local instances skip the key.

Ollama `local` · Ollama Cloud · LM Studio `local` · llama.cpp `local` · vLLM `local` · LiteLLM · Bifrost

### Custom OpenAI-compatible providers

Define custom providers in `~/.omp/agent/models.yml`:

## Install from source

Use a dedicated `npi` path. Never install this fork over another harness binary.

```sh
git clone https://github.com/PsychedelicShayna/neopi.git
cd neopi

# Review the source and bun.lock first. Audit any newly proposed dependency.
bun install --frozen-lockfile
./build.sh     # rebuilds the native addon only when stale, then packages/coding-agent/dist/npi
./install.sh   # atomic install to ~/.local/bin/npi (NPI_DEST overrides), smoke test
```

### Four knobs that make routing useful

- **Custom providers** — Declare anything that speaks `openai-completions`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `anthropic-messages`, `bedrock-converse-stream`, `google-generative-ai`, `google-vertex`, `typesafe`, `openrouter-decisions`, `openai-decisions`, or `workers-ai-systemone` (the judge APIs) in `~/.omp/agent/models.yml`.
- **Fallback chains** — Per-role or per-model chains under `retry.fallbackChains`. When the primary throws 429s or hits a quota wall, the next entry takes the rest of the turn — restored on cooldown.
- **Path-scoped models** — Scope `enabledModels` and `disabledProviders` entries to a `path:` prefix to pin a different model set on one repo without touching the global config. Scoped entries cover the path and everything under it.
- **Round-robin credentials** — Stack API keys per provider and the runtime rotates with session affinity and per-credential backoff. Useful when one key would burn its quota by lunch.

Full provider & routing reference at [omp.sh/docs/providers](https://omp.sh/docs/providers).

## Twenty-five backends. _One tool the agent already knows_.

`web_search` is built in, not bolted on. `auto` walks a twenty-five-provider chain; pin one by name if you already pay for it. Behind every hit, site-aware extraction turns GitHub, registries, arXiv, Stack Overflow, and docs into structured markdown — anchors and link targets survive.

### Search providers

Twenty-five backends. Pin one, or let `auto` walk the chain in order.

| provider     | auth                                      |
| ------------ | ----------------------------------------- |
| `auto`       | chain                                     |
| `perplexity` | `PERPLEXITY_API_KEY` (anonymous fallback) |
| `gemini`     | oauth                                     |
| `anthropic`  | oauth                                     |
| `codex`      | oauth                                     |
| `xai`        | oauth or `XAI_API_KEY`                    |
| `zai`        | `ZAI_API_KEY`                             |
| `exa`        | `EXA_API_KEY` (or mcp)                    |
| `tinyfish`   | `TINYFISH_API_KEY`                        |
| `keenable`   | `KEENABLE_API_KEY` (keyless fallback)     |
| `sofya`      | `SOFYA_API_KEY`                           |
| `jina`       | `JINA_API_KEY`                            |
| `kagi`       | `KAGI_API_KEY`                            |
| `tavily`     | `TAVILY_API_KEY`                          |
| `firecrawl`  | `FIRECRAWL_API_KEY` (keyless fallback)    |
| `brave`      | `BRAVE_API_KEY`                           |
| `kimi`       | `/login kimi-code` or search key          |
| `parallel`   | `PARALLEL_API_KEY`                        |
| `synthetic`  | `SYNTHETIC_API_KEY`                       |
| `searxng`    | self-hosted                               |
| `duckduckgo` | no key                                    |
| `startpage`  | no key                                    |
| `google`     | no key (browser)                          |
| `ecosia`     | no key (browser)                          |
| `mojeek`     | no key (browser)                          |
| `public`     | no key (all of the above, consolidated)   |

Exa also accepts a stored API key through `/login exa`; explicit keyless selection uses the public MCP fallback.

### Specialised handlers

The agent gets structured content, not stripped HTML.

- **Code hosts** — github, gitlab
- **Package registries** — npm, PyPI, crates.io, Hex, Hackage, NuGet, Maven, RubyGems, Packagist, pub.dev, Go packages
- **Research sources** — arxiv, semantic scholar
- **Forums** — stack overflow, reddit, hn
- **Docs** — mdn, readthedocs, docs.rs

Pages convert to markdown with link structure intact. The agent can cite, follow, and quote without losing anchors.

### Security databases

Vuln lookups answer with vendor data, not blog summaries.

- **NVD** — national vulnerability database
- **OSV** — open source vuln feed
- **CISA KEV** — known exploited vulns

[`web_search` reference ↗](https://omp.sh/docs/tools#web_search)

## Roughly **~80,000** lines of Rust, doing the work other harnesses shell out for.

Six crates, one platform-tagged N-API addon. Search, shell, AST, highlight, PTY, desktop control, image decode, BPE counting — all in-process on the libuv pool. No fork/exec on the hot path. The shell is our own bash 5.3 engine, and 58 command-line utilities — coreutils, findutils, sed, jq, ripgrep-backed grep, fd, diff, moreutils — are ported into the builtins crate and compiled straight into the shell.

- Crates: `omp-natives`, `omp-shell`, `omp-ast`, `omp-iso`, `omp-voice`, `omp-xfs`
- Platforms: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`, `win32-arm64` — x64 ships one x86-64-v2 binary with runtime CPU-feature dispatch

Per crate, code lines only:

| Crate      | What it does                                                                           |   ~LoC |
| ---------- | -------------------------------------------------------------------------------------- | -----: |
| omp-shell   | Embedded bash engine · persistent sessions · in-process coreutils dispatch · minimizer | 38,000 |
| omp-natives | The N-API surface — every module in the table below                                    | 25,000 |
| omp-xfs  | Parallel walker · listing cache · glob · regex search for natives and shell rg/grep/fd | 11,400 |
| omp-iso     | Workspace isolation · apfs · btrfs · zfs · reflink · overlayfs · projfs · rcopy        |  3,300 |
| omp-ast     | tree-sitter + ast-grep matching, block resolution, structural summaries                |  2,900 |
| omp-voice   | Audio capture/playback · Opus · live WebRTC                                            |  1,000 |

Inside `omp-natives`, the per-module breakdown (glue and tests omitted):

| Module        | What it does                                                                      | Powered by                                |   ~LoC |
| ------------- | --------------------------------------------------------------------------------- | ----------------------------------------- | -----: |
| desktop       | Window/display enumeration · screenshot · native input · AX tree for `computer`   | xcap · enigo · OS AX FFI                  | 10,600 |
| grep          | Regex search · parallel/sequential · glob & type filters · fuzzy find             | grep-regex · grep-searcher                |  3,280 |
| text          | ANSI-aware width · truncation · column slicing · SGR-preserving wrap              | unicode-width · segmentation              |  2,070 |
| snapcompact   | Bitmap-frame rasterization + PNG encode for context compression                   | image · png                               |  1,760 |
| keys          | Kitty keyboard protocol with xterm fallback · PHF perfect-hash lookup             | phf                                       |  1,740 |
| ast           | ast-grep pattern matching and structural rewrites                                 | ast-grep-core                             |  1,510 |
| diff          | Structured file diffing for tools and previews                                    | in-tree                                   |  1,030 |
| pty           | Native PTY allocation for sudo · ssh interactive prompts                          | in-tree                                   |    630 |
| crash_handler | Native crash capture and reporting                                                | in-tree                                   |    610 |
| highlight     | Syntax highlighting · 11 semantic categories · 30+ aliases                        | syntect                                   |    550 |
| appearance    | Mode 2031 + native macOS dark/light via CoreFoundation FFI                        | core-foundation                           |    450 |
| task          | Blocking work on libuv thread pool · cancellation · timeout · profiling           | tokio · napi                              |    440 |
| glob          | Discovery with glob · type filters · mtime sort · gitignore respect               | ignore · globset                          |    430 |
| fd            | Filesystem walker for find-tool replacement                                       | ignore                                    |    385 |
| clipboard     | Text copy and image read from system clipboard · no xclip/pbcopy                  | arboard                                   |    370 |
| workspace     | Workspace walker with gitignore + AGENTS.md discovery in one pass                 | ignore                                    |    275 |
| power         | macOS power-assertion API for idle/system/display-sleep prevention                | IOKit FFI                                 |    270 |
| prof          | Circular buffer profiler with folded-stack and SVG flamegraph output              | inferno                                   |    240 |
| file_lock     | Cross-process advisory file locking                                               | in-tree                                   |    210 |
| ps            | Cross-platform process-tree kill and descendant listing                           | libc · libproc · CreateToolhelp32Snapshot |    195 |
| tokens        | O200k / Cl100k BPE token counting · both tables embedded                          | tiktoken-rs                               |     70 |
| html          | HTML to Markdown with optional content cleaning                                   | html-to-markdown-rs                       |     60 |
| sixel         | Terminal image rendering · decode PNG · JPEG · WebP · GIF · resize · SIXEL encode | icy_sixel · image                         |     55 |

## Four entry points: _interactive_, _one-shot_, RPC, and ACP.

Same engine, four wrappers. `omp` runs the TUI. `omp -p` answers a single prompt and exits. The Node SDK embeds the session in your process. `omp --mode rpc` and `omp acp` hand the wheel to another program over stdio.

### Interactive — when in doubt, the agent asks

The TUI is the default surface. Tool calls render as cards, edits preview before they land, and ambiguity routes through the `ask` tool — a form the agent can put up mid-turn, with its recommendation preselected. The keyboard handles the rest.

The same forms surface over ACP as elicitations, so editors get them without writing a dialog.

![omp TUI showing a multi-select field of an ask form.](assets/ask.webp)

### SDK — embed in Node

`@oh-my-pi/pi-coding-agent`

Node and TypeScript hosts pull the engine in directly. The package exposes `ModelRegistry`, `SessionManager`, `createAgentSession`, and `discoverAuthStorage`; the session emits typed events you subscribe to.

```ts
import { ModelRegistry, SessionManager, createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent";

```sh
CARGO_BUILD_JOBS=6 bun --cwd=packages/natives run build   # first, and after every version bump
OMP_BUILD_BYTECODE=0 bun --cwd=packages/coding-agent run build
mkdir -p ~/.local/bin
cp packages/coding-agent/dist/npi ~/.local/bin/npi        # a dedicated npi path
~/.local/bin/npi --version && ~/.local/bin/npi --smoke-test
```

This repository does not prescribe a remote installer or a global package-manager install. The existing package scope and protocol identifiers remain `@oh-my-pi/*`; configuration remains under `~/.omp` unless `PI_CONFIG_DIR` or the documented profile settings select another location.

## Run the NeoPi proxy

NeoPi's built-in proxy serves inference using the profile's configured
[auth broker](docs/auth-broker-gateway.md#auth-broker). Keep the broker private to the proxy host.
Use different profiles and brokers for personal and shared deployments; each
profile has its own owner token, scoped keys, spend/drain state, and runtime
record. Configure each broker's credentials on its own host. The proxy and
NeoProxy can run side by side. See the [operator cutover guide](docs/auth-broker-gateway.md#operate-two-proxies-and-cut-over)
for separate credential stores, tailnet verification, a live pilot, and rollback.
On a host with any public ingress, run the [listener preflight](docs/auth-broker-gateway.md#live-acceptance-checklist)
before starting either the broker or the gateway.

```sh
npi --profile office proxy start                 # 127.0.0.1:4000 by default
npi --profile office proxy status --json         # profile, listener, broker readiness, catalog size
npi --profile office proxy admin                 # local /admin URL, no secret embedded
npi --profile office proxy key create ci --models='anthropic/*' --cap-usd=10
npi --profile office proxy stop
```
$ omp --mode rpc --no-session
> {"id":"r1","type":"prompt","message":"list .ts files"}
< {"id":"r1","type":"response", ...}
> {"id":"r2","type":"set_model","provider":"anthropic","modelId":"sonnet-4.5"}
> {"id":"r3","type":"abort"}
```

### ACP — speak to editors

`omp acp`

The [Agent Client Protocol](https://github.com/zed-industries/agent-client-protocol) over JSON-RPC. When the editor advertises capabilities, tool I/O routes through it and writes are gated by `session/request_permission`.
On SIGTERM or SIGHUP, `omp acp` records its active turn as interrupted. `omp --restore` can resume it.

| omp tool     | ACP route                           |
| ------------ | ----------------------------------- |
| `bash`       | `terminal/create + terminal/output` |
| `read`       | `fs/read_text_file`                 |
| `write`      | `fs/write_text_file`                |
| `edit, bash` | `session/request_permission`        |

Full reference: [omp.sh/docs/sdk](https://omp.sh/docs/sdk).

## A harness worth keeping is one you _don't_ outgrow.

Pick it up at **[omp.sh](https://omp.sh)**.

omp is a fork of [Pi](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner), rewritten as a coding-first surface: sessions, subagents, slash commands, extensions — all TypeScript, all MIT, all on [GitHub](https://github.com/can1357/oh-my-pi). Shape it from config, hook it from outside, or read the source when you need to.

`start` waits for readiness and leaves the service running after the shell or
TUI exits. Output goes to `auth-gateway.log` in the profile root. For a service
supervisor, use `start --foreground`; `SIGINT`, `SIGTERM`, and `proxy stop`
close active streams and flush state. Detached start does not restart on crash
or reboot. `status` exits nonzero if the listener is down or its broker cannot
authenticate. Use `--bind=127.0.0.1:4001` for a different local port. A profile
allows one listener; `npi auth-gateway serve` runs the same service in the
foreground, and its existing token, pairing and offline key commands still
work. If a legacy foreground service cannot publish its runtime record, it
keeps serving but must be stopped through that process, not `npi proxy stop`.
Pair with `npi auth-gateway link --bind=HOST:PORT` in that case. Without
`--bind`, pairing uses the runtime record if readable or probes the default
listener address. Pairing only emits a link if the live gateway's health
response identifies it as a NeoPi gateway accepting an owner bearer token.
Listeners running with `--no-auth`, and older listeners that don't advertise
their identity and auth mode, won't produce a link.
`auth-gateway.runtime.json` is a sensitive, owner-only file: it contains
the local lifecycle credential. Do not share it or make it group-readable.

In the TUI, use `/proxy start`, `/proxy status` (or `/proxy`), `/proxy admin`,
`/proxy key …`, and `/proxy stop` in the active profile. Key actions use the
running proxy's owner API, so changes take effect immediately. A new key has
no model grants unless you give it `--models` or explicitly use `--all-models`.
`key set` with any spend limit replaces the whole cap; specify any other limits
and the period you want to retain. `key revoke` removes the key. Create and
rotate (`key set NAME --rotate`) return the new token once: shell stdout or a
TUI clipboard transfer. Give callers only scoped keys. The owner token file,
`auth-gateway.token` in the profile root, is for the administrator and goes into
the admin page's token field, never the URL.

### Publish to your tailnet only

On an enrolled host, enable MagicDNS and HTTPS for
[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve).
In the tailnet's ACLs or grants, allow the intended identities to reach this
host on TCP 443. Keep the proxy bound to `127.0.0.1` and bearer auth enabled.
Publish **only** its inference HTTP port (not the broker, nor the local control
listener):

An extension is a TypeScript module. Same tool API, same slash-command registry, same hotkey table, same TUI primitives the built-ins use. Nothing is reserved.

### Discovery

omp picks up project-level context, skills, commands, and MCP servers from `.claude`, `.codex`, `.opencode`/`opencode.json`, `.agents`, and standalone `AGENTS.md`/`CLAUDE.md`. Other tools' home-directory config is never read.

### Extensibility

Ask omp to write the piece you're missing, then `/reload`. Keep it local, ship it in a `marketplace`, or publish it to npm.

## Philosophy

omp is a fork of [pi-mono](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner), extended with a batteries-included coding workflow.

Key ideas:

- Keep interactive terminal-first UX for real coding work
- Include practical built-ins (tools, sessions, branching, subagents, extensibility)
- Make advanced behavior configurable rather than hidden

### Project inputs and trust

Opening a repository loads its project inputs by design: settings, extensions, hooks, tools, commands, skills, rules, and project MCP configuration. To exclude project `.mcp.json` for one invocation, pass `--config <file>` pointing at a YAML overlay with nested keys (a flat `mcp.enableProjectConfig: false` line is ignored):

```yaml
mcp:
   enableProjectConfig: false
```

Recheck both backend ports after publishing: the gateway is reachable only
via your private Serve mapping, and the broker is not mapped at all.

Share the reported `https://…ts.net` origin and the recipient's scoped NeoPi
key separately. Tailscale restricts who can reach the listener; NeoPi's bearer
still controls access to `/v1/*` and `/admin/api/*`. Use **Serve, not Funnel**;
do not bind to `0.0.0.0`, forward the gateway port on your router, or use the
legacy gateway's `--no-auth` when publishing. Before inviting users, check
that an approved tailnet client with a scoped key can GET `/v1/models`, the
same client without a key gets 401, and an unauthorized tailnet or non-tailnet
client cannot connect. To unpublish, run `tailscale serve --https=443 off`.

## Connect to the NeoPi gateway

Use an inference key assigned by your administrator:

```sh
npi login proxy --url https://gateway.example.com
```

The same certificate confirmation and hidden key prompt described below for
NeoProxy apply. The key is bound to the exact origin, including its port.
You can keep both connections in one profile; `proxy` and `neoproxy` store
their endpoints, keys, and trust separately.
There is one active native `proxy` origin per profile. To use both a personal
and an office gateway, log in to each from a different profile.

Select a granted chat model with `/model proxy/<provider>/<model>`, for
example `proxy/anthropic/claude-opus-5-5`. The qualified name disambiguates
models with the same slug on different providers. NeoPi uses the gateway's
reasoning controls, modalities, limits, and price card, and sends requests
over its native protocol without using local upstream credentials. Refresh
the grant list with `npi models refresh proxy`. An explicit CLI selector
`--model proxy/<provider>/<model>` reports a missing grant rather than
falling back to another provider with the same model ID.

For direct gateway API callers, the `id` in `GET /v1/models` is the exact
request selector. Bare model IDs choose the highest-priority eligible
provider; a denied qualified ID never falls back to another provider.
The gateway can accept an unlisted qualified ID when a grant permits it,
but inferred metadata for that ID is not published in the catalog.

## Connect to NeoProxy

NeoProxy keeps provider accounts and routing on the proxy. Connect NeoPi with
the server URL and an existing inference API key assigned by your administrator:

```sh
npi login neoproxy --url https://proxy.example.com
```

On HTTPS connections, NeoPi first inspects the TLS certificate without sending
HTTP requests or credentials. It shows the requested hostname, canonical origin,
server certificate SHA-256 fingerprint, and CA SHA-256 fingerprint. Compare both
fingerprints with your administrator over a trusted channel, then explicitly
confirm trust. Only then does NeoPi ask for the administrator-assigned inference
key in a hidden prompt and validate it with authenticated `GET /v1/models`.
It does not sign in to the dashboard, create keys, or ask you to log in to an
upstream provider plan. Your administrator controls model grants and routing.

The confirmed CA and fingerprint are saved **beside this provider's key in the
normal credential store**, even when the inspection connection was already
trusted through a public, system, or pre-existing extra CA. They never go into
`models.yml`, the process environment, or the system/global certificate store.
Reopening the profile reuses that explicit credential-local pin for discovery
and inference; `NODE_EXTRA_CA_CERTS` is not needed. Trust is bound to the exact
HTTPS origin, including its port. Authenticated requests verify the hostname,
certificate validity, and confirmed CA, and refuse redirects. A changed origin
or CA requires a new explicit connection; a failed pin never falls back to
ambient trust or insecure TLS.

An untrusted private-CA server must serve its **complete certificate chain,
including the private root CA**. A leaf-only or incomplete private chain cannot
supply a CA for confirmation. Public/already-trusted servers need not send a
redundant root when the runtime's verified chain or CA store supplies it.
NeoPi never treats a server leaf as a CA or fetches trust from a speculative
management endpoint.

Only nonsecret endpoint/discovery settings are saved in provider configuration.
An existing `/v1` suffix is normalized; meaningful reverse-proxy prefixes such
as `/team/neo` are preserved. No hand-written `models.yml` or copied upstream
credentials are needed. `/login` → **NeoProxy** (or `/login neoproxy`) uses the
same flow inside a session. Without `--url`, the server URL is requested first.
A graphical/control host must explicitly support both native trust confirmation
and hidden secret input; advertising those capabilities is not user consent.
There is no command-line key flag, so keys do not enter shell history or process
arguments. `http://127.0.0.1:PORT` (also `localhost` and `[::1]`) is supported for
local use only; that cleartext loopback exception has no TLS certificate or
fingerprint confirmation and must not be presented as TLS-verified.

Granted models appear under the NeoProxy provider. For a server model named
`neoproxy/office-cheap`, the complete NeoPi selector is `neoproxy/office-cheap`:
the provider supplies the one `neoproxy/` prefix, and requests still send the
server-issued ID unchanged. Select it with `/model`, or use
`/roles` to assign it to an existing model role. A missing grant is an empty
catalogue, not a fallback to a direct provider account.

Before durable credential persistence begins, refusing trust, cancelling
validation, an invalid key, or an invalid catalogue leaves existing credentials,
trust, and endpoint configuration unchanged. A valid empty catalogue can still
connect; ask your administrator to assign models to the key.

Commit stores the validated, origin-bound credential first, then activates
nonsecret endpoint settings. Once durable persistence starts, activation
finishes even if cancellation arrives. A credential-store failure cannot publish
the new endpoint with an old key. If the later settings write fails or conflicts
with a concurrent edit, login reports that the validated credential was stored
but the settings save did not complete. The new key cannot be sent to a
different previous origin, including for cleartext loopback. Check the endpoint
settings and reconnect after fixing the write conflict or storage problem.

Successful explicit reconnect replaces this profile's active NeoProxy
connection. Prior API-key rows are soft-disabled, not physically deleted;
revalidating the same key reuses its stored row identity. No server-issued key
is revoked.

Use `/logout` → **NeoProxy** to deactivate the locally stored inference key and its private-CA trust. This does
not revoke the key at the server; ask your NeoProxy administrator to revoke or
replace an assigned key when needed.


## GitHub releases

The **CI** workflow publishes a stable release on pushes to `neopi`. Pushes to
`nightly` run checks without publishing. Publishing waits for the binary builds
and their platform smoke checks, not the unrelated CI validation jobs.

To publish manually, open **Actions → CI → Run workflow**. Under **Use workflow
from**, choose `nightly` for a prerelease or `neopi` for a stable release. The
selected branch determines the source commit. For example:

```sh
gh workflow run ci.yml --repo PsychedelicShayna/neopi --ref nightly
```

Tags derive from `packages/coding-agent/package.json`: stable builds use
`v<version>+build.<run-id>.<attempt>` and nightlies use
`v<version>-nightly.<short-sha>.<run-id>.<attempt>`. Repeated builds get new tags;
existing releases and tags are never overwritten or deleted. Release assets
include all platform binaries, the browser relay extension, legal notices and
`SHA256SUMS.txt`. The fork publishes only to GitHub; the inherited npm,
build.stencil.so and upstream Homebrew publishing jobs have been removed.

After promotion to `neopi`, check that its push publishes a stable release marked
**Latest**. A manual run on `nightly` publishes a prerelease without replacing
that stable release. A local `./build.sh` does not publish a release or change
your installed binary automatically.

### CI checks and platform coverage

PRs run Linux checks and reuse cached Linux native addons. Docs-only changes
(`*.md` or `docs/**`) skip NeoPi checks on PRs and `nightly` pushes. Rust
validation, license checks, and the Bazel lockfile check run when Rust, Bazel,
or the CI workflow changes, and always on `neopi` pushes and manual runs.
Deck has a separate Linux workflow for changes under `deck/` or to its
workflow, and can also run manually.

Every release run builds the remaining native targets and cross-compiles eight
release binaries on Linux:
Linux glibc and musl on x64 and ARM64, macOS on Intel and Apple Silicon, and
Windows on x64 and ARM64.

Every release binary then runs `--version` and `--smoke-test` on its target
platform. macOS uses macOS runners and verifies the code signature; Windows
uses Windows runners; musl uses Alpine containers. These are startup and worker
smoke checks, not the full TypeScript test suite on every OS.

The three boxes in `.github/PULL_REQUEST_TEMPLATE.md` are the author's manual
verification notes, not CI jobs or required status checks. Leave an unchecked
box with a reason when that check was not run. Keep useful validation red until
its underlying failure is repaired; an obsolete publisher is different from a
failing regression test.

## Updating

`npi update` shows the installed release, selected channel and any rollback hold.
`npi update --check` checks **PsychedelicShayna/neopi** GitHub releases without
replacing the binary. NeoPi never downloads upstream omp binaries or runs their
installers.

- `npi update stable` / `npi update nightly` synchronizes immediately to the
  latest published release / prerelease, persists that channel and releases a
  rollback hold. An explicit sync may downgrade the installed build.
- `npi update rollback [N]` steps back N releases (default 1) in the installed
  build's channel. The cursor is cumulative: `rollback 2` twice steps back four
  releases. Rollback pauses automatic replacement for this executable across
  all profiles until an explicit sync or channel change.
- Settings → Startup & Updates exposes the existing `update.channel` and
  `update.auto` keys. Automatic updates default to **Notify**; **Auto** installs
  on a later interactive launch, at most once per 24 hours unless the channel changes.
  Running sessions keep their loaded version. Project/session overrides cannot
  silently replace a machine-wide executable.
- Every install selects the exact platform asset, verifies its release's
  `SHA256SUMS.txt`, smoke-checks the staged executable and retains `npi.previous`.
- Before migrating definitions, finish any running updates and run `npi update`
  in each installation with an interrupted update. Keep the recovery files.
  **Do not update from old builds or run old recovery helpers after migration.**
  NeoPi cannot detect every installation or stop an old updater started after
  its [pre-migration check](docs/neopi-fork.md).
- POSIX replacement is atomic. Windows uses **recoverable replacement**:
  checksum-verified `npi.exe.new`, running image renamed to `npi.exe.old`, then
  the new image published, with immediate restoration if publication fails.
  A separate `npi.exe.recover.ps1` reads the journal and can recover even when
  `npi.exe` is missing. Run it with
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\npi.exe.recover.ps1`.
  Never manually rename `npi.exe.old` into place: it may not read the current
  definition layout. Keep the recovery files if the helper refuses the swap.
  Real Windows loader/filesystem verification remains **unverified** pending
  the prerelease Windows check; injected-failure checks are not that proof.
- The recovery updater starts at **18.18.8**, first source commit
  `d2774cb85c99459da0cf4d33a5fc9ccc40e9ea88`. Older releases, and same-version
  builds that cannot be verified to include that commit, require an interactive
  `INSTALL LEGACY` acknowledgement; automatic updates never install them.
  Their recovery commands may be absent. Retain `npi.previous` or reinstall
  manually to recover.
- Recovery commands dispatch before the ordinary CLI, native startup, settings
  migrations, extensions and TUI. If the raw settings YAML is unreadable, binary
  recovery can still proceed without overwriting that file; it reports that
  the channel could not be persisted.

The preserved fork-aware source workflow is now **`npi update source`**.
Maintainers integrating upstream source must use the origin-based topic checkout
and PR procedure in [docs/agents/upstream-sync.md](docs/agents/upstream-sync.md);
the remote default branch is the source of truth. `npi update --plugins`
continues to update plugins independently. Manual platform downloads remain at
[our GitHub releases](https://github.com/PsychedelicShayna/neopi/releases).

## Capture an idea

`npi idea "describe the change"` starts an interactive issue funnel. It reads the tracker conventions, checks for duplicates, asks for missing boundaries and acceptance, and shows the proposed issue for approval before publishing to `PsychedelicShayna/neopi`. To shorten the command in a POSIX shell, optionally add `alias ni='npi idea'` to your shell configuration, then run `ni "describe the change"`.

## Working on NeoPi

The [TUI library](packages/tui) renders one reactive component tree as terminal rows or native TSP elements.

- Read [AGENTS.md](AGENTS.md) before changing code or installing a build.
- Read [docs/neopi-fork.md](docs/neopi-fork.md) before changing fork-specific behavior.
- Track work in [GitHub Issues](https://github.com/PsychedelicShayna/neopi/issues).
- Follow [issue-tracker mechanics](docs/agents/issue-tracker.md) and [label meanings](docs/agents/issue-labels.md) when publishing or triaging issues.

## License

NeoPi is licensed under the [MIT License](LICENSE).

Third-party and vendored code remains under its respective license. Each shipped component carries its own `THIRD-PARTY-NOTICES.txt`: the CLI (`packages/coding-agent`), the native addon (`packages/natives`), and robomp (`python/robomp`). `npi --license` prints the CLI and addon notices.

Copyright notices carried by this repository:

- Copyright © 2025 Mario Zechner
- Copyright © 2025–2026 Can Bölük
- Copyright © 2026 Stencil Labs, Inc.
- Copyright © 2026 PsychedelicShayna
