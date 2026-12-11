import { readFileSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message, UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { visitEntriesFromFileStream } from "../session/session-loader";
import { SessionManager } from "../session/session-manager";
import { artifactsDirectoryFor, strandedTranscriptRoutePath } from "../session/session-paths";
import { fingerprintMessage } from "./message-fingerprint";

/**
 * Reserved transcript stem for advisor session files. Chosen so it cannot
 * collide with a task subagent's `<id>.jsonl` (task ids are reserved against
 * this exact stem in {@link AgentOutputManager}).
 */
export const ADVISOR_TRANSCRIPT_STEM = "__advisor";
export const ADVISOR_TRANSCRIPT_FILENAME = `${ADVISOR_TRANSCRIPT_STEM}.jsonl`;

const JSONL_SUFFIX = ".jsonl";

/**
 * Transcript filename for an advisor: `__advisor.jsonl` for the legacy/default
 * advisor (empty slug), `__advisor.<slug>.jsonl` for a named advisor. The `.`
 * separator keeps named files out of the output manager's `-<n>` bump namespace.
 */
export function advisorTranscriptFilename(slug: string): string {
	return slug ? `${ADVISOR_TRANSCRIPT_STEM}.${slug}${JSONL_SUFFIX}` : ADVISOR_TRANSCRIPT_FILENAME;
}

/** Whether a filename is any advisor transcript (`__advisor.jsonl` or `__advisor.<slug>.jsonl`). */
export function isAdvisorTranscriptName(name: string): boolean {
	return (
		name === ADVISOR_TRANSCRIPT_FILENAME ||
		(name.startsWith(`${ADVISOR_TRANSCRIPT_STEM}.`) && name.endsWith(JSONL_SUFFIX))
	);
}

/** Controls resume-time advisor transcript cost restoration. */
export interface LoadAdvisorTranscriptCostsOptions {
	/** Resolves once active recorder writes are paused at the snapshot boundary. */
	beforeSnapshot?: Promise<unknown>;
	/**
	 * Runs synchronously after every transcript's byte length has been captured
	 * and before parsing begins. Callers release recorder write barriers at this
	 * boundary; later appends remain excluded from the captured disk totals.
	 */
	onSnapshot?: () => void;
	/** Stop metadata discovery and transcript parsing when the owning session is gone. */
	shouldContinue?: () => boolean;
	/**
	 * When provided, receives the distinct providers that billed each advisor
	 * slug (populated only for slugs with nonzero cost), so callers can
	 * re-derive subscription attribution from persisted spend without a second
	 * scan (#10129).
	 */
	providersBySlug?: Map<string, Set<string>>;
}

/** On a partial rollback, the old paths of journals that stayed at the destination. */
export type FinishAdvisorTranscriptRelocation = (ownerMoved: boolean, stranded?: readonly string[]) => void;

/** Owner transcript move in flight: session dirs (owner path minus `.jsonl`) and its outcome. */
interface TranscriptRelocation {
	from: string | undefined;
	to: string | undefined;
	moved: boolean;
	pinnedFile?: string;
}

/** Rebase `file` from directory `from` onto `to`; unrelated paths are returned unchanged. */
function rebasePath(file: string, from: string | undefined, to: string | undefined): string {
	if (!from || !to) return file;
	if (file === from) return to;
	return file.startsWith(from + path.sep) ? to + file.slice(from.length) : file;
}

/** Update retained journal routes even when no recorder for that advisor is currently enabled. */
export function relocatePinnedAdvisorJournals(
	journals: Map<string, string>,
	source: string,
	destination: string,
	ownerMoved: boolean,
	stranded?: readonly string[],
): void {
	if (!journals.size) return;
	const from = artifactsDirectoryFor(source);
	const to = artifactsDirectoryFor(destination);
	if (!from || !to) return;
	for (const [logical, actual] of [...journals]) {
		if (path.dirname(logical) !== from) continue;
		const nextLogical = ownerMoved ? rebasePath(logical, from, to) : logical;
		const journalMoved = stranded === undefined ? ownerMoved : stranded.includes(actual);
		const nextActual = journalMoved ? rebasePath(actual, from, to) : actual;
		journals.delete(logical);
		if (nextLogical !== nextActual) journals.set(nextLogical, nextActual);
	}
}

interface AdvisorTranscriptCostFileSnapshot {
	file: string;
	slug: string;
	maxBytes: number;
}

/**
 * Sum advisor spend already persisted next to a primary session transcript,
 * keyed by advisor slug.
 *
 * Each transcript is read only through the byte length captured before
 * `onSnapshot` runs. This fixed prefix lets resume reconcile the persisted
 * total with advisor turns billed while the asynchronous scan is running,
 * without either dropping or double-counting those concurrent turns.
 *
 * Only the session's own advisors count: subagent advisors write to
 * `<session>/<SubId>/__advisor.jsonl`, and their spend belongs to the subagent,
 * not to this roster. Hence the scan stays at the top level of the directory.
 */
export async function loadAdvisorTranscriptCosts(
	sessionFile: string | undefined,
	options: LoadAdvisorTranscriptCostsOptions = {},
): Promise<Map<string, number>> {
	await options.beforeSnapshot;
	const snapshots: AdvisorTranscriptCostFileSnapshot[] = [];
	if (sessionFile?.endsWith(JSONL_SUFFIX)) {
		const directory = sessionFile.slice(0, -JSONL_SUFFIX.length);
		const dirents = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
		for (const dirent of dirents) {
			if (options.shouldContinue?.() === false) break;
			if (!dirent.isFile() || !isAdvisorTranscriptName(dirent.name)) continue;
			const file = path.join(directory, dirent.name);
			try {
				snapshots.push({
					file,
					slug:
						dirent.name === ADVISOR_TRANSCRIPT_FILENAME
							? ""
							: dirent.name.slice(`${ADVISOR_TRANSCRIPT_STEM}.`.length, -JSONL_SUFFIX.length),
					maxBytes: (await fs.stat(file)).size,
				});
			} catch {}
		}
	}
	options.onSnapshot?.();

	const costs = new Map<string, number>();
	for (const snapshot of snapshots) {
		let total = 0;
		const providers = new Set<string>();
		let validHeader: boolean | undefined;
		try {
			await visitEntriesFromFileStream(
				snapshot.file,
				entry => {
					const isObject = typeof entry === "object" && entry !== null;
					if (validHeader === undefined) {
						validHeader = isObject && entry.type === "session" && typeof entry.id === "string";
						return;
					}
					// A syntactically valid but non-object entry (e.g. a bare
					// `null` line) must cost only itself, not crash entry.type
					// access and discard everything accumulated for this transcript.
					if (!validHeader || !isObject || entry.type !== "message") return;
					const message = entry.message;
					if (!message || typeof message !== "object" || message.role !== "assistant") return;
					// One malformed usage block must cost that entry only, not the
					// whole transcript's total.
					const total_ = message.usage?.cost?.total;
					if (typeof total_ === "number" && Number.isFinite(total_)) {
						total += total_;
						if (total_ > 0 && typeof message.provider === "string" && message.provider) {
							providers.add(message.provider);
						}
					}
				},
				{ maxBytes: snapshot.maxBytes, shouldContinue: options.shouldContinue },
			);
		} catch (err) {
			logger.debug("advisor transcript cost read failed", { file: path.basename(snapshot.file), err: String(err) });
			continue;
		}
		if (total > 0) {
			costs.set(snapshot.slug, total);
			if (options.providersBySlug && providers.size > 0) options.providersBySlug.set(snapshot.slug, providers);
		}
	}
	return costs;
}

/**
 * Append-only persister for an advisor agent's transcript.
 *
 * The advisor is a passive reviewer with its own model usage, so — like a task
 * subagent — its turns are written to a JSONL inside the owning session's
 * artifacts dir (`<session>/__advisor.jsonl`, `<session>/<SubId>/__advisor.jsonl`
 * for subagent advisors). That single file gives the advisor model proper usage
 * attribution in `npi stats` (the stats parser scans the session dir
 * recursively) and a read-only transcript in the Agent Hub, without making the
 * advisor a registered, messageable peer.
 *
 * The target is derived from the *session file* (`getSessionFile()`), never
 * `getArtifactsDir()` — subagents adopt the parent's artifact manager, so the
 * artifacts dir points at the parent root and every subagent advisor would
 * collide. The file path is resolved synchronously when a message finalizes and
 * captured for the queued write, so a `/new`, resume, or session switch in
 * flight can never misattribute an old advisor turn into the new session's file.
 * On such a switch the previous writer is closed and the new file opened on the
 * next recorded turn. The recorder never truncates: the advisor's in-memory
 * context resets/compacts independently, but every billed turn is appended here.
 */
export class AdvisorTranscriptRecorder {
	#manager: SessionManager | undefined;
	#file: string | undefined;
	#filename: string;
	/** Serializes the async open/close against synchronous appends so records land in order. */
	#queue: Promise<void>;
	/**
	 * Ordered fingerprints of user "session update" deltas persisted since the
	 * last committed advisor turn. The advisor re-delivers the identical batch on
	 * every retry/overflow/refusal loop (issue #9553), and {@link #rollbackFailedTurn}
	 * only cleans the agent's in-memory state — the recorder already wrote the
	 * attempt. Matching a re-delivery positionally against this window skips the
	 * duplicate while still persisting genuinely new content, including two
	 * distinct deltas that happen to render identically (a repeated prompt, or two
	 * tool runs with the same output).
	 */
	#replayWindow: bigint[] = [];
	/** Cursor into {@link #replayWindow}; reset at each delivery attempt via {@link beginTurn}. */
	#replayCursor = 0;
	/** Target file {@link #replayWindow} belongs to; a switch starts a fresh window. */
	#windowFile: string | undefined;
	/** Active owner-transcript move; records captured while set are fenced and retargeted on commit. */
	#relocation: TranscriptRelocation | undefined;

	/**
	 * @param filename Transcript filename within the session dir. Defaults to
	 *   `__advisor.jsonl`; named advisors pass `__advisor.<slug>.jsonl` via
	 *   {@link advisorTranscriptFilename}.
	 * @param after Optional barrier the queue starts behind — used on the advisor
	 *   on→off→on toggle so a fresh recorder's first `open` waits for the prior
	 *   recorder's `close` and the two never hold the same file at once.
	 * @param relocatedJournals Maps exact logical paths to the actual journal after a partial
	 *   rollback. The owning session shares it with any replacement recorder.
	 */
	/** Journals with no route on disk as of the last check; cleared when a move settles. */
	readonly #unroutedJournals = new Set<string>();

	constructor(
		private readonly resolveSessionFile: () => string | undefined,
		private readonly resolveCwd: () => string,
		filename: string = ADVISOR_TRANSCRIPT_FILENAME,
		after?: Promise<unknown>,
		private readonly relocatedJournals?: Map<string, string>,
	) {
		this.#filename = filename;
		this.#queue = after
			? after.then(
					() => {},
					() => {},
				)
			: Promise.resolve();
	}

	/**
	 * Persist one finalized advisor message. Assistant turns carry the usage the
	 * stats parser reads; tool results round out the Hub transcript; user deltas
	 * (the advisor's "session update" prompts) are persisted but flagged
	 * `synthetic`/agent-attributed so they never inflate user-message metrics.
	 * Non-conversational message kinds are skipped.
	 */
	record(message: AgentMessage): void {
		let persisted: Message;
		switch (message.role) {
			case "assistant":
			case "toolResult":
				persisted = message;
				break;
			case "user":
				// Clone so the live advisor message stays untouched; mark synthetic so
				// stats' user-message metrics skip these agent-internal review prompts.
				persisted = { ...(message as UserMessage), synthetic: true, attribution: "agent" };
				break;
			default:
				return;
		}
		const relocation = this.#relocation;
		let file = this.targetFile();
		// Mid-move the owner may already resolve to the destination; capture the
		// source form so a rollback keeps the record where the transcript stays.
		if (file && relocation && file !== relocation.pinnedFile) file = rebasePath(file, relocation.to, relocation.from);
		if (!file) return;
		// A new target file starts a fresh replay window: positions from the prior
		// session's turns must never suppress the new file's first delta.
		if (file !== this.#windowFile) {
			this.#windowFile = file;
			this.#replayWindow = [];
			this.#replayCursor = 0;
		}
		// Skip a re-delivered user delta: on retry/overflow/refusal the advisor
		// re-sends the identical batch in the same order, so a positional match
		// against this turn's window is a replay that adds only bytes. New content
		// — including a delta that renders like an earlier one — diverges from the
		// window and is persisted. Assistant/tool turns are billed work: always
		// written, so cost attribution and the Hub transcript stay intact.
		if (message.role === "user") {
			const fingerprint = fingerprintMessage(message);
			if (fingerprint !== undefined) {
				if (this.#replayCursor < this.#replayWindow.length) {
					if (this.#replayWindow[this.#replayCursor] === fingerprint) {
						this.#replayCursor++;
						return;
					}
					// Divergent retry (e.g. reasoning stripped after a refusal): the
					// window no longer matches, so drop its stale tail and record anew.
					this.#replayWindow.length = this.#replayCursor;
				}
				this.#replayWindow.push(fingerprint);
				this.#replayCursor = this.#replayWindow.length;
			}
		}
		const cwd = this.resolveCwd();
		this.#enqueue(async () => {
			// Retarget only when this record was captured during a committed move:
			// a `/new` or switch target outside the moved session dir is unchanged.
			const target = relocation?.moved ? rebasePath(file, relocation.from, relocation.to) : file;
			if (target !== this.#file) {
				await this.#closeManager();
				this.#manager = await SessionManager.open(target, undefined, undefined, {
					initialCwd: cwd,
					suppressBreadcrumb: true,
				});
				this.#file = target;
			}
			this.#manager?.appendMessage(persisted);
		});
	}

	/**
	 * Mark the start of one advisor delivery attempt. Rewinds the replay cursor so
	 * a retry that re-sends the same batch matches this turn's window positionally
	 * and is skipped, while the window itself (persisted-since-commit) is retained.
	 */
	beginTurn(): void {
		this.#replayCursor = 0;
	}

	/**
	 * Mark an advisor turn as committed (its output landed). Clears the replay
	 * window so the next turn's deltas are recorded even when they render like a
	 * committed one — only re-deliveries of an *uncommitted* turn are replays.
	 */
	commitTurn(): void {
		this.#clearReplayWindow();
	}

	/** File the next record lands in: `<session dir>/<filename>`, undefined while the session is unpersisted. */
	targetFile(): string | undefined {
		const sessionFile = this.resolveSessionFile();
		if (!sessionFile?.endsWith(JSONL_SUFFIX)) return undefined;
		const logicalFile = path.join(sessionFile.slice(0, -JSONL_SUFFIX.length), this.#filename);
		const routed = this.relocatedJournals?.get(logicalFile);
		if (routed) return routed;
		if (this.#unroutedJournals.has(logicalFile)) return logicalFile;
		// A failed move that could not put this journal back left a route on
		// disk; a revived owner has no in-memory one. Trust it only while it
		// names a journal of this same advisor that still exists.
		let stranded: string;
		try {
			stranded = readFileSync(strandedTranscriptRoutePath(logicalFile), "utf8");
		} catch {
			// Routes appear only when a move fails; check again after the next one.
			this.#unroutedJournals.add(logicalFile);
			return logicalFile;
		}
		if (
			!path.isAbsolute(stranded) ||
			path.basename(stranded) !== this.#filename ||
			!statSync(stranded, { throwIfNoEntry: false })?.isFile()
		) {
			return logicalFile;
		}
		this.relocatedJournals?.set(logicalFile, stranded);
		return stranded;
	}

	/** Discard replay identity for a failed batch that will not be retried. */
	abandonTurn(): void {
		this.#clearReplayWindow();
	}

	/**
	 * Queue a write barrier after all records accepted so far. Once `ready`
	 * resolves, callers may safely snapshot the file length; records accepted
	 * after this call remain queued until `release` settles.
	 */
	blockWritesUntil(release: Promise<unknown>): Promise<void> {
		const ready = Promise.withResolvers<void>();
		this.#enqueue(async () => {
			ready.resolve();
			await release;
		});
		return ready.promise;
	}

	/**
	 * Fence writes for an owner transcript move from `source` to `destination`
	 * (owner session-file paths). Resolves once every record accepted so far is
	 * written and the writer closed; records accepted afterwards stay queued until
	 * the returned commit runs, then land in the destination when `moved` and in
	 * the source otherwise. Replay identity follows the move. Commit is idempotent
	 * and MUST be called to release the fence.
	 */
	async prepareTranscriptRelocation(source: string, destination: string): Promise<FinishAdvisorTranscriptRelocation> {
		const from = source.endsWith(JSONL_SUFFIX) ? source.slice(0, -JSONL_SUFFIX.length) : undefined;
		const to = destination.endsWith(JSONL_SUFFIX) ? destination.slice(0, -JSONL_SUFFIX.length) : undefined;
		const logicalSource = from && path.join(from, this.#filename);
		const logicalDestination = to && path.join(to, this.#filename);
		const relocation: TranscriptRelocation = {
			from,
			to,
			moved: false,
			pinnedFile: logicalSource ? this.relocatedJournals?.get(logicalSource) : undefined,
		};
		const gate = Promise.withResolvers<void>();
		const drained = Promise.withResolvers<void>();
		this.#enqueue(async () => {
			try {
				await this.#closeManager();
			} finally {
				drained.resolve();
			}
			await gate.promise;
		});
		this.#relocation = relocation;
		let released = false;
		const commit: FinishAdvisorTranscriptRelocation = (ownerMoved, stranded) => {
			if (released) return;
			released = true;
			this.#unroutedJournals.clear();
			const sourceFile = relocation.pinnedFile ?? logicalSource;
			relocation.moved = stranded === undefined ? ownerMoved : !!sourceFile && stranded.includes(sourceFile);
			const actualFile =
				sourceFile && (relocation.moved ? rebasePath(sourceFile, relocation.from, relocation.to) : sourceFile);
			const logicalFile = ownerMoved ? logicalDestination : logicalSource;
			if (logicalSource && logicalSource !== logicalFile) this.relocatedJournals?.delete(logicalSource);
			if (logicalFile && this.relocatedJournals) {
				if (actualFile && actualFile !== logicalFile) this.relocatedJournals.set(logicalFile, actualFile);
				else this.relocatedJournals.delete(logicalFile);
			}
			if (this.#relocation === relocation) this.#relocation = undefined;
			if (relocation.moved && this.#windowFile) {
				this.#windowFile = rebasePath(this.#windowFile, relocation.from, relocation.to);
			}
			gate.resolve();
		};
		await drained.promise;
		return commit;
	}

	#clearReplayWindow(): void {
		this.#replayWindow = [];
		this.#replayCursor = 0;
	}

	/** Flush pending writes (best-effort). */
	flush(): Promise<void> {
		return this.#enqueueResult(async () => {
			if (this.#manager) await this.#manager.flush();
		});
	}

	/** Flush and close the writer, releasing the session file. */
	close(): Promise<void> {
		return this.#enqueueResult(() => this.#closeManager());
	}

	async #closeManager(): Promise<void> {
		const manager = this.#manager;
		this.#manager = undefined;
		this.#file = undefined;
		if (!manager) return;
		try {
			await manager.close();
		} catch (err) {
			logger.debug("advisor transcript close failed", { err: String(err) });
		}
	}

	#enqueue(work: () => Promise<void>): void {
		this.#queue = this.#queue.then(work, work).catch(err => {
			logger.debug("advisor transcript record failed", { err: String(err) });
		});
	}

	#enqueueResult(work: () => Promise<void>): Promise<void> {
		const next = this.#queue.then(work, work);
		this.#queue = next.catch(() => {});
		return next;
	}
}
