/**
 * State of the Agent Hub transcript viewer: a parked subagent's, an
 * advisor's or a collab guest's transcript (no live in-view session).
 *
 * Local transcripts tail append-only growth: an unchanged file identity and
 * matching sentinel windows mean only new JSONL is parsed and appended; a
 * rewrite, truncation or rotation reloads the whole file. Remote (collab
 * guest) transcripts read the host's byte-capped increments. The message
 * draft revives a parked agent (or steers a live one) on send; advisors are
 * read-only.
 */
import type * as fs from "node:fs";
import type { KeyEvent, Signal, JSXNode } from "@oh-my-pi/pi-tui";
import type { AgentTranscriptLiveFeed, TranscriptLiveState } from "../../../session/transcript/live-state";
import { assistantHasVisibleContent, splitAssistantMessageToolTimeline } from "../../../session/transcript/transcript-render-helpers";
import { ExecRun } from "../../transcript/exec-run";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { type Accessor, signal, untrack } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { isAgentTranscriptReadOnly } from "../../../registry/agent-hub-types";
import { actionKey } from "../../keys/hints";
import { MenuKeyReader } from "../../keys/menu-navigation";
import type { AgentHubRemote } from "../../../modes/view-model/overlays/agent-hub";
import type {
	AgentTranscriptEntry,
	AgentTranscriptSource,
} from "../../../modes/view-model/overlays/agent-transcript-viewer";
import { type TurnUsageSummary, TurnUsageTally } from "../../../modes/view-model/overlays/usage-row";
import { imageContent, type SessionMessageEntryLike, textContent } from "../../../session/transcript/transcript-entry";
import { ToolCall, type ToolCallOptions, type ToolCallResult } from "../../transcript/tool-block";
import type { TextEdit } from "@oh-my-pi/pi-tui";
import { applyEdit, type LineValue } from "./common";
import { collapsesPaste, pasteMarker } from "../../composer/attachments";
import { sanitizePaste } from "../../composer/draft-text";
import { getKeybindings } from "../../../config/keybindings/keybindings";

interface DraftPaste {
	readonly start: number;
	readonly end: number;
	readonly payload: string;
}

interface ViewerDraft extends LineValue {
	readonly pastes?: readonly DraftPaste[];
	readonly serial?: number;
}

function expandedDraft(draft: ViewerDraft): string {
	if (!draft.pastes?.length) return draft.text;
	let at = 0, text = "";
	for (const paste of draft.pastes) {
		text += draft.text.slice(at, paste.start) + paste.payload;
		at = paste.end;
	}
	return text + draft.text.slice(at);
}

export type ViewerAgentStatus = "running" | "idle" | "parked" | "aborted";

/** The registry entry the viewer reads. */
export interface ViewerAgentRef {
	readonly kind: string;
	readonly history?: { readonly readOnly?: boolean };
	readonly status: ViewerAgentStatus;
	readonly parentId?: string;
	readonly sessionFile?: string | null;
}

/**
 * The session's handlers of transcript controls (a prompt's copy and rewind,
 * a reply's copy, a turn's hold menu). The viewer's blocks run the same ones
 * as the session's own transcript.
 */
export interface ViewerTranscriptActions {
	/** A prompt bubble's control or hold-menu entry (`copy-message`, `rewind`, `edit-turn`, …). */
	prompt(act: string, text: string, timestamp: number): void;
	/** A reply's control or hold-menu entry (`copy-answer`, `retry-turn`, …). */
	reply(act: string, message: AssistantMessage, copyText?: string): void;
}

/** The progress snapshot behind the stats row. */
export interface ViewerProgress {
	readonly contextTokens?: number;
	readonly contextWindow?: number;
	readonly durationMs: number;
	readonly toolCount: number;
	readonly cost: number;
}

