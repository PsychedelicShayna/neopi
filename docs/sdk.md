# SDK

The SDK is the in-process integration surface for `@oh-my-pi/pi-coding-agent`.
Use it when you want direct access to agent state, event streaming, tool wiring, and session control from a Bun process.

If you need cross-language/process isolation, use RPC mode instead.

## Installation

```bash
bun add @oh-my-pi/pi-coding-agent
```

Requires Bun 1.4.4 or newer. Before the first model-backed prompt, configure
credentials for a provider or run a keyless local provider; see
[Providers](./providers.md). Session construction can succeed without an
available model, but prompting cannot.

## Entry points

The package root, `@oh-my-pi/pi-coding-agent`, is the complete embedding surface. It includes `createAgentSession` and the focused `/sdk` exports, plus lower-level session, auth, model, mode, extension, and tool APIs.

Import these core embedding APIs from the package root:

- `createAgentSession`
- `SessionManager`
- `Settings`
- `AuthStorage`
- `ModelRegistry`
- `AgentRegistry`, `AgentIdConflictError`
- `discoverAuthStorage`
- Discovery helpers (`discoverExtensions`, `discoverSkills`, `discoverContextFiles`, `discoverPromptTemplates`, `discoverSlashCommands`, `discoverCustomTSCommands`, `discoverMCPServers`)
- Tool factory surface (`createTools`, `BUILTIN_TOOLS`, tool classes)

The narrower `@oh-my-pi/pi-coding-agent/sdk` subpath exports `createAgentSession`, its option/result types, `Settings`, `AgentRegistry`, discovery and system-prompt helpers, workspace-tree helpers, selected extension/MCP/tool types, and selected tool classes/factories. It does **not** export `SessionManager`, `AuthStorage`, or `ModelRegistry`; import those three from the package root as the examples below do.

The injected `api.pi` in extensions, hooks, custom commands, and custom tools resolves the host SDK on first access. Registering callbacks or loading bundled commands does not eagerly load the full SDK and interactive composer.

## Quick start (auto-discovery defaults)

```ts
import { createAgentSession } from "@oh-my-pi/pi-coding-agent";

const { session, modelFallbackMessage } = await createAgentSession();

if (modelFallbackMessage) {
	process.stderr.write(`${modelFallbackMessage}\n`);
}

const unsubscribe = session.subscribe(event => {
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
		process.stdout.write(event.assistantMessageEvent.delta);
	}
});

await session.prompt("Summarize this repository in 3 bullets.");
unsubscribe();
await session.dispose();
```

## Process shutdown

Importing the SDK installs no signal or fatal-error handlers; the host owns its process lifecycle. OMP's registered cleanup still runs when the process exits. To run it earlier in an asynchronous shutdown, call `postmortem.cleanup()` from `@oh-my-pi/pi-utils` after disposing sessions.

## What `createAgentSession()` discovers by default

`createAgentSession()` follows “provide to override, omit to discover”.

If omitted, it resolves:

- `cwd`: `getProjectDir()`
- `agentDir`: `~/.omp/agent` (via `getAgentDir()`)
- `authStorage`: `discoverAuthStorage(agentDir, { settings, cwd })`
- `modelRegistry`: a `ModelRegistry` using that auth store, `<agentDir>/models.yml`, effective settings, and the agent-directory model cache; background `refreshInBackground()` when the registry is not provided
- `settings`: `await (await Settings.init({ cwd, agentDir })).cloneForCwd(cwd)`, one per session: its model preset (`/modelpreset switch`, `modelPreset`) stays with that session. Changes made later on the `Settings.init` instance itself do not reach it.
- `sessionManager`: `SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, agentDir))` (file-backed)
- skills/rules/context files/prompt templates/slash commands/extensions/custom TS commands
- built-in tools via `createTools(...)`
- MCP tools (enabled by default; Exa MCP servers are folded into native Exa integration, and browser automation MCP servers are filtered when the built-in Eval browser prelude is enabled)
- LSP integration (enabled by default)
- `eventBus`: new `EventBus()` unless supplied

