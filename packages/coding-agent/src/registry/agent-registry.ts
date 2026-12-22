/**
 * AgentRegistry - Process-global registry of agents (the main session plus
 * every subagent), keyed by stable id.
 *
 * Tracks each agent's status and (when live) its AgentSession so peers can be
 * addressed by id (`agent://`, `task resume`, `history://`). Sessions are
 * registered explicitly at creation; finished agents stay registered as
 * `idle` (live) or `parked` (session disposed, ref + sessionFile retained for
 * revival) and are only removed on explicit release/teardown.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { MCPToolGrant } from "../mcp/manager";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import type { AiuTotals } from "../session/aiu-billing";
import { type ProjectPathMove, remapMovePath } from "../session/move-control";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { AgentAwaits, type AgentAwaitsApi } from "./agent-awaits";
import { oneLineLabel } from "../task/task-details";
import {
	type AgentMetricsSummary,
	type AgentStatus,
	isAgentTranscriptReadOnly,
	MAIN_AGENT_ID,
} from "./agent-hub-types";
import { noteAgentArrival } from "../ui/tools/agent-identity";
import type { SessionDefinitionsRoot } from "../task/session-definitions";
import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { artifactsDirectoryFor } from "../session/session-paths";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs";
import { readSessionHeaderIdSync } from "../session/session-header-id";
export { MAIN_AGENT_ID };
export type { AgentStatus, AgentMetricsSummary };

/**
 * Root conversation each sub ref was registered under, kept live on the registering thread:
 * the record follows that conversation through moves and relocations and stays with it after
 * the root's `/new`. A ref restored from disk under no live root has none.
 */
const registeredDefinitionsRoots = new WeakMap<AgentRef, () => SessionDefinitionsRoot>();

// Authority belongs to a concrete registration, not an agent id or a path alias.
const registeredOwners = new WeakMap<AgentRef, number>();
const pendingStrandedParents = new WeakMap<AgentRef, WeakRef<AgentRef>>();
const strandedWriters = new WeakMap<
	AgentRef,
	{
		file: string;
		sessionId: string;
		writer: WeakRef<AgentSessionHandle>;
		owner: WeakRef<AgentSessionHandle>;
	}
>();

export function isStrandedWriter(ref: AgentRef, root: AgentRef): boolean {
	const proof = strandedWriters.get(ref);
	return (
		!!proof &&
		!!ref.session &&
		!!root.session &&
		registeredOwners.get(ref) === root.generation &&
		proof.owner.deref() === root.session &&
		proof.writer.deref() === ref.session &&
		proof.file === ref.sessionFile &&
		ref.session.sessionManager.getSessionFile() === proof.file &&
		ref.session.sessionManager.getSessionId() === proof.sessionId
	);
}

/** The originating root conversation retained for `ref` at registration, if any. */
export function registeredSessionDefinitionsRoot(ref: AgentRef): (() => SessionDefinitionsRoot) | undefined {
	return registeredDefinitionsRoots.get(ref);
}

/** Pin the conversation a top-level session tracks now, when it tracks one. */
function pinRootDefinitions(
	session: AgentSessionHandle | null | undefined,
): (() => SessionDefinitionsRoot) | undefined {
	const live = (session as { getSessionDefinitionsRoot?: () => SessionDefinitionsRoot } | null | undefined)
		?.getSessionDefinitionsRoot;
	if (typeof live !== "function") return undefined;
	const record = live.call(session);
	return () => record;
}

/**
 * - `main`/`sub`: the user-facing agent tree (driving agent + task subagents).
 * - `advisor`: a passive review transcript persisted like a subagent for usage
 *   attribution and Agent Hub observability, but never a peer — hidden from
 *   agent-facing rosters (`proc://`, `history://`) and not messageable/revivable.
 * - `mailbox`: a session-less control-socket inbox (`npi ctl`); messageable, not a peer.
 * - `operator`: the human at this process's UI as an IRC participant (issue #31);
 *   session-less, listed as a peer, and messageable like any agent.
 */
export type AgentKind = "main" | "sub" | "advisor" | "mailbox" | "operator";

/**
 * Run lifecycle milestones, stamped as they happen and scoped to the CURRENT
 * run: they are cleared when the ref re-enters `running` for a follow-up or
 * wake turn. Launch is the ref's `createdAt`; these are the post-launch
 * boundaries the parent needs to tell a genuinely working agent from one whose
 * accepted result never terminalized.
 */
export interface AgentRunLifecycle {
	/** When the run produced its final response (an accepted terminal `yield`). */
	responseAt?: number;
	/** When the run's final result was accepted by its driver. */
	acceptedAt?: number;
	/** When the ref last left `running` for a terminal status. */
	terminalAt?: number;
}

/** Historical identity and telemetry that remain available after the live session is disposed. */
export interface AgentHistorySummary {
	agent?: string;
	modelRole?: string;
	resolvedModel?: string;
	/** Whether the last resolved model was selected by retry fallback routing. */
	resolvedModelIsFallback?: boolean;
	metrics?: AgentMetricsSummary;
	/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
	directCost?: number;
	/** Cumulative own-session AI credits (assistant and model_usage calls), excluding nested task results. */
	directAiu?: AiuTotals;
	readOnly?: boolean;
	/** Id of the main session whose subagent tree this agent belongs to, recorded at spawn or restore. */
	rootSessionId?: string;
	/** Durable task output artifact, when the executor wrote one. */
	outputPath?: string;
	/** Captured isolated-worktree patch, when patch capture succeeded. */
	patchPath?: string;
	/** Isolated branch identity, when branch-mode capture succeeded. */
	branchName?: string;
	/** Captured nested-repo patches (`<id>.nested-<n>-<path>.patch`), one per nested repository the agent changed. */
	nestedPatchPaths?: string[];
	/**
	 * The MCP tools the agent's view saw when its session last closed (see `MCPManagerApi.closeToolScope`);
	 * its revive reopens exactly that view. A view with none shares {@link NO_MCP_TOOL_GRANTS}.
	 */
	mcpToolGrants?: readonly MCPToolGrant[];
}