export interface AgentTranscriptViewerDeps {
	readonly agentId: string;
	readonly transcript: AgentTranscriptSource;
	readonly renderCustom?: (message: Extract<SessionMessageEntryLike["message"], { role: "custom" | "hookMessage" }>, expanded: Accessor<boolean>) => JSXNode;
	readonly showImages?: Accessor<boolean>;
	readonly activityVisible?: Accessor<boolean>;
	readonly live?: AgentTranscriptLiveFeed;
	readonly registry: { get(id: string): ViewerAgentRef | undefined };
	readonly onSlashCommand?: (text: string) => Promise<void>;
	readonly monitor?: { header(): string; canChat(): boolean };
	/** Collab guest: the host serves the transcript. */
	readonly remote?: AgentHubRemote;
	/** Progress snapshot source for the stats row. */
	readonly observers?: { getSession(id: string): { readonly progress?: ViewerProgress } | undefined };
	/** Revive+prompt path of messageable local agents (lazy). */
	readonly lifecycle?: () => {
		ensureLive(
			id: string,
		): Promise<{ prompt(text: string, options: { streamingBehavior: "steer" }): Promise<unknown> }>;
	};
	/** Terminal rows (the viewer fills the screen). */
	readonly terminalRows: () => number;
	/** Keys that toggle tool and thinking expansion (`ctrl+o`). */
	readonly expandKeys: readonly string[];
	/** Keys that close the whole hub. */
	readonly hubKeys: readonly string[];
	/** Close this viewer (back to the hub). */
	readonly onClose: () => void;
	/** Close the viewer and the hub. */
	readonly onHubClose: () => void;
	/** Re-read interval (ms); default 250. */
	readonly pollMs?: number;
	/** Entry to start the terminal view at (opened from an activity row). */
	readonly initialEntryId?: string;
	/** Transcript controls; blocks only show them with a handler. */
	readonly actions?: ViewerTranscriptActions;
	/** The terminal's clock (`hour12`) prompt times follow; the locale default when undefined. */
	readonly hour12?: Accessor<boolean | undefined>;
	/** Opens the inspector of a bash card's command. */
	readonly inspectShell?: ToolCallOptions["inspectShell"];
}

/** One block of the transcript. */
export type ViewerBlock =
	| { readonly kind: "stream"; readonly id: string; readonly message: Signal<AssistantMessage> }
	| { readonly kind: "exec"; readonly id: string; readonly run: ExecRun }
	| { readonly kind: "custom"; readonly id: string; readonly message: Extract<SessionMessageEntryLike["message"], { role: "custom" | "hookMessage" }> }
	| {
			readonly kind: "user";
			readonly id: string;
			readonly text: string;
			readonly synthetic: boolean;
			readonly timestamp: number;
			readonly liveSteered: boolean;
			readonly images: readonly ImageContent[];
	  }
	| {
			readonly kind: "parentIrc";
			readonly id: string;
			readonly parentIrc: { readonly from: string; readonly body: string };
			readonly timestamp: number;
	  }
	| {
			readonly kind: "assistant";
			readonly id: string;
			readonly original: AssistantMessage;
			readonly message: AssistantMessage;
			readonly usage: TurnUsageSummary | undefined;
	  }
	| { readonly kind: "tool"; readonly id: string; readonly call: ToolCall }
	| { readonly kind: "compaction"; readonly id: string; readonly message: Extract<SessionMessageEntryLike["message"], { role: "compactionSummary" }> }
	| { readonly kind: "branch"; readonly id: string; readonly summary: string };

const POLL_MS = 250;
/** Every Nth idle poll re-reads the sentinels (rewrites that keep size and mtime). */
const SENTINEL_CHECK_EVERY = 5;
const SENTINEL_BYTES = 4096;

interface Sentinel {
	readonly offset: number;
	readonly bytes: Buffer;
}

interface LocalState {
	readonly path: string;
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	/** Bytes after the last complete line. */
	readonly pending: string;
	readonly sentinels: readonly Sentinel[];
}

function readRange(source: AgentTranscriptSource["fs"], file: string, offset: number, length: number): Buffer {
	const buffer = Buffer.alloc(Math.max(0, length));
	if (length <= 0) return buffer;
	const fd = source.openSync(file, "r");
	try {
		let read = 0;
		while (read < length) {
			const n = source.readSync(fd, buffer, read, length - read, offset + read);
			if (n <= 0) break;
			read += n;
		}
		return read === length ? buffer : buffer.subarray(0, read);
	} finally {
		source.closeSync(fd);
	}
}

/** The head and tail windows of the first `size` bytes. */
function sentinelWindows(size: number): number[] {
	if (size <= 0) return [];
	const tail = Math.max(0, size - SENTINEL_BYTES);
	return tail === 0 ? [0] : [0, tail];
}