### Required vs optional inputs

Typically you must provide only what you want to control:

```ts
function createAgentSession(options?: CreateAgentSessionOptions): Promise<CreateAgentSessionResult>;
```

- **Must provide**: nothing for a minimal session
- **Usually provide explicitly** in embedders:
   - `sessionManager` (if you need in-memory or custom location)
   - `authStorage` + `modelRegistry` (if you own credential/model lifecycle)
   - `model` or `modelPattern` (if deterministic model selection matters)
   - `settings` (if you need isolated/test config)

For multiple concurrent top-level sessions in one process, give each one a
distinct `agentId`; see [Hosting several top-level sessions](#hosting-several-top-level-sessions).

## Session manager behavior (persistent vs in-memory)

`AgentSession` always uses a `SessionManager`; behavior depends on which factory you use.

### File-backed (default)

```ts
import { createAgentSession, SessionManager } from "@oh-my-pi/pi-coding-agent";

const { session } = await createAgentSession({
	sessionManager: SessionManager.create(process.cwd()),
});

console.log(session.sessionFile); // absolute .jsonl path
```

- Persists conversation/messages/state deltas to session files.
- Supports resume/open/list/fork workflows.
- `session.sessionFile` is defined.

### In-memory

```ts
import { createAgentSession, SessionManager } from "@oh-my-pi/pi-coding-agent";

const { session } = await createAgentSession({
	sessionManager: SessionManager.inMemory(),
});

console.log(session.sessionFile); // undefined
```

- No filesystem persistence.
- Useful for tests, ephemeral workers, request-scoped agents.
- Session methods still work, but persistence-specific behaviors (file resume/fork paths) are naturally limited.

### Resume/open/list helpers

```ts
import { SessionManager } from "@oh-my-pi/pi-coding-agent";

const recent = await SessionManager.continueRecent(process.cwd());
const listed = await SessionManager.list(process.cwd());
const opened = listed[0] ? await SessionManager.open(listed[0].path) : null;
```

## Model and auth wiring

`createAgentSession()` uses `ModelRegistry` + `AuthStorage` for model selection and API key resolution.

If both `authStorage` and `modelRegistry` are supplied,
`modelRegistry.authStorage` MUST be the same instance; session creation rejects
divergent stores.

### Explicit wiring

```ts
import { createAgentSession, discoverAuthStorage, ModelRegistry, SessionManager } from "@oh-my-pi/pi-coding-agent";

const authStorage = await discoverAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
await modelRegistry.refresh();

const available = modelRegistry.getAvailable();
if (available.length === 0) throw new Error("No authenticated models available");

const { session } = await createAgentSession({
	authStorage,
	modelRegistry,
	model: available[0],
	thinkingLevel: "medium",
	sessionManager: SessionManager.inMemory(),
});
```

### Selection order when `model` is omitted

When no explicit `model`/`modelPattern` is provided:

1. restore model from existing session (if restorable + key available)
2. settings default model role (`default`)
3. an authenticated provider-default model in availability order (falling back to the first authenticated available model when no provider default is present)

If restore fails, `modelFallbackMessage` explains fallback.

### Auth priority

`AuthStorage.keys.get(...)` resolves in this order:

1. runtime override (`keys.setRuntime`, used by CLI `--api-key`)
2. config-sourced API key override (`models.yml` provider `apiKey`)
3. stored OAuth credential, including refresh when needed
4. API key persisted by a successful `/login`
5. provider environment variables
6. other stored API-key credential in `agent.db` / broker-backed storage

Configured values are resolved asynchronously through the registry-installed resolver; catalog construction does not execute credential commands. `ModelRegistry.getProviderHeaders(provider)` and `resolveModelHeaders(model, signal?)` return promises. For direct provider requests, await the latter instead of reading config-backed values from `model.headers`. The AI client's `stream()` and `streamSimple()` materialize `model.resolveHeaders` automatically for each request attempt, including authentication retries.

## Event subscription model

Subscribe with `session.subscribe(listener)`; it returns an unsubscribe function.

```ts
const unsubscribe = session.subscribe(event => {
	switch (event.type) {
		case "agent_start":
		case "turn_start":
		case "tool_execution_start":
			break;
		case "message_update":
			if (event.assistantMessageEvent.type === "text_delta") {
				process.stdout.write(event.assistantMessageEvent.delta);
			}
			break;
	}
});
```

`AgentSessionEvent` includes core `AgentEvent` plus session-level events:

- `auto_compaction_start` / `auto_compaction_end`
- `manual_compaction_start` / `manual_compaction_end` (`compact()`, `/compact`, extension `ctx.compact()`)
- `auto_retry_start` / `auto_retry_end`
- `retry_fallback_applied` / `retry_fallback_succeeded`
- `model_changed`
- `thinking_level_changed`
- `ttsr_triggered`
- `todo_reminder` / `todo_auto_clear`
- `irc_message`
- `notice`
- `goal_updated`
- `queue_update` (displayable `steering` and `followUp` string-array snapshots)
- `cache_warming_start` / `cache_warming_end`
- `config_warnings_changed`
- `advisor_cost_changed` / `advisor_yielded`
- `advisor_catchup_start` / `advisor_catchup_end` (the run is parked at a turn boundary until the named `advisors` catch up on review)

`agent_end` includes `messages` and optional telemetry fields. It fires exactly
once per run, when the run is over: nothing is streaming, no continuation is
scheduled, and no background job, child agent or queued message can resume it.
A model loop that stops while the run goes on emits `agent_pause` instead
(`messages`, `yielded`, `awaiting`): `yielded: false` means the session
continues the model's own work (retry, compaction continuation, stop-time
reminder); `yielded: true` means the agent finished its turn and the run waits
on queued input, a peer message, a background job or a child agent, with
`awaiting: true` when only that outside work can resume it. Use
`session.isRunActive`, `session.wakeSources` and `session.waitForRunEnd()` to
inspect or await the run.

