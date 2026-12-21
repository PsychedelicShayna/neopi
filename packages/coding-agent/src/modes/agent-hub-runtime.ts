import * as fs from "node:fs";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";
import type { AgentHubRegistry, AgentRecordLike } from "../registry/agent-hub-types";
import { type AgentCostSnapshot, aggregateCost } from "./view-model/overlays/agent-hub-projection";
import type { AgentTranscriptSource } from "./view-model/overlays/agent-transcript-viewer";
import type { SessionObserverRegistry } from "../task/session-observer-registry";
import { getBlobsDir } from "@oh-my-pi/pi-utils";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { liveAdvisorRestart } from "../registry/live-advisors";
import { registerPersistedSubagents, sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { BlobStore } from "../session/blob-store";
import { normalizeAssistantUsage, parseSessionEntries, resolveBlobRefsInEntriesSync } from "../session/session-loader";
import { customMessageEntryMessage } from "../session/transcript/transcript-entry";
import type { AgentHubProps } from "../ui/overlays/pickers/agent-hub";

/**
 * Filesystem and parser used by local and host-backed transcript viewers.
 * Persistence moves large images to the blob store; the parser restores them
 * so the viewer renders the image instead of a text placeholder for the ref.
 */
export const agentTranscriptSource: AgentTranscriptSource = {
	fs,
	parseEntries: text => {
		const entries = parseSessionEntries(text).filter(
			entry => entry.type === "message" || entry.type === "custom_message" || entry.type === "model_change",
		);
		resolveBlobRefsInEntriesSync(entries, new BlobStore(getBlobsDir()));
		const parsed: ReturnType<AgentTranscriptSource["parseEntries"]> = [];
		for (const entry of entries) {
			if (entry.type === "custom_message") {
				if (!entry.display) continue;
				const message = customMessageEntryMessage(entry);
				if (message) parsed.push({ ...entry, type: "message", message });
			} else {
				if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
				parsed.push(entry);
			}
		}
		return parsed;
	},
};

/** Host services the Agent Hub reads (registry, lifecycle, IRC, activity), plus the transcript source its viewer reads. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
		/**
		 * Top-level root that owns this hub's UI. When several roots share the
		 * registry, the hub lists, resolves, and acts only on that root's agents
		 * (plus refs whose parent chain cannot be resolved). Omitted: full roster.
		 */
		root?: () => AgentRef | undefined;
	} = {},
): Pick<
	AgentHubProps<AgentRef>,
	"registry" | "inSession" | "advisorRestart" | "irc" | "activity" | "manageActivityLive" | "loadPersisted" | "getRoleInfo"
> & { transcript: AgentTranscriptSource; lifecycle: () => Pick<AgentLifecycleApi, "ensureLive" | "release"> } {
	const registry = options.registry ?? AgentRegistry.global();
	const owns = (id: string): boolean => registry.isInRootTree(id, options.root?.());
	const lifecycle = (): AgentLifecycleApi => options.lifecycle ?? AgentLifecycleManager.global();
	const scopedRegistry: AgentHubRegistry<AgentRef> = {
		list: () => registry.list().filter(ref => owns(ref.id)),
		get: id => (owns(id) ? registry.get(id) : undefined),
		onChange: listener => registry.onChange(listener),
	};
	const scopedLifecycle: Pick<AgentLifecycleApi, "ensureLive" | "release"> = {
		ensureLive: async id => {
			if (!owns(id)) throw new Error(`Agent ${id} belongs to another session.`);
			return lifecycle().ensureLive(id);
		},
		release: async (id, expected, releaseOptions) =>
			owns(id) ? lifecycle().release(id, expected, releaseOptions) : false,
	};
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const copied = new Set<AgentRecordLike>();
	return {
		registry: scopedRegistry,
		lifecycle: () => scopedLifecycle,
		advisorRestart: options.remote
			? undefined
			: ref => (owns(ref.id) ? liveAdvisorRestart(registry, ref) : undefined),
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session.
		inSession: rootSessionFile && !options.remote ? ref => isInHubSession(ref, rootSessionFile, copied) : undefined,
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote }),
		manageActivityLive: !options.activity,
		transcript: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				rootAgentId: options.root?.()?.id,
				onCopiedRef: ref => copied.add(ref),
			}),
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
	};
}

/**
 * Whether the Agent Hub of `rootSessionFile` lists `ref`: a file-less ref, a transcript
 * in that root's artifacts tree, or a verified fork copy found by its persisted scan.
 */
export function isInHubSession(
	ref: AgentRecordLike,
	rootSessionFile: string,
	copied: ReadonlySet<AgentRecordLike>,
): boolean {
	return !ref.sessionFile || sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile) || copied.has(ref);
}

/**
 * Agent Hub cost total for the main session's subagent tree (descendants
 * included). Excludes the main session's own advisors, which the status line
 * bills separately. Refs with a transcript count only inside `rootSessionFile`'s
 * artifacts tree (the process-global registry keeps earlier sessions' agents);
 * file-less refs count only while this session's observer tracks them.
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): number {
	const { observers, rootSessionFile, sessionCosts } = args;
	const rows: AgentRef[] = [];
	const observedById = observers.sessionsById;
	// Multi-session hosts (ACP, SDK) register each root as `kind: "main"` under
	// its own id, not `MAIN_AGENT_ID`. A root and its advisors are billed apart
	// from the tree, and a root's transcript always belongs to itself.
	const mainIds = new Set([MAIN_AGENT_ID]);
	for (const ref of args.refs) if (ref.kind === "main") mainIds.add(ref.id);
	for (const ref of args.refs) {
		if (mainIds.has(ref.id)) continue;
		if (ref.kind === "advisor" && mainIds.has(ref.parentId ?? MAIN_AGENT_ID)) continue;
		const inTree = ref.sessionFile
			? rootSessionFile !== undefined && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)
			: observedById.has(ref.id);
		if (!inTree) continue;
		rows.push(ref);
	}
	return aggregateCost({ rows, observedById, sessionCosts });
}