function sentinelsOf(data: Buffer): Sentinel[] {
	return sentinelWindows(data.byteLength).map(offset => ({
		offset,
		bytes: Buffer.from(data.subarray(offset, Math.min(data.byteLength, offset + SENTINEL_BYTES))),
	}));
}

/** Complete JSONL lines of `text` and the partial line after them. */
function splitComplete(text: string): { complete: string; pending: string } {
	const at = text.lastIndexOf("\n");
	return at < 0 ? { complete: "", pending: text } : { complete: text.slice(0, at + 1), pending: text.slice(at + 1) };
}

export class AgentTranscriptViewerModel {
	/** Bumped on every change either face shows. */
	readonly rev = signal(0);
	readonly blocks = signal<readonly ViewerBlock[]>([]);
	/** Tools and thinking expanded (Ctrl+O). */
	readonly expanded = signal(false);
	/** Model of the transcript (first assistant reply, else the last model change). */
	model: string | undefined;
	/** Send failure shown above the draft. */
	notice: string | undefined;
	draft: ViewerDraft = { text: "", cursor: 0 };
	/** Terminal body scroll (logical rows) and whether it sticks to the end. */
	scroll = 0;
	followTail = true;
	/** Entry the next terminal paint scrolls to, once. */
	revealEntry: string | undefined;
	/** Body geometry of the last terminal paint. */
	bodyRows = 0;
	bodyHeight = 1;

	remoteError = "";
	remoteUnavailable = false;
	hasRemoteData = false;
	#remoteBytes = 0;
	#remoteInFlight = false;
	#remoteToken = 0;

	#local: LocalState | undefined;
	#localUnavailable = "";
	#loading = false;
	#idlePolls = 0;
	#tools = new Map<string, ToolCall>();
	#saved: readonly ViewerBlock[] = [];
	#live: TranscriptLiveState | undefined;
	#unsubscribe: (() => void) | undefined;
	#segments = new Map<string, Extract<ViewerBlock, { kind: "stream" }>>();
	#liveTools = new Map<string, Extract<ViewerBlock, { kind: "tool" }>>();
	#persisted = new Set<number>();
	#settled = new Set<string>();
	#partials = new WeakMap<ToolCall, string>();
	#tally = new TurnUsageTally();
	#turnStartedAt: number | undefined;
	#poll: NodeJS.Timeout | undefined;
	#disposed = false;
	readonly #keys = new MenuKeyReader();
	editing = false;
	/** The registry entry and progress last shown. */
	#meta: string;

