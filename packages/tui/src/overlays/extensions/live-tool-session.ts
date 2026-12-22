export interface LiveToolInfo {
	name: string;
	sourceInfo: { source: string; path?: string };
}
import type { LiveToolRecord, ToolRuntimeSource } from "./inspector-model";

/** Session methods the `/extensions` live-tool join actually uses. */
export interface LiveToolSessionLookup {
	getToolByName(name: string):
		| {
				name: string;
				label?: string;
				description?: string;
				parameters?: unknown;
				hidden?: boolean;
				loadMode?: "essential" | "discoverable";
		  }
		| undefined;
	getAllToolInfos(): LiveToolInfo[];
}

/** Convert an already-fetched ToolInfo plus the registered tool. */
export function liveToolRecordFromInfo(session: LiveToolSessionLookup, info: LiveToolInfo): LiveToolRecord | undefined {
	const tool = session.getToolByName(info.name);
	if (!tool) return undefined;
	const origin = info.sourceInfo.source;
	const originPath = info.sourceInfo.path;
	return {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		hidden: tool.hidden,
		loadMode: tool.loadMode,
		source:
			origin === "builtin" || origin === "mcp" || origin === "sdk" || origin === "extension" ? origin : undefined,
		sourcePath: originPath && !originPath.startsWith("<") ? originPath : undefined,
	};
}

/** One-name lookup. Obtains a fresh ToolInfo snapshot for that name. */
export function liveToolRecordFromSession(session: LiveToolSessionLookup, name: string): LiveToolRecord | undefined {
	const info = session.getAllToolInfos().find(entry => entry.name === name);
	return info ? liveToolRecordFromInfo(session, info) : undefined;
}

/** List every live tool. Calls `getAllToolInfos()` once. */
export function listLiveToolRecords(session: LiveToolSessionLookup): LiveToolRecord[] {
	const tools: LiveToolRecord[] = [];
	for (const info of session.getAllToolInfos()) {
		const live = liveToolRecordFromInfo(session, info);
		if (live) tools.push(live);
	}
	return tools;
}

/**
 * One render's view of the live tools, shared by the dashboard, list and inspector.
 * The source is enumerated once, on the first read, so a render that shows no tool
 * never enumerates the session. Not a persistent cache: take a new frame per render.
 */
export class ToolRuntimeFrame implements ToolRuntimeSource {
	readonly #source: ToolRuntimeSource;
	#listed: LiveToolRecord[] | undefined;
	#byName: Map<string, LiveToolRecord> | undefined;

	constructor(source: ToolRuntimeSource) {
		this.#source = source;
	}

	/** Whether a consumer read the live tools through this frame. */
	get acquired(): boolean {
		return this.#listed !== undefined;
	}

	listLiveTools(): LiveToolRecord[] {
		this.#listed ??= this.#source.listLiveTools?.() ?? [];
		return this.#listed;
	}

	getLiveTool(name: string): LiveToolRecord | undefined {
		this.#byName ??= new Map(this.listLiveTools().map(entry => [entry.name, entry]));
		return this.#byName.get(name);
	}
}

/** One list snapshot for a dashboard/list/inspector render; an existing frame is shared as is. */
export function snapshotToolRuntimeSource(source: ToolRuntimeSource | undefined): ToolRuntimeSource | undefined {
	if (!source?.listLiveTools || source instanceof ToolRuntimeFrame) return source;
	return new ToolRuntimeFrame(source);
}