The RPC and JSON print streams, the collab wire and the extension `agent_end`
keep their per-loop shape: every stopped loop is an `agent_end`, with
`isTerminal: false` (RPC/JSON/collab) or `willContinue: true` (extensions) while
the run goes on.

## Prompt lifecycle

`session.prompt(text, options?)` is the primary entry point.

Behavior:

1. optional command/template expansion (`/` commands, custom commands, file slash commands, prompt templates)
2. if currently streaming:
   - `streamingBehavior: "steer" | "followUp"` chooses how `prompt()` queues
   - without it, a turn the agent started on its own (an IRC wake, a background-job delivery, a scheduled continuation) is waited out and the prompt runs next; it is rejected while another client prompt is in flight
   - extension `sendUserMessage(content)` defaults to steer when `deliverAs` is omitted
   - queued messages are preserved instead of throwing work away
3. if idle:
   - validates model + API key
   - appends user message
   - starts agent turn

Related APIs:

- `sendUserMessage(content, { deliverAs?, attribution? })`
- `steer(text, images?, { attribution? })`
- `followUp(text, images?, { synthetic?, attribution? })`
- `sendCustomMessage({ customType, content, ... }, { deliverAs?, triggerTurn? })`
- `abort()`

`deliverAs: "aside"` (both APIs) delivers at the next agent step boundary without interrupting the current tool batch, instead of steering (which skips remaining tools) or waiting for the run to finish. The one exception is a running interruptible `wait` or `vibe_wait`, which an aside ends so the message is not delayed behind it. When the session is idle both start a turn instead (in plan mode the custom message is folded into context without a turn).

## Idle maintenance