/** The grants of every record whose MCP view had none: one frozen array, not one per record. */
const NO_MCP_TOOL_GRANTS: readonly MCPToolGrant[] = Object.freeze([]);

// Keep backend instances off the wire: thread bridges serialize refs.
const kTranscriptStorage = Symbol("agent-registry.transcript-storage");

export interface AgentRef {
	id: string;
	/** Unique per ref object, minted by the owning registry; `register`/`reopen` mint a new one. */
	readonly generation: number;
	displayName: string;
	kind: AgentKind;
	parentId?: string;
	/** Identity of the live spawner, independent of its registry name. */
	parentSessionKey?: string;
	/** Root conversation at registration, including children without a transcript path. */
	readonly ownerSessionId?: string;
	/** Current root transcript path of the conversation that spawned this agent. */
	ownerSessionFile?: string;
	status: AgentStatus;
	/** Null exactly when parked/aborted. */
	session: AgentSessionHandle | null;
	sessionFile: string | null;
	createdAt: number;
	lastActivity: number;
	/** Short gist of what the agent is currently doing (latest intent or tool), for the work-aware roster. Display-only. */
	activity?: string;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones (launch is {@link createdAt}). */
	lifecycle?: AgentRunLifecycle;
	/**
	 * Driven by an extension that runs it elsewhere (`ctx.startAgent`): it never has a local session, its `status` is
	 * the truth about whether it runs, its transcript is `sessionFile`, and messages reach it through its bus receiver.
	 */
	runsElsewhere?: true;
	[kTranscriptStorage]?: SessionStorage;
}

/**
 * The custom backend owning this ref's transcript, retained after its session detaches. A ref without a
 * transcript file has none: an unsaved session's in-memory store holds nothing another reader could open.
 */
export function agentTranscriptStorage(ref: AgentRef): SessionStorage | undefined {
	return ref.sessionFile ? ref[kTranscriptStorage] : undefined;
}

function localTranscriptStorage(session: AgentSessionHandle | null): SessionStorage | undefined {
	return session && isLocalAgentSession(session) ? session.sessionManager?.getStorage?.() : undefined;
}

function setTranscriptStorage(ref: AgentRef, storage: SessionStorage | undefined): void {
	storage = customSessionStorage(storage);
	if (storage) {
		Object.defineProperty(ref, kTranscriptStorage, { value: storage, configurable: true });
	} else if (ref[kTranscriptStorage]) {
		delete ref[kTranscriptStorage];
	}
}

export interface SubagentTranscriptReservation {
	parentFile: string;
	targetFile?: string;
	release: () => void;
	targetSessionId?: string;
}

/** The executor publishes under its lifecycle run token; rosters only consume. */
export type TranscriptHandoff = { publish: string } | { follow: string };

export interface SubagentTranscriptSelection {
	token: number;
	existed: boolean;
	/** Current location of this exact selection after committed moves. */
	getFile(): string;
	release: () => void;
}

interface TranscriptScope {
	outer?: TranscriptScope;
	held: Set<SubagentTranscriptReservation>;
	borrowed?: readonly string[];
}

const transcriptScope = new AsyncLocalStorage<TranscriptScope>();

/** Give each independently entered operation its own set; nested operations also see their ancestors. */
export function inTranscriptScope<T>(run: () => T): T {
	return transcriptScope.run({ outer: transcriptScope.getStore(), held: new Set() }, run);
}

/** The scope follows callbacks, including deferred cleanup, only until the reservation actually releases. */
export function holdTranscript(stack: DisposableStack, placement: SubagentTranscriptReservation): void {
	const scope = transcriptScope.getStore();
	scope?.held.add(placement);
	stack.defer(() => {
		scope?.held.delete(placement);
		placement.release();
	});
}

/** RPC cannot carry AsyncLocalStorage. Borrow only the waiting paths, never a release capability. */
export function heldTranscriptPaths(): string[] {
	const paths: string[] = [];
	for (let scope = transcriptScope.getStore(); scope; scope = scope.outer) {
		if (scope.borrowed) paths.push(...scope.borrowed);
		for (const { parentFile, targetFile } of scope.held) {
			paths.push(parentFile);
			if (targetFile) paths.push(targetFile);
		}
	}
	return paths;
}

export async function withBorrowedTranscripts<T>(paths: readonly string[], run: () => Promise<T>): Promise<T> {
	const scope: TranscriptScope = { outer: transcriptScope.getStore(), held: new Set(), borrowed: paths };
	try {
		return await transcriptScope.run(scope, run);
	} finally {
		scope.borrowed = undefined;
	}
}

export function assertNotHoldingTranscript(source: string): void {
	if (heldTranscriptPaths().some(file => isInTranscriptTree(source, file))) {
		throw new Error("Cannot move this session from a callback that is still switching a transcript it contains.");
	}
}

/** Facts from the physical move, never inferred from a source path reappearing. */
export interface TranscriptPlacement {
	placed: string[];
	collisions: string[];
	failed: string[];
	refused: string[];
}

export function wasPlaced(placed: ReadonlySet<string>, file: string, root: string): boolean {
	for (let current = file; current !== root; current = path.dirname(current)) {
		if (placed.has(current)) return true;
		if (path.dirname(current) === current) break;
	}
	return false;
}

