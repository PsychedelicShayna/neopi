/**
 * Ownership of Session-scope definitions (task agents under `<dir>/agents`).
 *
 * Session definitions belong to the root conversation's own transcript: its
 * artifact directory beside `<session>.jsonl`. They never come from an adopted
 * artifact manager, so a subagent resolves exactly its root's definitions
 * whether or not it borrowed the root's manager.
 */
import { artifactsDirectoryFor, type SessionPersistenceNotice } from "../session/session-manager";

/** The conversation that owns Session-scope definitions, and its definitions directory. */
export interface SessionDefinitionsRoot {
	/** Identity of the owning conversation: stable across relocations, replaced by `/new` or a switch. */
	readonly owner: string;
	/** The root transcript's artifact directory; null without a transcript file. */
	readonly dir: string | null;
}

/** One conversation's live record: relocation notices move its transcript in place. */
class ConversationRecord implements SessionDefinitionsRoot {
	constructor(
		readonly owner: string,
		public file: string | undefined,
	) {}

	get dir(): string | null {
		return artifactsDirectoryFor(this.file);
	}
}

/**
 * Follow a top-level conversation's own transcript. Each conversation gets one
 * record: a relocation notice (from its current transcript) moves that record,
 * so holders keep following the same conversation without polling; any other
 * transcript change (`/new`, switch, fork) starts a new record and leaves the
 * old one where its conversation last was.
 */
export function trackSessionDefinitionsRoot(manager: {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void): () => void;
}): () => SessionDefinitionsRoot {
	let record = new ConversationRecord(manager.getSessionId(), manager.getSessionFile());
	manager.onPersistenceNotice(notice => {
		record =
			record.file === notice.from
				? Object.assign(record, { file: notice.to })
				: new ConversationRecord(manager.getSessionId(), notice.to);
	});
	return () => {
		const file = manager.getSessionFile();
		if (file !== record.file) record = new ConversationRecord(manager.getSessionId(), file);
		return record;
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