A session starts no autonomous idle work until its owner opts in with `session.enableIdleMaintenance({ isBlocked?, scheduledTurn?, onRecap? })`; the interactive TUI does, SDK, RPC and print sessions do not. After a turn whose last message is a generated assistant reply (text, thinking or a tool call, even if the turn was then aborted), once nothing is live, admitted, queued or scheduled, the session generates the idle recap (`recap.*` settings), journals it in the history database and passes the full nonblank reply to `onRecap`; the recap never enters the transcript or model context. Idle compaction (`compaction.idle*` settings) also waits until no background job or delivery can wake the session. `isBlocked` says the owner wants no autonomous work (a draft being composed, a view that left, startup unfinished); `scheduledTurn` says the owner has decided to start a turn it has not yet admitted. Call `session.refreshIdleMaintenance()` when either answer changes: work that is no longer wanted is dropped and what the stretch still owes is re-armed with a fresh delay. Repeated activation keeps the first owner's options; session disposal owns cleanup.

## `AgentSession` lifecycle and disposal

Call `await session.dispose()` when the embedder is completely done with a session. `dispose()` starts disposal itself and is idempotent: repeated or concurrent calls receive the same teardown promise, so shutdown events and owned resources are not drained twice.

`beginDispose()` is the synchronous admission barrier for wrappers that must await their own teardown before calling `dispose()`. Call it before the wrapper's first `await`; otherwise deferred work can enter the gap. It immediately marks the session disposed, cancels memory startup, title generation, and auto-learn capture, clears queued yield/asides, stops advisor runtime, detaches aside delivery, and rejects new eval executions. Deferred session work checks the disposed state and is dropped or skipped. `beginDispose()` is also idempotent, and the later `dispose()` call remains required to finish asynchronous cleanup.

```ts
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";

async function closeEmbeddedSession(session: AgentSession, closeHostInputAndUi: () => Promise<void>): Promise<void> {
	session.beginDispose(); // no new deferred work may enter after this point
	await closeHostInputAndUi();
	await session.dispose();
}
```

During asynchronous disposal, the session records and synchronously flushes its exit diagnostic, emits `session_shutdown` once, stops extension fallback timers, aborts retries, compaction, and the active agent turn, and gives post-prompt and auto-learn work bounded time to settle. It then tears down session-owned async jobs, eval kernels, browser tabs, native computer sessions, MCP connections, advisor state, and memory state concurrently. These subsystem drains are best-effort and bounded where applicable; failures are logged rather than preventing the remaining subsystem cleanup.

Only after work capable of appending session entries has settled does disposal clean up an empty moved session, close the `SessionManager`, close provider session state, disconnect the agent, and remove listeners. A failure from the final persistence cleanup or `SessionManager.close()` rejects the shared disposal promise; individual provider-session close failures are logged.

### Exiting with the parent process

A worker process that embeds the SDK should not outlive the host that spawned it. The CLI's print and json modes install this binding by default; embedders opt in with `exitWithParent()`:

```ts
import { createAgentSession, exitWithParent } from "@oh-my-pi/pi-coding-agent";

// Record the parent as early as possible: after the host dies, process.ppid
// names the process this one was reparented to instead.
const parentExit = exitWithParent();
const { session, mcpManager } = await createAgentSession({ /* ... */ });
parentExit.attach({ session, mcpManager });
```

