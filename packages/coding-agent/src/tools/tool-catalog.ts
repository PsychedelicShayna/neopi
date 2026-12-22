import { normalizeTools } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { getPromptAsset } from "../prompts/catalog";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES } from "./builtin-names";
import { editDistance } from "../utils/edit-distance";
import type { Tool, ToolSession } from "./index";
import { intentTracingActive } from "./settings";
import type { ToolUnavailableReason } from "./tool-availability";
import { toolSummary } from "./xdev";

export type ToolCatalogSession = Pick<
	ToolSession,
	"toolRegistry" | "xdev" | "getEnabledToolNames" | "isToolActive" | "settings"
>;

/** Definition authoring includes dormant built-ins without constructing gated tool instances. */
export function listAgentDefinitionTools(
	registry: readonly (Pick<Tool, "name" | "description"> & Partial<Pick<Tool, "summary" | "label">>)[],
): { name: string; description: string }[] {
	const entries = new Map(registry.map(tool => [tool.name, { name: tool.name, description: toolSummary(tool) }]));
	for (const name of [...BUILTIN_TOOL_NAMES, ...HIDDEN_TOOL_NAMES]) {
		if (entries.has(name)) continue;
		const asset = getPromptAsset(`tools/${name.replaceAll("_", "-")}.md`);
		entries.set(name, { name, description: asset ? toolSummary({ name, description: asset.bundled }) : name });
	}
	return [...entries.values()];
}

/** Shared catalog for URL and command consumers. Never instantiates or executes tools. */
export function listEnabledTools(session: ToolCatalogSession): Tool[] {
	const registry = session.toolRegistry ?? session.xdev?.tools;
	if (!registry) return [];
	const enabledNames = session.getEnabledToolNames?.();
	const enabled = enabledNames === undefined ? undefined : new Set(enabledNames);
	return [...registry.values()].filter(tool =>
		enabled
			? enabled.has(tool.name)
			: session.isToolActive?.(tool.name) === true || session.xdev?.mountedNames.has(tool.name) === true,
	);
}

/** Allowlisted, path-free metadata captured when the session adopts a tool. */
export interface ToolInventoryRegistration {
	origin: "builtin" | "mcp" | "extension" | "sdk" | "registered";
	wireName?: "apply_patch";
	pending?: boolean;
	settingsManaged?: boolean;
}

export interface ToolCatalogEntry extends ToolInventoryRegistration {
	name: string;
	route?: "direct" | "xd" | "eval" | "device-write";
	unavailableReason?: ToolUnavailableReason;
	registered: boolean;
}

interface InventoryState {
	mountedNames: ReadonlySet<string>;
	evalNames: ReadonlySet<string>;
	deviceOnlyWrite: boolean;
	registration(tool: Tool): ToolInventoryRegistration | undefined;
	unavailableReasons: ReadonlyMap<string, ToolUnavailableReason>;
}

const INVENTORY_BUILTINS = [...BUILTIN_TOOL_NAMES, ...HIDDEN_TOOL_NAMES];

/** The current session's inventory, including known tools that were not installed or enabled. */
export function listToolInventory(session: ToolCatalogSession, state: InventoryState): ToolCatalogEntry[] {
	const registry = session.toolRegistry ?? session.xdev?.tools;
	const enabled = new Set(listEnabledTools(session).map(tool => tool.name));
	const names = new Set([...INVENTORY_BUILTINS, ...(registry?.keys() ?? [])]);
	return Array.from(names, name => {
		const tool = registry?.get(name);
		const registration = tool && state.registration(tool);
		const origin = registration?.origin ?? (tool ? "registered" : "builtin");
		let route: ToolCatalogEntry["route"];
		if (!registration?.pending && enabled.has(name)) {
			if (state.evalNames.has(name)) route = "eval";
			else if (state.mountedNames.has(name)) route = "xd";
			else if (name === "write" && origin === "builtin" && state.deviceOnlyWrite) route = "device-write";
			else route = "direct";
		}
		return {
			...registration,
			name,
			origin,
			unavailableReason:
				!route && !registration?.pending && origin === "builtin" ? state.unavailableReasons.get(name) : undefined,
			route,
			registered: tool !== undefined,
		};
	});
}

export function toolCatalogListing(session: ToolCatalogSession): string {
	const tools = listEnabledTools(session);
	return [
		`# Enabled tools (${tools.length})`,
		"",
		...tools.map(
			tool =>
				`- tool://${encodeURIComponent(tool.name)} [${tool.loadMode ?? "essential"}]: ${toolSummary(tool).replace(/\s+/g, " ").trim()}`,
		),
		"",
		"Read tool://<name> for docs, JSON schema, examples, and restrictions. This catalog is read-only; use existing tool invocation paths to execute.",
	].join("\n");
}

/** Resolve metadata from the same enabled instances used by ordinary dispatch. */
export function toolCatalogDocs(
	session: ToolCatalogSession,
	name: string,
	onMissing: "throw" | "report" = "throw",
): string {
	const tools = listEnabledTools(session);
	const tool = tools.find(tool => tool.name === name);
	if (!tool) {
		if (onMissing === "throw") {
			throw new ToolError(`Tool '${name}' is not enabled in this session. Read tool:// for available tools.`);
		}
		const needle = name.toLowerCase();
		const nearest = tools
			.map(tool => ({ name: tool.name, distance: editDistance(needle, tool.name.toLowerCase()) }))
			.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
			.slice(0, 3);
		return [
			`No enabled tool named ${JSON.stringify(name)}.`,
			"",
			...(nearest.length > 0
				? ["Nearest enabled matches:", ...nearest.map(tool => `- /tool:${tool.name}`), ""]
				: []),
			"Use /tool: to browse enabled tools.",
		].join("\n");
	}
	// Only top-level tools get harness intent injection. Mounted/Code Mode tools
	// retain their own schema, exactly as their existing dispatch paths expect.
	const wireTool = session.isToolActive?.(name)
		? (normalizeTools([tool], { injectIntent: intentTracingActive(session.settings) })?.[0] ?? tool)
		: tool;
	const examples = wireTool.examples ?? tool.examples;
	const approval = tool.approval;
	const approvalDescription =
		typeof approval === "function"
			? "Argument-dependent"
			: typeof approval === "object"
				? JSON.stringify(approval)
				: (approval ?? "exec");
	return [
		`# ${tool.name}`,
		"",
		toolSummary(tool),
		"",
		tool.description,
		"",
		"## Schema",
		"```json",
		JSON.stringify(toolWireSchema(wireTool), null, 2),
		"```",
		...(tool.customFormat
			? [
					"",
					"## Custom format",
					"```json",
					JSON.stringify({ name: tool.customWireName ?? tool.name, ...tool.customFormat }, null, 2),
					"```",
				]
			: []),
		"",
		"## Examples",
		...(examples?.length ? ["```json", JSON.stringify(examples, null, 2), "```"] : ["No examples declared."]),
		"",
		"## Restrictions",
		`Load mode: ${tool.loadMode ?? "essential"}.`,
		`Approval: ${approvalDescription}. Existing session permission and approval policies still apply.`,
		...(tool.lenientArgValidation ? ["This tool handles schema mismatches itself."] : []),
		"Reading tool:// never invokes a tool. This namespace does not accept writes.",
	].join("\n");
}