	constructor(readonly deps: AgentTranscriptViewerDeps) {
		this.revealEntry = deps.initialEntryId;
		this.#meta = this.#metaSignature();
		this.#refresh(false);
		this.#unsubscribe = deps.live?.subscribe(state => {
			if (this.#disposed) return;
			this.#live = state;
			this.#publish();
		});
		this.#poll = setInterval(() => this.poll(), deps.pollMs ?? POLL_MS);
		this.#poll.unref?.();
	}

	/** Re-read the transcript, and show registry or progress changes. */
	poll(): void {
		this.#refresh(true);
		const meta = this.#metaSignature();
		if (meta === this.#meta) return;
		this.#meta = meta;
		this.touch();
	}

	#metaSignature(): string {
		const ref = this.ref();
		return JSON.stringify([ref?.status, ref?.kind, ref?.history?.readOnly, ref?.parentId, ref?.sessionFile, this.progress()]);
	}

	touch(): void {
		this.rev.set(untrack(this.rev) + 1);
	}

	ref(): ViewerAgentRef | undefined {
		return this.deps.registry.get(this.deps.agentId);
	}

	/** Host turn commands cannot target an observed remote or read-only transcript. */
	get transcriptActions(): ViewerTranscriptActions | undefined {
		this.rev();
		if (this.#disposed || this.deps.remote || !this.deps.actions) return undefined;
		const ref = this.ref();
		return ref && ref.status !== "aborted" && !isAgentTranscriptReadOnly(ref) ? this.deps.actions : undefined;
	}

	/** Killed agents need explicit revival from the roster, never a message. */
	get sendable(): boolean {
		const ref = this.ref();
		if (this.#disposed || !ref || ref.status === "aborted" || isAgentTranscriptReadOnly(ref)) return false;
		return Boolean(this.deps.remote || this.deps.lifecycle) && (this.deps.monitor?.canChat() ?? true);
	}

	progress(): ViewerProgress | undefined {
		return this.deps.observers?.getSession(this.deps.agentId)?.progress;
	}

	/** What the body says while there are no messages. */
	placeholder(): string {
		if (this.deps.remote) {
			if (this.remoteError) return this.remoteError;
			if (this.remoteUnavailable) return "Transcript lives on the host — not available.";
			return this.hasRemoteData ? "No messages yet." : "Loading transcript from host…";
		}
		return this.ref()?.sessionFile ? "No messages yet." : "No session file available yet.";
	}

	/** The error shown above the draft: a send failure, else a remote read error under shown messages. */
	shownNotice(): string | undefined {
		const ref = this.ref();
		if (ref?.status === "aborted") {
			if (isAgentTranscriptReadOnly(ref)) return t("overlays.agent_hub.read_only_badge_native");
			return ref.sessionFile
				? t("overlays.agent_hub.killed_read_only", { key: actionKey("app.agents.revive") })
				: t("overlays.agent_hub.no_revival");
		}
		return this.notice ?? (this.remoteError && untrack(this.blocks).length > 0 ? this.remoteError : undefined);
	}

	dispose(): void {
		this.#disposed = true;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		for (const block of this.#liveTools.values()) block.call.seal();
		for (const call of this.#tools.values()) call.seal();
		this.#stopPolling();
		this.#remoteToken++;
	}

	#stopPolling(): void {
		clearInterval(this.#poll);
		this.#poll = undefined;
	}

	// ─── Loading ──────────────────────────────────────────────────────────

	#refresh(allowAsync: boolean): void {
		if (this.#disposed) return;
		if (this.deps.remote) {
			this.#fetchRemote();
			return;
		}
		const file = this.ref()?.sessionFile;
		if (this.#local && this.#local.path !== file) this.#clearLocal("replaced");
		if (this.#loading) return;
		if (!file) {
			this.#clearLocal("none");
			return;
		}
		let stat: fs.Stats;
		try {
			stat = this.deps.transcript.fs.statSync(file);
		} catch {
			this.#clearLocal("missing");
			return;
		}
		const state = this.#local;
		if (state && state.path === file && state.dev === stat.dev && state.ino === stat.ino) {
			if (stat.size === state.size && stat.mtimeMs === state.mtimeMs) {
				if (++this.#idlePolls < SENTINEL_CHECK_EVERY) return;
				this.#idlePolls = 0;
				if (!this.#sentinelsHold(file, state)) this.#loadFull(file, stat, allowAsync);
				return;
			}
			if (stat.size > state.size && this.#sentinelsHold(file, state)) {
				this.#appendLocal(file, stat, state, allowAsync);
				return;
			}
		}
		this.#loadFull(file, stat, allowAsync);
	}

	#clearLocal(reason: string): void {
		if (!this.#local && this.#localUnavailable === reason) return;
		this.#local = undefined;
		this.#localUnavailable = reason;
		this.model = undefined;
		this.#rebuild([]);
	}

	#sentinelsHold(file: string, state: LocalState): boolean {
		try {
			return state.sentinels.every(sentinel =>
				readRange(this.deps.transcript.fs, file, sentinel.offset, sentinel.bytes.byteLength).equals(sentinel.bytes),
			);
		} catch {
			return false;
		}
	}

	#loadFull(file: string, stat: fs.Stats, allowAsync: boolean): void {
		const promises = allowAsync ? this.deps.transcript.fs.promises : undefined;
		if (promises) {
			this.#loading = true;
			promises
				.readFile(file)
				.then(data => {
					this.#loading = false;
					if (!this.#disposed && this.ref()?.sessionFile === file) this.#applyFull(file, stat, data);
				})
				.catch((error: unknown) => {
					// The state stays: the next poll retries.
					this.#loading = false;
					logger.debug("transcript viewer: read failed", { error: String(error) });
				});
			return;
		}
		try {
			this.#applyFull(file, stat, this.deps.transcript.fs.readFileSync(file));
		} catch (error) {
			logger.debug("transcript viewer: read failed", { error: String(error) });
		}
	}

	#applyFull(file: string, stat: fs.Stats, data: Buffer): void {
		// Identity and mtime after the read: the file may have grown since the stat.
		let after = stat;
		try {
			after = this.deps.transcript.fs.statSync(file);
		} catch {
			this.#clearLocal("missing");
			return;
		}
		if (after.dev !== stat.dev || after.ino !== stat.ino || after.size < data.byteLength) {
			this.#clearLocal("replaced");
			return;
		}
		const { complete, pending } = splitComplete(data.toString("utf-8"));
		this.#localUnavailable = "";
		this.#local = {
			path: file,
			dev: after.dev,
			ino: after.ino,
			size: data.byteLength,
			mtimeMs: after.mtimeMs,
			pending,
			sentinels: sentinelsOf(data),
		};
		this.model = undefined;
		this.#rebuild(this.#messages(this.deps.transcript.parseEntries(complete)));
	}

	#appendLocal(file: string, stat: fs.Stats, state: LocalState, allowAsync: boolean): void {
		let chunk: string;
		let sentinels: Sentinel[];
		try {
			chunk = readRange(this.deps.transcript.fs, file, state.size, stat.size - state.size).toString("utf-8");
			sentinels = sentinelWindows(stat.size).map(offset => ({
				offset,
				bytes: readRange(this.deps.transcript.fs, file, offset, Math.min(SENTINEL_BYTES, stat.size - offset)),
			}));
		} catch (error) {
			logger.debug("transcript viewer: tail read failed", { error: String(error) });
			this.#loadFull(file, stat, allowAsync);
			return;
		}
		const { complete, pending } = splitComplete(state.pending + chunk);
		this.#local = { ...state, size: stat.size, mtimeMs: stat.mtimeMs, pending, sentinels };
		const previousModel = this.model;
		const parsed = complete ? this.#messages(this.deps.transcript.parseEntries(complete)) : [];
		if (parsed.length > 0) this.#append(parsed);
		else if (this.model !== previousModel) this.touch();
	}

	#fetchRemote(): void {
		const remote = this.deps.remote;
		if (!remote || this.#remoteInFlight) return;
		const from = this.#remoteBytes;
		const token = ++this.#remoteToken;
		this.#remoteInFlight = true;
		remote
			.readTranscript(this.deps.agentId, from)
			.then(result => {
				if (token !== this.#remoteToken || this.#disposed) return;
				this.#remoteInFlight = false;
				if (!result) {
					if (!this.hasRemoteData && !this.remoteUnavailable) {
						this.remoteUnavailable = true;
						this.touch();
					}
					return;
				}
				if (result.error) {
					this.remoteError = result.error;
					this.hasRemoteData = true;
					this.remoteUnavailable = false;
					this.#stopPolling();
					this.touch();
					return;
				}
				if (result.newSize < from) {
					// The host's transcript rotated: start over.
					this.#remoteBytes = 0;
					this.remoteError = "";
					this.hasRemoteData = false;
					this.model = undefined;
					this.#rebuild([]);
					this.#fetchRemote();
					return;
				}
				this.remoteUnavailable = false;
				this.remoteError = "";
				this.hasRemoteData = true;
				const { complete } = splitComplete(result.text);
				this.#remoteBytes = from + Buffer.byteLength(complete, "utf-8");
				const parsed = complete ? this.#messages(this.deps.transcript.parseEntries(complete)) : [];
				if (parsed.length > 0) this.#append(parsed);
				else this.touch();
			})
			.catch((error: unknown) => {
				if (token === this.#remoteToken) this.#remoteInFlight = false;
				logger.warn("transcript viewer: remote fetch failed", { id: this.deps.agentId, error: String(error) });
			});
	}

	/** Message entries, noting the model (the first reply's, a model change's). */
	#messages(entries: readonly AgentTranscriptEntry[]): SessionMessageEntryLike[] {
		const messages: SessionMessageEntryLike[] = [];
		for (const entry of entries) {
			if (entry.type === "message") {
				messages.push(entry);
				if (!this.model && entry.message.role === "assistant") this.model = entry.message.model;
			} else if (entry.type === "model_change") this.model = entry.model;
		}
		return messages;
	}

	#rebuild(entries: readonly SessionMessageEntryLike[]): void {
		for (const call of this.#tools.values()) call.seal();
		this.#persisted.clear();
		this.#settled.clear();
		this.#tools.clear();
		this.#tally.reset();
		this.#turnStartedAt = undefined;
		this.#saved = [];
		this.#append(entries);
	}

	#newTool(id: string, name: string, args: unknown): Extract<ViewerBlock, { kind: "tool" }> {
		const call = new ToolCall({ id, name, args, inspectShell: this.deps.inspectShell });
		call.setExpanded(untrack(this.expanded));
		call.setActivityVisible(this.deps.activityVisible?.() ?? true);
		call.setShowImages(this.deps.showImages?.() ?? true);
		return { kind: "tool", id, call };
	}

	/** Reconcile the owner's uncommitted suffix without replaying the persisted body. */
	#publish(): void {
		const live = this.#live;
		if (!live && !this.#segments.size && !this.#liveTools.size) {
			this.blocks.set(this.#saved);
			this.touch();
			return;
		}
		const tail: ViewerBlock[] = [];
		const tools = new Map<string, Extract<ViewerBlock, { kind: "tool" }>>();
		const segments = new Map<string, Extract<ViewerBlock, { kind: "stream" }>>();
		const segment = (id: string, message: AssistantMessage) => {
			const block = this.#segments.get(id) ?? { kind: "stream" as const, id, message: signal(message, { equals: false }) };
			if (this.#segments.has(id)) block.message.set(message);
			segments.set(id, block);
			tail.push(block);
		};
		const running = (id: string, name: string, args: unknown): ToolCall | undefined => {
			if (this.#settled.has(id)) return undefined;
			const saved = this.#tools.get(id);
			if (saved) return saved;
			const current = tools.get(id);
			if (current) return current.call;
			const prior = this.#liveTools.get(id);
			const block = prior?.call.name === name ? prior : this.#newTool(id, name, args);
			if (block === prior) block.call.updateArgs(args);
			tools.set(id, block);
			tail.push(block);
			return block.call;
		};
		const assistant = live?.assistant;
		if (assistant && !this.#persisted.has(assistant.timestamp)) {
			const timeline = splitAssistantMessageToolTimeline(assistant);
			const prefix = `live:${assistant.timestamp}`;
			segment(prefix, timeline.beforeTools);
			for (const part of assistant.content) {
				if (part.type !== "toolCall" || tools.has(part.id)) continue;
				running(part.id, part.name, part.arguments);
				const after = timeline.afterToolCalls.get(part.id);
				if (after && assistantHasVisibleContent(after)) segment(`${prefix}:${part.id}`, after);
			}
		}
		for (const tool of live?.tools ?? []) {
			const call = running(tool.toolCallId, tool.toolName, tool.args);
			if (!call) continue;
			call.setExecutionStarted();
			if (!tool.partialResult) continue;
			const signature = JSON.stringify(tool.partialResult);
			if (this.#partials.get(call) === signature) continue;
			this.#partials.set(call, signature);
			call.updateResult(tool.partialResult, true);
		}
		for (const [id, block] of this.#liveTools) {
			if (tools.get(id) !== block && this.#tools.get(id) !== block.call) block.call.seal();
		}
		this.#segments = segments;
		this.#liveTools = tools;
		const current = this.blocks.peek();
		if (!tail.length) this.blocks.set(this.#saved);
		else if (current.length !== this.#saved.length + tail.length || current[0] !== (this.#saved[0] ?? tail[0]) ||
			tail.some((block, i) => current[this.#saved.length + i] !== block)) this.blocks.set([...this.#saved, ...tail]);
		this.touch();
	}

	#append(entries: readonly SessionMessageEntryLike[]): void {
		const added: ViewerBlock[] = [];
		for (const entry of entries) {
			const message = entry.message;
			switch (message.role) {
				case "user":
				case "developer": {
					// Only a prompt the user wrote starts the turn's clock: an agent-attributed one
					// (a subagent's assignment, an advisor's redirect) does not.
					if (message.role === "user" && message.attribution !== "agent") {
						this.#turnStartedAt = message.timestamp;
						this.#tally.reset();
					} else if (message.role === "developer" && message.synthetic) {
						// A synthetic developer message starts a fresh run (auto-continue, an approved
						// plan): only one the user set off is that run's prompt.
						this.#tally.reset();
						this.#turnStartedAt = message.userInitiated ? message.timestamp : undefined;
					}
					if (message.role !== "user") break;
					if (message.parentIrc) {
						added.push({
							kind: "parentIrc",
							id: entry.id,
							parentIrc: message.parentIrc,
							timestamp: message.timestamp,
						});
						break;
					}
					const text = textContent(message.content);
					if (!text) break;
					added.push({
						kind: "user",
						id: entry.id,
						text,
						synthetic: message.synthetic ?? false,
						timestamp: message.timestamp,
						liveSteered: message.liveSteered === true,
						images: imageContent(message.content),
					});
					break;
				}
				case "custom":
				case "hookMessage":
					if (message.display) added.push({ kind: "custom", id: entry.id, message });
					break;
				case "bashExecution":
				case "evalExecution":
				case "pythonExecution": {
					const run = new ExecRun({
						kind: message.role === "bashExecution" ? "bash" : "eval",
						source: message.role === "bashExecution" ? message.command : message.code,
						language: message.role === "evalExecution" ? message.language : undefined,
						excluded: message.excludeFromContext,
					});
					run.setExpanded(this.expanded.peek());
					run.setComplete(message.exitCode, message.cancelled ?? false, {
						showImages: this.deps.showImages?.(),
						output: message.output, truncation: message.meta?.truncation, artifactError: message.meta?.artifactError,
						...(message.role === "bashExecution" ? { images: message.images, minimized: message.meta?.minimized } : {}),
					});
					added.push({ kind: "exec", id: entry.id, run });
					break;
				}
				case "assistant": {
					const usage = this.#tally.add(message, this.#turnStartedAt);
					this.#persisted.add(message.timestamp);
					const timeline = splitAssistantMessageToolTimeline(message);
					added.push({ kind: "assistant", id: entry.id, message: timeline.beforeTools, original: message, usage });
					for (const part of message.content) {
						if (part.type !== "toolCall" || this.#tools.has(part.id)) continue;
						const prior = this.#liveTools.get(part.id);
						const block = prior?.call.name === part.name ? prior : this.#newTool(part.id, part.name, part.arguments);
						block.call.updateArgs(part.arguments);
						block.call.setArgsComplete();
						this.#tools.set(part.id, block.call);
						added.push(block);
						const after = timeline.afterToolCalls.get(part.id);
						if (after && assistantHasVisibleContent(after)) {
							added.push({ kind: "assistant", id: `${entry.id}:${part.id}`, message: after, original: message, usage: undefined });
						}
					}
					break;
				}
				case "toolResult": {
					this.#settled.add(message.toolCallId);
					const call = this.#tools.get(message.toolCallId);
					if (!call) break;
					call.updateResult(
						{ content: message.content, details: message.details, isError: message.isError } as ToolCallResult,
						false,
					);
					call.seal();
					break;
				}
				case "compactionSummary":
					added.push({ kind: "compaction", id: entry.id, message });
					break;
				case "branchSummary":
					added.push({ kind: "branch", id: entry.id, summary: message.summary });
					break;
			}
		}
		if (added.length > 0) this.#saved = [...this.#saved, ...added];
		this.#publish();
	}

	// ─── Input ────────────────────────────────────────────────────────────

	toggleExpanded(): void {
		const expanded = !untrack(this.expanded);
		this.expanded.set(expanded);
		for (const call of this.#tools.values()) call.setExpanded(expanded);
		for (const block of this.#liveTools.values()) block.call.setExpanded(expanded);
		for (const block of this.#saved) if (block.kind === "exec") block.run.setExpanded(expanded);
		this.touch();
	}

	/** Leave the message field without losing its draft; a second Escape returns to the hub. */
	escape(): void {
		this.#keys.reset();
		if (this.editing) {
			this.editing = false;
			this.touch();
		} else this.deps.onClose();
	}

	/** A saved visit owns its immutable spans. Only an edit outside a marker can retain its payload. */
	editDraft(event: TextEdit): void {
		if (!this.sendable || event.len !== this.draft.text.length) return;
		const payload = event.paste ? sanitizePaste(event.text) : event.text;
		const collapse = event.paste && collapsesPaste(payload);
		const serial = (this.draft.serial ?? 0) + (collapse ? 1 : 0);
		const text = collapse ? pasteMarker(serial, payload) : payload;
		const next = applyEdit(this.draft, event.paste ? { ...event, text, cursor: event.from + text.length } : event);
		if (!next) return;
		const delta = next.text.length - this.draft.text.length;
		const pastes: DraftPaste[] = [];
		for (const p of this.draft.pastes ?? []) {
			if (p.end <= event.from || (event.from === event.to && !text)) pastes.push(p);
			else if (p.start >= event.to) pastes.push({ ...p, start: p.start + delta, end: p.end + delta });
		}
		if (collapse) {
			pastes.push({ start: event.from, end: next.cursor, payload });
			pastes.sort((a, b) => a.start - b.start);
		}
		this.editing = true;
		this.draft = serial ? { ...next, pastes, serial } : next;
		this.touch();
	}

	submit(): void {
		if (!this.sendable) {
			this.notice = t("overlays.agent_hub.read_only_badge_native");
			this.touch();
			return;
		}
		const owner = this.ref();
		const draft = this.draft;
		const expanded = expandedDraft(draft);
		const text = expanded.trim();
		this.draft = { text: "", cursor: 0 };
		const cleared = this.draft;
		this.touch();
		if (!text) return;
		this.notice = undefined;
		const id = this.deps.agentId;
		void (async () => {
			try {
				if (this.deps.remote) {
					await this.deps.remote.chat(id, text);
					return;
				}
				if (text.startsWith("/") && this.deps.onSlashCommand) {
					await this.deps.onSlashCommand(expanded);
					return;
				}
				const lifecycle = this.deps.lifecycle;
				if (!lifecycle) return;
				// Revives a parked agent; steers a live one mid-turn.
				const session = await lifecycle().ensureLive(id);
				if (this.#disposed) return;
				if (!this.sendable || this.ref() !== owner) {
					if (this.draft === cleared) this.draft = draft;
					this.notice = t("overlays.agent_hub.read_only_badge_native");
					this.touch();
					return;
				}
				await session.prompt(text, { streamingBehavior: "steer" });
			} catch (error) {
				if (this.#disposed) return;
				if (this.draft === cleared) this.draft = draft;
				this.notice = error instanceof Error ? error.message : String(error);
			}
			this.touch();
		})();
	}

	/** Scroll the terminal body by `delta` rows (against the last paint's geometry). */
	scrollBy(delta: number): void {
		const max = Math.max(0, this.bodyRows - this.bodyHeight);
		this.scroll = Math.max(0, Math.min(max, this.scroll + delta));
		this.followTail = this.scroll >= max;
		this.touch();
	}

	scrollToTop(): void {
		this.scrollBy(Number.NEGATIVE_INFINITY);
	}

	scrollToBottom(): void {
		this.scrollBy(Number.POSITIVE_INFINITY);
	}

	key(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const kb = getKeybindings();
		if (this.deps.hubKeys.includes(key.id)) {
			this.deps.onHubClose();
			return true;
		}
		if (this.editing && this.sendable) {
			this.#keys.reset();
			if (kb.matches(key, "tui.select.cancel") || kb.matches(key, "tui.select.nextContext") || kb.matches(key, "tui.select.prevContext")) this.escape();
			else if (kb.matches(key, "tui.input.submit")) this.submit();
			else return false;
			return true;
		}
		if (this.deps.expandKeys.includes(key.id)) {
			this.#keys.reset();
			this.toggleExpanded();
			return true;
		}
		const action = this.#keys.read(key);
		if (!action) return false;
		if (action === "pending") return true;
		switch (action.kind) {
			case "cancel": this.escape(); break;
			case "horizontal": if (action.delta < 0) this.deps.onClose(); break;
			case "context":
				if (this.sendable) { this.editing = true; this.touch(); }
				break;
			case "toggle": this.toggleExpanded(); break;
			case "boundary": this.scrollBy(action.edge === "first" ? -Infinity : Infinity); break;
			case "confirm": case "search": return false;
			default: {
				const page = Math.max(1, this.bodyHeight);
				this.scrollBy(action.delta * (action.kind === "page" ? page : action.kind === "halfPage" ? Math.max(1, Math.floor(page / 2)) : 1));
			}
		}
		return true;
	}
}
