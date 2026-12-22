/**
 * Ownership of Session-scope definitions (task agents under `<dir>/agents`).
 *
 * Session definitions belong to the root conversation's own transcript: its
 * artifact directory beside `<session>.jsonl`. They never come from an adopted
 * artifact manager, so a subagent resolves exactly its root's definitions
 * whether or not it borrowed the root's manager.
 */
import type { SessionJournalEvent } from "../session/session-journal-events";
import { artifactsDirectoryFor, type SessionPersistenceNotice } from "../session/session-manager";

/** The conversation that owns Session-scope definitions, and its definitions directory. */
export interface SessionDefinitionsRoot {
	/** Identity of the owning conversation: stable across relocations, replaced by `/new` or a switch. */
	readonly owner: string;
	/** The root transcript's artifact directory; null without a transcript file. */
	readonly dir: string | null;
}

/** One conversation's live record: moves and relocations update its transcript in place. */
class ConversationRecord implements SessionDefinitionsRoot {
	constructor(
		readonly owner: string,
		/** The manager's id for this conversation now; a relocation mints a new one. */
		public sessionId: string,
		public file: string | undefined,
	) {}

	get dir(): string | null {
		return artifactsDirectoryFor(this.file);
	}
}

/** A tracked root conversation: `root` reads it, `dispose` stops following the manager. */
export interface SessionDefinitionsRootTracker {
	readonly root: () => SessionDefinitionsRoot;
	readonly dispose: () => void;
}

/**
 * Follow a top-level conversation's own transcript. Each conversation gets one
 * record, updated as the manager reports it so holders follow it without
 * reading in between: an explicit move (`/move`, its rollback) keeps the
 * session id and changes the file; a relocation notice from the record's
 * transcript mints a new id for the same conversation. Any other identity
 * change (`/new`, switch, fork) starts a new record and leaves the old one
 * where its conversation last was.
 */
export function trackSessionDefinitionsRoot(manager: {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void): () => void;
	subscribeJournal(listener: (event: SessionJournalEvent) => void): () => void;
}): SessionDefinitionsRootTracker {
	const initialId = manager.getSessionId();
	let record = new ConversationRecord(initialId, initialId, manager.getSessionFile());
	const reconcile = (): ConversationRecord => {
		const sessionId = manager.getSessionId();
		const file = manager.getSessionFile();
		if (sessionId !== record.sessionId) record = new ConversationRecord(sessionId, sessionId, file);
		else record.file = file;
		return record;
	};
	// Identity events cover explicit moves and `/new`/switch/fork; the journal canonicalizes its
	// path, so the record reads the manager's own.
	const unsubscribeJournal = manager.subscribeJournal(event => {
		if (event.type === "journal_state" && event.reason !== "leaf") reconcile();
	});
	// A relocation off this conversation's transcript keeps the conversation under a new id.
	const unsubscribeNotices = manager.onPersistenceNotice(notice => {
		if (record.file === notice.from) record.sessionId = manager.getSessionId();
		reconcile();
	});
	return {
		// Reads never reconcile: an earlier notice observer reading here would see the relocated
		// id before this tracker's own notice handler and strand pinned children.
		root: () => record,
		dispose: () => {
			unsubscribeJournal();
			unsubscribeNotices();
		},
	};
}

/** Providers already bound to one conversation; nested dispatch forwards them unchanged. */
const pinnedProviders = new WeakSet<() => SessionDefinitionsRoot>();

/** Mark a subagent's inherited provider (possibly a worker RPC wrapper) as already pinned. */
export function inheritedSessionDefinitionsRoot(provider: () => SessionDefinitionsRoot): () => SessionDefinitionsRoot {
	pinnedProviders.add(provider);
	return provider;
}

/**
 * Pin a child to the root conversation current at dispatch. The pinned record
 * follows that conversation through relocations and stays with it when the
 * parent's foreground moves to another conversation. A subagent's own
 * provider is already pinned and passes through, so nested children follow
 * the same live record instead of a copy.
 */
export function pinSessionDefinitionsRoot(
	live: (() => SessionDefinitionsRoot) | undefined,
): (() => SessionDefinitionsRoot) | undefined {
	if (!live || pinnedProviders.has(live)) return live;
	const pinned = live();
	return inheritedSessionDefinitionsRoot(() => pinned);
}

/** Fixed root for a revived child whose owning conversation is no longer the live root. */
export function fixedSessionDefinitionsRoot(
	owner: string,
	sessionFile: string | undefined,
): () => SessionDefinitionsRoot {
	const root: SessionDefinitionsRoot = { owner, dir: artifactsDirectoryFor(sessionFile) };
	return () => root;
}