interface TranscriptMove {
	done: Promise<void>;
	committed?: { destination: string; moved: ReadonlyMap<string, string>; carried: (file: string) => boolean };
}

function movedTranscriptPath(source: string, destination: string, file: string): string | undefined {
	if (file === source) return destination;
	const from = artifactsDirectoryFor(source);
	const to = artifactsDirectoryFor(destination);
	const relative = from && relativePathWithinNormalizedRoot(from, file);
	return relative && to ? path.join(to, relative) : undefined;
}
export function isInTranscriptTree(root: string, file: string): boolean {
	const artifacts = artifactsDirectoryFor(root);
	return file === root || (artifacts !== null && !!relativePathWithinNormalizedRoot(artifacts, file));
}

export type AgentRefExpectation = AgentRef | AgentSessionHandle;

const kMintedRef = Symbol("agent-registry.ref");

/** Whether `value` is a ref object minted by an {@link AgentRegistry} on this thread (thread bridges encode these). */
export function isMintedAgentRef(value: unknown): value is AgentRef {
	return typeof value === "object" && value !== null && Reflect.get(value, kMintedRef) === true;
}

/**
 * Whether an explicit resume can continue `ref`: a live idle agent, or a
 * parked/killed agent with a persisted transcript. Killed agents still reject
 * ordinary messaging until explicitly reopened as a fresh generation.
 */
export function isResumable(ref: AgentRef | undefined): boolean {
	if (!ref || isAgentTranscriptReadOnly(ref)) return false;
	if (ref?.status === "idle") return true;
	return (ref?.status === "parked" || ref?.status === "aborted") && ref.sessionFile !== null;
}

export type RegistryEvent =
	| { type: "registered"; ref: AgentRef }
	| { type: "status_changed"; ref: AgentRef }
	| { type: "metadata_changed"; ref: AgentRef }
	| { type: "removed"; ref: AgentRef };

/** Listener for {@link AgentRegistryApi.onChange}. */
export type RegistryListener = (event: RegistryEvent) => void;

/**
 * Thrown by `createAgentSession` when the requested agent id already names a
 * registered agent the caller does not own (a live session, one still under
 * construction, or a retained terminal ref). The existing ref is left
 * untouched and fully usable; the rejected construction releases everything
 * it acquired before throwing.
 */
export class AgentIdConflictError extends Error {
	readonly agentId: string;

	constructor(agentId: string, message?: string) {
		super(
			message ??
				`Agent id "${agentId}" is already registered by another session. Pass a distinct agentId for each concurrent top-level session.`,
		);
		this.name = "AgentIdConflictError";
		this.agentId = agentId;
	}
}

export interface RegisterInput {
	id: string;
	displayName: string;
	kind: AgentKind;
	parentId?: string;
	/** Live identity of the session that spawned this agent. */
	parentSessionKey?: string;
	session: AgentSessionHandle | null;
	sessionFile?: string | null;
	/** Backend of a restored transcript without an attached session. */
	sessionStorage?: SessionStorage;
	status?: AgentStatus;
	/** Last persisted task summary, when restoring a historical agent. */
	activity?: string;
	/** Original registration timestamp, when known from persisted history. */
	createdAt?: number;
	/** Last transcript activity timestamp, when known from persisted history. */
	lastActivity?: number;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones restored from persisted history, when known. */
	lifecycle?: AgentRunLifecycle;
	sessionDefinitionsRoot?: () => SessionDefinitionsRoot;
	/** See {@link AgentRef.runsElsewhere}. */
	runsElsewhere?: true;
}