When the parent dies, including by SIGKILL, the helper aborts every attached session and disposes it with a `SIGHUP` reason and bounded drain windows. That abnormal reason is persisted so a model-only turn can be recovered as interrupted on resume. Disposal covers what only `dispose()` releases: `session_shutdown`, browser tabs, computer sessions, provider state and the persistence flush. The helper also tears down owned child processes: MCP servers (stdio servers' `setsid` process groups get SIGTERM, then SIGKILL), each attached session's async jobs, LSP servers, eval kernels, and every `postmortem` cleanup registration, including `exitOnly` registrations. A target attached while parent-death cleanup is already running joins that cleanup pass. After at most `teardownMs` (default `EXIT_WITH_PARENT_TEARDOWN_MS`, 2 s) the helper SIGKILLs any detached MCP process group still alive and hard-exits with `exitCode` (default `EXIT_WITH_PARENT_EXIT_CODE`, 129). Child processes are torn down even if the parent dies before any session is attached. `attach()` returns a detach function; `stop()` ends the watch.

`watchParentProcess({ parentPid?, pollIntervalMs?, natives?, onParentExit })`
is the underlying watchdog for workers that need their own shutdown path.
It polls `process.ppid` and the parent pid every `PARENT_WATCHDOG_POLL_MS`
(1 s) by default. Pass `natives: { Process, ProcessStatus }` from
`@oh-my-pi/pi-natives` to also watch through a native process handle (`pidfd`
on Linux), which notices the parent's death immediately;
`exitWithParent()` always does this. If a native wait fails or returns without
observing an exit while the parent remains alive, the poll continues instead
of firing a false parent-death callback. The native API is injected, not
imported, so a module can import the watchdog without paying the native
addon's load cost. The watchdog calls `onParentExit` once, asynchronously,
including when the parent was already gone at install time. The poll timer
is unref'd, and `stop()` cancels the native wait, so a stopped watchdog
never keeps the event loop alive.

## Hosting several top-level sessions

One process can host several live top-level sessions ("roots"), for example one per workspace in a multi-session UI. Each root is a fully capable session: its own subagents, async jobs, artifacts, and event streams.

- **One id per live root.** Pass a distinct `agentId` for every concurrently live top-level session, and a fresh one per generation if you recreate a root while its old generation may still be disposing. `createAgentSession()` never replaces a registered agent it does not own: a duplicate id, including a second session that omits `agentId` and so defaults to `"Main"`, rejects with `AgentIdConflictError` (its `agentId` field names the conflict). The existing session stays registered and fully usable, and the rejected construction releases what it acquired. Omitting `agentId` is fine for a single-session embedder or the CLI.
- **Per-root async job domains.** Every top-level session owns its own async job manager (`session.asyncJobManager`). Background bash, task subagents, eval workpools and completions, `wait` delivery, and `getAsyncJobSnapshot()` stay inside the root that started them. Subagents inherit their root's manager explicitly, so creating or disposing another root never disables or retargets a root's async work.
- **Root-wide cancellation.** `await session.cancelRootWork({ timeoutMs })` cancels every job in the root's domain (its own and every descendant's), waits up to `timeoutMs` (default 5 s) for them to settle, then releases the root's kept-alive subagents. It resolves `{ settled, pendingJobIds }`. Other roots are untouched and the session stays usable, so it can launch new work afterward. It does not abort the root's own in-flight turn; call `session.abort()` first if you want that. Only top-level sessions have a domain; calling it on a subagent session throws. `dispose()` performs the same teardown for that root only. When the last live root is disposed, the shared agent lifecycle is torn down as before.
- **Scoped child ids.** Subagents of a root whose id is not `"Main"` get ids nested under the root id, such as `DeckA.Research` and `DeckA.Research.Research`, so two roots can both spawn `Research` without colliding in the registry, `agent://`/`history://` routing, or artifact file names. The default `"Main"` root keeps unprefixed ids. Repeated labels inside one root still become `Research-2`, `Research-3`, and so on, and a resumed session reserves ids already on disk.
- **Global compatibility views.** A few process-wide fallbacks follow the most recently created root: the active skill and rule lists behind `skill://` and `rule://`, and the `local://` override. Tool calls resolve these through their own session's context first, so a newer root never retargets an older root's tools. Only code that reads the process-wide fallbacks directly sees last-root-wins behavior.