/** Public surface of the process-global agent registry, implemented locally on main and by a proxy in workers. */
export interface AgentRegistryApi {
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi;
	/** Register (or replace) the ref for `input.id`; always mints a new generation. */
	register(input: RegisterInput): AgentRef;
	/** Register an absent id, or reuse the exact detached `parked` ref `expected`. */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined;
	/** Start a fresh `parked` generation for the killed ref `expected`. */
	reopen(id: string, expected: AgentRef): AgentRef | undefined;
	/**
	 * Reserve `id` for a fresh launch in one step, or confirm a reservation. Without `token`: when no launch holds a
	 * reservation of `id` and no agent holds it, reserve it and return a new token; a parked agent without a session
	 * lets the reservation through, since only `freeAgentIdForSpawn`, which the launch runs while it holds the
	 * reservation, can tell a dead one it reclaims from one that is revivable (a refusal there releases the
	 * reservation). Else `undefined`. With `token`: `token` when it holds the reservation of `id`, else `undefined`.
	 */
	reserveLaunch(id: string, token?: string): string | undefined;
	/** Release the launch reservation of `id` when `token` holds it. */
	releaseLaunch(id: string, token: string): void;
	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean;
	adoptProjectPaths(token: string, paths: readonly ProjectPathMove[]): void;
	/** Transition `id` to `status` when it still matches `expected`. */
	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean;
	/** Record that the current run handed over its final result. */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean;
	/** Accepted-but-running refs whose run already finished. */
	staleAcceptedRuns(): AgentRef[];
	/** Record a roster heartbeat for `id` when it still matches `expected`. */
	setActivity(id: string, activity: string, expected?: AgentRefExpectation): void;
	/** Attach a live session to `id` when it still matches `expected`. */
	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean;
	/** Detach the live session of `id` when it still matches `expected`. */
	detachSession(id: string, expected?: AgentRefExpectation): boolean;
	/** Pause transcript placement within this tree until the physical move has settled. */
	beginTranscriptMove(source: string): Promise<() => void>;
	/** Keep a spawn or a session transition on one side of an in-flight move. */
	reserveSubagentTranscript(
		parentId: string,
		parentFile: string,
		targetFile?: string,
		targetToken?: number,
	): SubagentTranscriptReservation | Promise<SubagentTranscriptReservation>;
	/** Track a selection without blocking a move. A lifecycle consumer can
	 * capture the current placement of the executor's exact run by token. */
	watchTranscriptTarget(
		file: string,
		verifyIdentity?: boolean,
		handoff?: TranscriptHandoff,
	): SubagentTranscriptSelection;
	/** Follow only a recorded move of this exact path, unless the parent still writes it. */
	resolveSubagentParent(parentId: string, parentFile: string): string;
	/** Whether this root (or, optionally, a tree containing this transcript) is mid-move. */
	isTranscriptMoveActive(source: string, includeAncestors?: boolean): boolean;
	rebaseSessionFiles(
		source: string,
		destination: string,
		transcripts: readonly (readonly [string, string])[],
		artifactsRenamed?: boolean,
		placement?: TranscriptPlacement,
	): void;
	/** Remove `id` when it still matches `expected`. */
	unregister(id: string, expected?: AgentRefExpectation): boolean;
	/** The current ref for `id`. */
	get(id: string): AgentRef | undefined;
	/** Every registered ref, in registration order; a shared snapshot, so never mutate it. */
	list(): readonly AgentRef[];
	/** Every alive non-advisor agent except `id`. */
	listVisibleTo(id: string): AgentRef[];
	/** Resolve the live top-level owner by following registered parent links. */
	rootOf(id: string): AgentRef | undefined;
	/** Find the top-level ref that holds this exact session handle. */
	rootForSession(session: AgentSessionHandle): AgentRef | undefined;
	/** Whether an agent belongs to this root, retaining legacy behavior for unknown roots. */
	isInRootTree(id: string, root: AgentRef | undefined): boolean;
	/** Run epoch for an exact ref, or -1 when it was never registered here. */
	runGeneration(ref: AgentRef): number;
	/** Whether a ref's claimed running state is corroborated by its attached live session's open run. */
	isRunning(ref: AgentRef): boolean;
	/** Mirror a session's run-state notifications into ref `id`; returns the unsubscribe function. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void;
	/** Subscribe to registry events; returns the unsubscribe function. */
	onChange(listener: RegistryListener): () => void;
}

export class AgentRegistry implements AgentRegistryApi {
	static #global: AgentRegistryApi | undefined;
	#lastProjectMove?: string;

	/** The installed registry; lazily a local {@link AgentRegistry} unless a worker installed a proxy. */
	static global(): AgentRegistryApi {
		if (!AgentRegistry.#global) {
			AgentRegistry.#global = new AgentRegistry();
		}
		return AgentRegistry.#global;
	}

	/** Install the process-global registry. Worker bootstrap only. */
	static installGlobal(registry: AgentRegistryApi): void {
		AgentRegistry.#global = registry;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		AgentRegistry.#global = new AgentRegistry();
	}

	readonly #refs = new Map<string, AgentRef>();
	/** {@link list}'s snapshot until a ref is added or removed. */
	#snapshot: readonly AgentRef[] | undefined;
	readonly #listeners = new Set<RegistryListener>();
	readonly #runGenerations = new WeakMap<AgentRef, number>();
	readonly #transcriptMoves = new Map<string, TranscriptMove>();
	readonly #transcriptReservations = new Map<Promise<void>, readonly [file: string, target?: string]>();
	readonly #transcriptSelections = new Map<
		number,
		{ original: string; file: string; verifyIdentity: boolean; sessionId?: string }
	>();
	/** Only running executors publish a placement. No completed-run history. */
	readonly #runTranscripts = new Map<string, { file: string }>();
	#transcriptSelectionToken = 0;
	/** Last generation minted for a ref object of this registry. */
	#generation = 0;
	/** Launch reservations: the token of the launch holding each reserved id. */
	readonly #launches = new Map<string, string>();
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi = new AgentAwaits();