```ts
import { AgentIdConflictError, createAgentSession, SessionManager } from "@oh-my-pi/pi-coding-agent";

const { session: deckA } = await createAgentSession({
  agentId: "DeckA",
  cwd: "/work/a",
  sessionManager: SessionManager.create("/work/a"),
});
const { session: deckB } = await createAgentSession({
  agentId: "DeckB",
  cwd: "/work/b",
  sessionManager: SessionManager.create("/work/b"),
});

try {
  await createAgentSession({ agentId: "DeckA" });
} catch (error) {
  if (!(error instanceof AgentIdConflictError)) throw error;
  // deckA is still registered and running.
}

await deckA.cancelRootWork({ timeoutMs: 3_000 }); // drains DeckA only
await deckA.dispose(); // deckB keeps running
await deckB.dispose();
```

## Tools and extension integration

### Built-ins and filtering

- Built-ins come from `createTools(...)` and `BUILTIN_TOOLS`.
- `toolNames` requests named tools and can enable tools that are disabled by
  default; by itself it is **not** an allowlist.
- Set `restrictToolNames: true` to limit the session to the names in
  `toolNames`. Restricted sessions disable ambient MCP, extensions, custom
  commands, and LSP by default.
- Restricted children retain hooks/providers from the parent's
  `preloadedPreparedExtensions`, rebound to their own session. Their contributed
  tools cannot extend or replace the restricted tool set, even when registered
  later, unless `allowRestrictedExtensionTools: true`.
- `allowRestrictedExtensionTools: true` admits tools registered by those bound
  extensions, including same-name overrides of built-ins (for example a
  sandboxed `bash`). An admitted tool starts active only when its name appears
  in `toolNames`; the extension can enable or hide tools afterwards with
  `pi.setActiveTools(...)`. Extension sources stay restricted (no discovery,
  inline `extensions`, or extension paths). Restricted task subagents of the
  session, including revived ones, inherit the opt-in. Isolated (worktree)
  subagents bind no parent extensions, so nothing is admitted there.
- In a restricted session, SDK-supplied `customTools` are excluded unless
  `allowRestrictedCustomTools: true` and their names also appear in
  `toolNames`.
- Hidden tools (for example `yield`) are opt-in unless required by options.
- Grant [`irc`](./tools/irc.md) in `toolNames` to allow peer and group messaging independently of `write`, including in a restricted session. `enableIrc: false` disables it.

```ts
const { session } = await createAgentSession({
	toolNames: ["read", "grep", "glob", "write"],
	restrictToolNames: true,
	requireYieldTool: true,
});
```

### Extensions

- `extensions`: inline `ExtensionFactory[]`. In-process child sessions rebind
  them; worker-thread subagents cannot import a closure and run without them
  (see [Extension loading](./extension-loading.md#restricted-children-and-revival)).
  Hooks that must run there belong in an extension file.
- `additionalExtensionPaths`: load extra extension files
- `disableExtensionDiscovery`: disable ambient scanning; explicit paths and
  inline factories still load
- `preloadedExtensions`: reuse an extension set loaded early by the same
  session-owning process. Never pass loaded extension instances from a parent
  to another session; use `preloadedPreparedExtensions` so each session gets its
  own `ExtensionAPI` binding.
- `preloadedPreparedExtensions`: already-imported factories to rebind, including
  in restricted children; does not reevaluate the module graph.
- `extensionRoots`: a live owner-root provider for child discovery and revival.
  Its explicit roots, discovery mode, and configured roots take precedence over
  the child's local extension-loading inputs.

### Runtime tool set changes

`AgentSession` supports runtime activation updates:

- `getActiveToolNames()`
- `getAllToolNames()`
- `setActiveToolsByName(names)`
- `refreshMCPTools(mcpTools)`

System prompt is rebuilt to reflect active tool changes.

## Discovery helpers

Use these when you want partial control without recreating internal discovery logic:

- `discoverAuthStorage(agentDir?, options?)` (effective settings/cwd and credential-discovery options)
- `discoverExtensions(cwd?)`
- `discoverSkills(cwd?, _agentDir?, settings?)`
- `discoverContextFiles(cwd?, _agentDir?, disabledExtensions?)`
- `discoverPromptTemplates(cwd?, agentDir?)`
- `discoverSlashCommands(cwd?)`
- `discoverCustomTSCommands(cwd?, agentDir?)`
- `discoverMCPServers(cwd?)`
- `buildSystemPrompt(options?)`

## Build identity (`BUILD_INFO`)

The package version stays the same across many NeoPi commits, so embedders that need to know which source tree they loaded read `BUILD_INFO`:

```ts
import { BUILD_INFO } from "@oh-my-pi/pi-coding-agent";
// { version: "18.3.2", gitSha: "955b7b385f986e01906f1fb178e01583f147543f", dirty: false }
```

- `gitSha` is the full commit. A source tree resolves it when the module first loads, from the checkout that contains `packages/coding-agent/src/build-info.ts`, never from `process.cwd()`. Later cwd or HEAD changes do not alter it. Linked worktrees (a `.git` file) work like any checkout. A copy that is not the root of its own checkout, for example one under an application's `node_modules`, reports `null` instead of the enclosing repository.
- `dirty` is `true` when tracked files have staged or unstaged changes. Untracked and ignored files (generated bundles, native addons, dependencies) never count.
- Unknown state, such as a non-git source or a failed status query, reports `gitSha: null` and `dirty: null`. Unknown is never reported as clean.
- Compiled binaries report the source identity they were built from, baked in at build time and resolved before any generator touches tracked files. They never look at the runtime directory's checkout.

`BUILD_INFO` identifies source only. It does not certify API compatibility with a given host, or which native addon build is loaded.

## Host integration options

- `hasUI` defaults to `false`; enable it only for hosts with interactive UI.
- `interactivePrompts` defaults to `hasUI`. A non-TUI host that can answer
  synchronous prompts can set it to `true` to enable `ask` without enabling
  UI-only startup behavior such as LSP warmup.
- `telemetry: {}` enables agent-loop OpenTelemetry spans. Without a registered
  host OpenTelemetry SDK, the API uses a no-op tracer.
- `additionalDirectories` adds absolute or cwd-relative workspace roots.
- `providerSessionId` can reuse provider-side session identity while session
  persistence stays isolated; `providerPromptCacheKey` sets a separate cache key.
- `systemPromptTemplate`, `customSystemPrompt`, `appendSystemPrompt`, and
  `systemPrompt` control different prompt layers. See
  [System prompt customization](./system-prompt-customization.md) for their
  replacement and discovery contracts.
## Subagent-oriented options

For SDK consumers building orchestrators (similar to task executor flow):

- `outputSchema`: passes structured output expectation into tool context
- `outputSchemaMode`: selects permissive or strict structured-output enforcement
- `requireYieldTool`: forces `yield` tool inclusion
- `taskDepth`: recursion-depth context for nested task sessions
- `parentTaskPrefix`: artifact naming prefix for nested task outputs
- `bindProcessState`: `false` for helper sessions spawned on a host session's behalf (see below)

These are optional for normal single-agent embedding.

Process-wide state that follows one settings instance — setting effects (theme, request limits, the fallback credential-redaction switch) and discovery provider toggles — is held by every top-level session on its own `settings` until it is disposed. With several live sessions the newest holder drives it, and disposing a session hands it back to the previous holder. Sessions with `parentTaskPrefix`/`taskDepth` or `bindProcessState: false` never take it. Independently of the holder, each session's own provider requests redact credential-shaped tokens per that session's `secrets.enabled`.

## `createAgentSession()` return value

```ts
type CreateAgentSessionResult = {
	session: AgentSession;
	extensionsResult: LoadExtensionsResult;
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	mcpManager?: MCPManager;
	modelFallbackMessage?: string;
	lspServers?: Array<{
		name: string;
		status: "connecting" | "ready" | "error" | "available";
		fileTypes: string[];
		error?: string;
	}>;
	startBackgroundModelDiscovery?: () => Promise<void>;
	eventBus: EventBus;
	subagentEventBus?: EventBus;
};
```

Use `setToolUIContext(...)` only if your embedder provides UI capabilities that tools/extensions should call into.

`subagentEventBus` carries `task:subagent:*` observability frames across the session tree. UI hosts can call `startBackgroundModelDiscovery()` after their first paint to start cache-aware online model discovery.

## Startup performance

`createAgentSession()` runs two background optimizations to overlap I/O with the rest of session setup:

- **Model-host warm-up.** `prewarmModelConnection(model)` (`packages/ai/src/providers/connection-prewarm.ts`) sends a credential-less `HEAD` to the model's API origin through the same transport (proxy, extra CA, TLS options) real requests use, so the next request reuses the pooled socket instead of paying DNS + TCP + TLS. The SDK fires it as soon as the model is resolved, overlapping session setup; the interactive UI repeats it while idle (first frame, model change, typing), throttled to once per 30 s per origin. First-party Anthropic resolves its official endpoint up front and probes Claude Code's `/api/hello`; every other model warms only the origin its last inference request actually reached, so dispatch-time rewrites (Copilot plan hosts, `MOONSHOT_BASE_URL`, regional hosts) are never guessed and nothing is warmed before the first request. The origin must be the provider's own endpoint (its bundled base URL host or a KDL `endpoint-hosts` entry): custom `models.yml` providers, built-in provider ids routed to a gateway, and `ANTHROPIC_BASE_URL`/Foundry gateways are never probed. Failures are silently skipped. Applies to every mode (interactive, print, RPC, ACP).
- **Conditional LSP warmup.** Startup LSP servers (those returned by `discoverStartupLspServers(cwd)`) are only warmed when **all** of these hold:
   - LSP integration is enabled on the session options and `lsp.enabled` is `true`, **and**
   - `options.hasUI === true` (interactive TUI), **and**
   - the `lsp.lazy` setting is disabled (it defaults to `true`).

   With `lsp.lazy` enabled — the default — no language servers are launched at startup at all; each server cold-starts on first use, i.e. when the agent invokes the `lsp` tool or an edit/write touches a file whose extension matches the server's `fileTypes`. Print / script / RPC / ACP invocations (`hasUI=false`) skip the warmup regardless of the setting: they don't render the warmup status indicator and typically finish before the language servers would stabilize, so warming them just spends CPU parsing big `initialize` responses concurrently with the LLM stream consumer and jitters perceived latency. Tools that actually need an LSP server still spin one up on demand through `getOrCreateClient()` — only the _startup_ warmup is skipped. The returned `lspServers` field in `CreateAgentSessionResult` is still populated for UI sessions in lazy mode — recognized servers are discovered (no processes spawned) and reported with status `"available"` so the welcome screen and `/status` can list them; it is `undefined` when LSP integration or `lsp.enabled` is disabled, or `hasUI` is false. Turning `lsp.lazy` off mid-session (via `/settings` or any `settings.set()`/reload) runs the same warmup once for those servers, updating their status in place and emitting the usual `lsp:startup` event.

## Minimal controlled embed example

```ts
import {
	createAgentSession,
	discoverAuthStorage,
	ModelRegistry,
	SessionManager,
	Settings,
} from "@oh-my-pi/pi-coding-agent";

const authStorage = await discoverAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
await modelRegistry.refresh();

const settings = Settings.isolated({
	"compaction.enabled": true,
	"retry.enabled": true,
});

const { session } = await createAgentSession({
	authStorage,
	modelRegistry,
	settings,
	sessionManager: SessionManager.inMemory(),
	toolNames: ["read", "grep", "glob", "edit", "write"],
	restrictToolNames: true,
	enableMCP: false,
	enableLsp: true,
});

session.subscribe(event => {
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
		process.stdout.write(event.assistantMessageEvent.delta);
	}
});

await session.prompt("Find all TODO comments in this repo and propose fixes.");
await session.dispose();
```