	#matchesExpected(ref: AgentRef, expected?: AgentRefExpectation): boolean {
		return expected === undefined || ref === expected || ref.session === expected;
	}

	#rejectStatusUpdate(id: string, status: AgentStatus, reason: string): false {
		logger.debug("Agent registry status update rejected", { id, status, reason });
		return false;
	}

	register(input: RegisterInput): AgentRef {
		const now = Date.now();
		const parent = input.kind === "sub" && input.parentId ? this.#refs.get(input.parentId) : undefined;
		const manager = parent?.kind === "main" ? parent.session?.sessionManager : undefined;
		const ref: AgentRef = {
			id: input.id,
			generation: ++this.#generation,
			displayName: input.displayName,
			kind: input.kind,
			parentId: input.parentId,
			parentSessionKey: input.parentSessionKey,
			// Nested spawns inherit the root conversation, not their parent's transcript identity.
			ownerSessionId: parent?.kind === "sub" ? parent.ownerSessionId : manager?.getSessionId(),
			ownerSessionFile: parent?.kind === "sub" ? parent.ownerSessionFile : manager?.getSessionFile?.(),
			status: input.status ?? "running",
			session: input.session,
			sessionFile: input.sessionFile ?? null,
			createdAt: input.createdAt ?? now,
			lastActivity: input.lastActivity ?? now,
			activity: input.activity,
			history: input.history,
			lifecycle: input.lifecycle,
			...(input.runsElsewhere ? { runsElsewhere: true as const } : {}),
		};
		setTranscriptStorage(ref, input.sessionStorage ?? localTranscriptStorage(input.session));
		Object.defineProperty(ref, kMintedRef, { value: true });
		const owner = parent?.kind === "main" ? parent.generation : parent && registeredOwners.get(parent);
		if (owner !== undefined) registeredOwners.set(ref, owner);
		if (parent && strandedWriters.has(parent)) {
			if (ref.session) this.#inheritStrandedWriter(ref, parent);
			else pendingStrandedParents.set(ref, new WeakRef(parent));
		}
		const root =
			input.sessionDefinitionsRoot ??
			(parent?.kind === "sub"
				? registeredDefinitionsRoots.get(parent)
				: parent?.kind === "main"
					? pinRootDefinitions(parent.session)
					: undefined);
		if (root) registeredDefinitionsRoots.set(ref, root);
		this.#refs.set(ref.id, ref);
		this.#runGenerations.set(ref, 0);
		this.#snapshot = undefined;
		// Name colours follow arrival order; a re-registered or restored ref keeps its original `createdAt`.
		if (ref.kind === "sub") noteAgentArrival(this);
		this.#emit({ type: "registered", ref });
		return ref;
	}

	/**
	 * Register a new id only when it is absent, or reuse the exact detached
	 * `parked` ref a revival was authorized to revive. A missing, replaced, or
	 * terminal expected ref is a failed CAS: delayed revivers must never claim an
	 * id after its prior generation disappeared or was hard-killed.
	 */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined {
		const current = this.#refs.get(input.id);
		if (expected === null) return current ? undefined : this.register(input);
		return current === expected && current.status === "parked" && !current.session ? current : undefined;
	}

	reserveLaunch(id: string, token?: string): string | undefined {
		const held = this.#launches.get(id);
		if (token !== undefined) return held === token ? token : undefined;
		if (held !== undefined) return undefined;
		const current = this.#refs.get(id);
		if (current && (current.status !== "parked" || current.session)) return undefined;
		const reserved = crypto.randomUUID();
		this.#launches.set(id, reserved);
		return reserved;
	}

	releaseLaunch(id: string, token: string): void {
		if (this.#launches.get(id) === token) this.#launches.delete(id);
	}

	/**
	 * Start a fresh `parked` generation for a killed (`aborted`, detached) ref so
	 * {@link AgentLifecycleManager.ensureLive} can rebuild it from its transcript.
	 * The killed ref object is retired, not mutated, so delayed work bound to it
	 * still fails every expected-ref check. Returns undefined when `expected` is
	 * no longer this id's detached tombstone.
	 */
	reopen(id: string, expected: AgentRef): AgentRef | undefined {
		const current = this.#refs.get(id);
		if (current !== expected || current.status !== "aborted" || current.session || isAgentTranscriptReadOnly(current))
			return undefined;
		return this.register({
			id,
			displayName: current.displayName,
			kind: current.kind,
			parentId: current.parentId,
			parentSessionKey: current.parentSessionKey,
			session: null,
			sessionFile: current.sessionFile,
			sessionStorage: agentTranscriptStorage(current),
			status: "parked",
			createdAt: current.createdAt,
			history: current.history,
			// The fresh generation revives into the conversation the killed one belonged to.
			sessionDefinitionsRoot: registeredDefinitionsRoots.get(current),
		});
	}

	/** File identity and history survive relocation; don't detach/re-register the agent or reset its spend. */
	adoptProjectPaths(token: string, paths: readonly ProjectPathMove[]): void {
		if (token === this.#lastProjectMove) return;
		const map = (value: string): string => remapMovePath(value, paths);
		for (const ref of this.#refs.values()) {
			const file = ref.sessionFile && map(ref.sessionFile);
			const history = ref.history;
			const output = history?.outputPath && map(history.outputPath);
			const patch = history?.patchPath && map(history.patchPath);
			const nested = history?.nestedPatchPaths;
			if (
				file === ref.sessionFile &&
				output === history?.outputPath &&
				patch === history?.patchPath &&
				!nested?.some(p => map(p) !== p)
			)
				continue;
			ref.sessionFile = file;
			if (history)
				ref.history = { ...history, outputPath: output, patchPath: patch, nestedPatchPaths: nested?.map(map) };
			this.#emit({ type: "metadata_changed", ref });
		}
		this.#lastProjectMove = token;
	}

	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean {
		const ref = this.#refs.get(id);
		if (!ref || (expectedSessionFile !== undefined && ref.sessionFile !== expectedSessionFile)) return false;
		const definedHistory = Object.fromEntries(
			Object.entries(history).filter(([, value]) => value !== undefined),
		) as AgentHistorySummary;
		const previousDirectCost = ref.history?.directCost;
		const incomingDirectCost = definedHistory.directCost;
		// Both writes are cumulative snapshots of this exact transcript. A delayed
		// scan must not replace a newer park-time snapshot; unscoped updates retain
		// their normal last-write semantics.
		if (
			expectedSessionFile !== undefined &&
			typeof previousDirectCost === "number" &&
			Number.isFinite(previousDirectCost) &&
			previousDirectCost >= 0 &&
			typeof incomingDirectCost === "number" &&
			Number.isFinite(incomingDirectCost) &&
			incomingDirectCost >= 0
		) {
			definedHistory.directCost = Math.max(previousDirectCost, incomingDirectCost);
		}
		const previousAiu = ref.history?.directAiu;
		const incomingAiu = definedHistory.directAiu;
		if (expectedSessionFile !== undefined && previousAiu && incomingAiu) {
			definedHistory.directAiu = {
				nano: Math.max(previousAiu.nano, incomingAiu.nano),
				unknownCalls: Math.max(previousAiu.unknownCalls, incomingAiu.unknownCalls),
			};
		}
		// Every empty grant list, a worker's copy included, becomes the one shared array.
		if (definedHistory.mcpToolGrants?.length === 0) definedHistory.mcpToolGrants = NO_MCP_TOOL_GRANTS;
		ref.history = { ...ref.history, ...definedHistory };
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	/** Current run epoch for an exact ref, or -1 when the ref was never registered here. */
	runGeneration(ref: AgentRef): number {
		return this.#runGenerations.get(ref) ?? -1;
	}

	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref) return this.#rejectStatusUpdate(id, status, "missing-ref");
		if (!this.#matchesExpected(ref, expected)) {
			return this.#rejectStatusUpdate(id, status, "session-ownership-changed");
		}
		// `aborted` is terminal for its generation: delayed progress/revival work
		// from the killed ref must never transition it back to a live status. A
		// deliberate revival goes through `reopen`, which mints a new ref.
		if (ref.status === "aborted") {
			return status === "aborted" || this.#rejectStatusUpdate(id, status, "aborted-is-terminal");
		}
		if (ref.status === status) return true;
		const leftRunning = ref.status === "running";
		ref.status = status;
		// Activity describes current work; it is meaningless once the agent
		// leaves `running`, so drop it to avoid showing stale work in rosters.
		if (status !== "running") ref.activity = undefined;
		ref.lastActivity = Date.now();
		if (status === "running") {
			this.#runGenerations.set(ref, this.runGeneration(ref) + 1);
		}
		if (status === "running") {
			// Milestones are run-scoped. A ref reused by a follow-up or wake
			// turn must not carry the previous run's response/acceptance into
			// the new run, or a later yield-less turn would look accepted.
			ref.lifecycle = undefined;
		} else if (leftRunning) {
			ref.lifecycle = { ...ref.lifecycle, terminalAt: ref.lastActivity };
		}
		this.#emit({ type: "status_changed", ref });
		return true;
	}

	/**
	 * Record that this agent's run produced and handed over its final result,
	 * and terminalize the ref when its session's run is closed. Acceptance is
	 * the executor's run boundary: the result is settled, so a ref still
	 * `running` with no open run is a missed terminal transition the parent's
	 * `wait` would otherwise keep blocking on. A ref whose session still has a
	 * run open (a wake turn started at the boundary, or the run is paused on
	 * background work) stays `running`; the run's own end reports `idle`, and
	 * {@link staleAcceptedRuns} surfaces it if that never comes.
	 *
	 * Milestones are run-scoped: `responseAt` is the CURRENT call's response
	 * time (never a previous run's, which {@link setStatus} cleared when the
	 * ref re-entered `running`).
	 *
	 * Returns false when the id is gone, aborted, or no longer owned by
	 * `expected`; those cases must not stamp a newer generation.
	 */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean {
		const ref = this.#refs.get(id);
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		const now = Date.now();
		ref.lifecycle = {
			...ref.lifecycle,
			responseAt: responseAt ?? now,
			acceptedAt: now,
		};
		if (ref.status === "running" && !this.isRunning(ref)) {
			this.setStatus(id, "idle", ref);
		} else {
			this.#emit({ type: "metadata_changed", ref });
		}
		return true;
	}

	/**
	 * Accepted-but-running refs: the run's final result was handed over but the
	 * ref never left `running`, and its session has no run open. This is the lifecycle
	 * leak the `proc://` running-agents roster reports so the parent can cancel it
	 * instead of waiting on a run that already finished.
	 */
	staleAcceptedRuns(): AgentRef[] {
		return this.list().filter(
			ref => ref.status === "running" && ref.lifecycle?.acceptedAt !== undefined && !this.isRunning(ref),
		);
	}

	/**
	 * Record a short activity gist for the work-aware roster. Display-only and
	 * read on demand (`irc list`, peer roster), so it emits no event — keeping
	 * the per-tool-call update rate off the registry listener path (same as
	 * `attachSession`, which also bumps `lastActivity` without emitting). Only a
	 * `running` agent has current work: a heartbeat for any other status is
	 * dropped, so a late progress flush can't resurrect activity on a ref that
	 * `setStatus` just cleared. Every running heartbeat refreshes `lastActivity`
	 * — even when the gist text is unchanged — so the roster's "active … ago" and
	 * recency sort track real work, not just the last status change.
	 * The gist is normalized to one bounded line (`oneLineLabel`) so model-derived
	 * intent text can neither break the roster nor smuggle terminal escapes —
	 * every caller is safe without sanitizing at its own call site.
	 */
	setActivity(id: string, activity: string, expected?: AgentRefExpectation): void {
		const ref = this.#refs.get(id);
		if (!ref || ref.status !== "running" || !this.#matchesExpected(ref, expected)) return;
		const gist = oneLineLabel(activity);
		ref.lastActivity = Date.now();
		if (ref.activity === gist) return;
		ref.activity = gist;
	}

	#inheritStrandedWriter(ref: AgentRef, parent: AgentRef): void {
		const root = this.rootOf(parent.id);
		const file = ref.sessionFile;
		if (
			!root ||
			this.#refs.get(parent.id) !== parent ||
			!isStrandedWriter(parent, root) ||
			!ref.session ||
			!file ||
			ref.session.sessionManager.getSessionFile() !== file ||
			!parent.sessionFile ||
			parent.sessionFile === file ||
			!isInTranscriptTree(parent.sessionFile, file)
		)
			return;
		strandedWriters.set(ref, {
			owner: strandedWriters.get(parent)!.owner,
			writer: new WeakRef(ref.session),
			file,
			sessionId: ref.session.sessionManager.getSessionId(),
		});
	}

	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean {
		const ref = this.#refs.get(id);
		// Never attach a late-created session to a hard-killed tombstone. This
		// closes the race between a parked reviver claiming the ref and finishing
		// createAgentSession after an explicit kill.
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		ref.session = session;
		if (isLocalAgentSession(session)) setTranscriptStorage(ref, localTranscriptStorage(session));
		if (sessionFile !== undefined) {
			// A replacement transcript starts a new cumulative-cost identity.
			if (
				ref.sessionFile !== sessionFile &&
				(ref.history?.directCost !== undefined || ref.history?.directAiu !== undefined)
			) {
				ref.history = { ...ref.history, directCost: undefined, directAiu: undefined };
			}
			ref.sessionFile = sessionFile;
		}
		// SDK creation registers a null session first. Only that registration's
		// original parent may confer its proof, and only on the first attachment.
		const parent = pendingStrandedParents.get(ref)?.deref();
		pendingStrandedParents.delete(ref);
		if (parent) this.#inheritStrandedWriter(ref, parent);
		ref.lastActivity = Date.now();
		return true;
	}

	detachSession(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		ref.session = null;
		return true;
	}

	async beginTranscriptMove(source: string): Promise<() => void> {
		assertNotHoldingTranscript(source);
		for (;;) {
			const overlapping = [...this.#transcriptMoves].find(
				([root]) => isInTranscriptTree(root, source) || isInTranscriptTree(source, root),
			);
			if (overlapping) {
				await overlapping[1].done;
				continue;
			}
			const reservations = [...this.#transcriptReservations].flatMap(([done, [file, target]]) =>
				isInTranscriptTree(source, file) || (target && isInTranscriptTree(source, target)) ? [done] : [],
			);
			if (reservations.length) {
				// An active transition may need another reservation in a nested callback.
				// Keep admission open to avoid self-deadlock. A continuous stream can
				// postpone a move indefinitely; this deliberately has no fairness guarantee.
				await Promise.all(reservations);
				continue;
			}
			// Publish without yielding after seeing no overlapping moves or reservations.
			const move = Promise.withResolvers<void>();
			this.#transcriptMoves.set(source, { done: move.promise });
			return () => {
				this.#transcriptMoves.delete(source);
				move.resolve();
			};
		}
	}

	reserveSubagentTranscript(
		parentId: string,
		parentFile: string,
		targetFile?: string,
		targetToken?: number,
	): SubagentTranscriptReservation | Promise<SubagentTranscriptReservation> {
		const selection = targetToken === undefined ? undefined : this.#transcriptSelections.get(targetToken);
		if (selection) targetFile = selection.file;
		const file =
			selection?.original === parentFile ? selection.file : this.resolveSubagentParent(parentId, parentFile);
		for (const [root, move] of this.#transcriptMoves) {
			const movingTarget = targetFile && isInTranscriptTree(root, targetFile) ? targetFile : undefined;
			if (!movingTarget && !isInTranscriptTree(root, file) && !isInTranscriptTree(root, parentFile)) continue;
			return move.done.then(() => {
				let target = selection?.file ?? targetFile;
				const committed = move.committed;
				if (movingTarget && target === movingTarget && committed && !fs.existsSync(movingTarget)) {
					const moved =
						committed.carried(movingTarget) && movedTranscriptPath(root, committed.destination, movingTarget);
					if (!moved || !fs.existsSync(moved)) {
						throw new Error(`Could not locate the selected session after its move: ${movingTarget}`);
					}
					target = moved;
					if (selection) selection.file = moved;
				}
				return this.reserveSubagentTranscript(parentId, committed?.moved.get(file) ?? file, target, targetToken);
			});
		}
		const reservation = Promise.withResolvers<void>();
		this.#transcriptReservations.set(reservation.promise, [file, targetFile]);
		return {
			parentFile: file,
			targetFile,
			targetSessionId: selection?.sessionId,
			release: () => {
				this.#transcriptReservations.delete(reservation.promise);
				reservation.resolve();
			},
		};
	}

	watchTranscriptTarget(
		file: string,
		verifyIdentity = false,
		handoff?: TranscriptHandoff,
	): SubagentTranscriptSelection {
		// Worker notifications may reach main after one or more moves. Fork
		// an independent watch here, in the same turn that reads the live one.
		if (handoff && "follow" in handoff) file = this.#runTranscripts.get(handoff.follow)?.file ?? file;
		const runToken = handoff && "publish" in handoff ? handoff.publish : undefined;
		const token = ++this.#transcriptSelectionToken;
		const selected = {
			original: file,
			file,
			verifyIdentity,
			sessionId: verifyIdentity ? readSessionHeaderIdSync(file, "regular") : undefined,
		};
		this.#transcriptSelections.set(token, selected);
		if (runToken) this.#runTranscripts.set(runToken, selected);
		return {
			token,
			existed: selected.sessionId !== undefined || fs.existsSync(file),
			getFile: () => selected.file,
			release: () => {
				this.#transcriptSelections.delete(token);
				if (runToken && this.#runTranscripts.get(runToken) === selected) this.#runTranscripts.delete(runToken);
			},
		};
	}

	resolveSubagentParent(parentId: string, parentFile: string): string {
		const parent = this.#refs.get(parentId);
		const current = parent?.session ? parent.session.sessionManager?.getSessionFile?.() : parent?.sessionFile;
		if (current === parentFile) return parentFile;
		for (const selected of this.#transcriptSelections.values()) {
			if (selected.original === parentFile && selected.file !== parentFile && !fs.existsSync(parentFile))
				return selected.file;
		}
		return parentFile;
	}

	isTranscriptMoveActive(source: string, includeAncestors = false): boolean {
		if (this.#transcriptMoves.has(source)) return true;
		if (includeAncestors) {
			for (const root of this.#transcriptMoves.keys()) if (isInTranscriptTree(root, source)) return true;
		}
		return false;
	}

	rebaseSessionFiles(
		source: string,
		destination: string,
		transcripts: readonly (readonly [string, string])[],
		artifactsRenamed = false,
		placement?: TranscriptPlacement,
	): void {
		const moving = this.#transcriptMoves.get(source);
		const moved = new Map<string, string>(transcripts);
		moved.set(source, destination);
		const placed = new Set(placement?.placed);
		const refused = new Set(placement?.refused);
		const collisions = new Set(placement?.collisions);
		const artifacts = artifactsDirectoryFor(source);
		const carried = (file: string) =>
			!refused.has(file) &&
			(moved.has(file) ||
				(!!artifacts &&
					!!relativePathWithinNormalizedRoot(artifacts, file) &&
					(artifactsRenamed || wasPlaced(placed, file, artifacts))));
		if (moving) moving.committed = { destination, moved, carried };
		for (const selected of this.#transcriptSelections.values()) {
			if (!carried(selected.file)) continue;
			const next = moved.get(selected.file) ?? movedTranscriptPath(source, destination, selected.file);
			if (!next) continue;
			selected.file = next;
			if (selected.verifyIdentity) selected.sessionId ??= readSessionHeaderIdSync(next, "regular");
		}
		const destinations = new Set(moved.values());

		const changed: AgentRef[] = [];
		for (const ref of this.#refs.values()) {
			const { sessionFile, ownerSessionFile } = ref;
			const live = ref.session?.sessionManager?.getSessionFile?.();
			if (live && live === sessionFile && collisions.has(live) && ownerSessionFile === source && ref.session) {
				const root = this.rootOf(ref.id);
				const id = readSessionHeaderIdSync(live, "regular-no-follow");
				if (
					id &&
					root?.session &&
					registeredOwners.get(ref) === root.generation &&
					root.session.sessionManager.getSessionFile() === destination &&
					root.session.sessionManager.getSessionId() === ref.ownerSessionId &&
					id === ref.session.sessionManager.getSessionId?.()
				) {
					strandedWriters.set(ref, {
						file: live,
						sessionId: id,
						writer: new WeakRef(ref.session),
						owner: new WeakRef(root.session),
					});
				}
			}
			if (live && (destinations.has(live) || refused.has(live))) ref.sessionFile = live;
			else if (sessionFile) ref.sessionFile = moved.get(sessionFile) ?? sessionFile;
			if (ownerSessionFile) ref.ownerSessionFile = moved.get(ownerSessionFile) ?? ownerSessionFile;
			if (sessionFile !== ref.sessionFile || ownerSessionFile !== ref.ownerSessionFile) changed.push(ref);
		}
		for (const ref of changed) this.#emit({ type: "metadata_changed", ref });
	}

	unregister(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		this.#refs.delete(id);
		this.#snapshot = undefined;
		this.#emit({ type: "removed", ref });
		return true;
	}

	get(id: string): AgentRef | undefined {
		return this.#refs.get(id);
	}

	list(): readonly AgentRef[] {
		this.#snapshot ??= Object.freeze([...this.#refs.values()]);
		return this.#snapshot;
	}

	/**
	 * Returns every alive agent (running | idle) except the caller. Advisor refs
	 * are observability-only transcripts, never peers, so they are excluded, as
	 * are control mailboxes. The operator is a peer like any agent.
	 * Flat namespace: every other agent is visible.
	 */
	listVisibleTo(id: string): AgentRef[] {
		return this.list().filter(
			ref =>
				ref.id !== id &&
				ref.kind !== "advisor" &&
				ref.kind !== "mailbox" &&
				(ref.status === "running" || ref.status === "idle"),
		);
	}

	/**
	 * Resolve the top-level (`kind: "main"`) ref whose spawn tree contains `id`,
	 * following registered parent links. A root resolves to itself. Returns
	 * undefined when the chain breaks (an ancestor was already unregistered) or
	 * ends at a non-root ref, so callers can fall back to legacy flat behavior.
	 */
	rootOf(id: string): AgentRef | undefined {
		const seen = new Set<string>();
		let ref = this.#refs.get(id);
		while (ref && !seen.has(ref.id)) {
			if (ref.kind === "main") return ref;
			if (!ref.parentId) return undefined;
			seen.add(ref.id);
			ref = this.#refs.get(ref.parentId);
		}
		return undefined;
	}

	/** The top-level ref that currently holds `session`, i.e. the root a UI bound to that session belongs to. */
	rootForSession(session: AgentSessionHandle): AgentRef | undefined {
		for (const ref of this.#refs.values()) {
			if (ref.kind === "main" && ref.session === session) return ref;
		}
		return undefined;
	}

	/**
	 * Whether a surface owned by `root` may display or drive agent `id`: true
	 * unless `id` resolves to a different root. With no known owning root, or an
	 * unresolvable parent chain, the agent stays reachable, so a single-root
	 * process behaves exactly as before.
	 */
	isInRootTree(id: string, root: AgentRef | undefined): boolean {
		if (!root) return true;
		const owner = this.rootOf(id);
		return !owner || owner === root;
	}

	/**
	 * Whether a ref's claimed running state is corroborated by its attached live session:
	 * its run is open, streaming or paused until a job, child or peer message resumes it.
	 */
	isRunning(ref: AgentRef): boolean {
		if (ref.status !== "running") return false;
		// An agent run elsewhere has no local session to corroborate; its extension keeps `status` true.
		return ref.runsElsewhere === true || ref.session?.runStartedAt !== undefined;
	}

	/** Mirror a session's authoritative run-state notifications into its owned registry ref. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void {
		const unsubscribe = session.subscribeRunState(status => {
			this.setStatus(id, status, session);
		});
		return unsubscribe;
	}

	onChange(listener: RegistryListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(event: RegistryEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				// listeners must not break the dispatch loop
			}
		}
	}
}
