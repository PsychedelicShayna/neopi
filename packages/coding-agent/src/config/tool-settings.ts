import type { SettingsToolEntry } from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { BUILTIN_TOOL_HELP, type BuiltinToolName, type HiddenToolName } from "../tools/builtin-names";
import type { ToolCatalogEntry } from "../tools/tool-catalog";

// Navigation only. File settings are not evidence of what the session can invoke.
const builtinLinks = {
	read: "read.defaultLimit",
	write: "tools.xdev",
	bash: "bash.enabled",
	edit: "edit.mode",
	ast_grep: "astGrep.enabled",
	ast_edit: "astEdit.enabled",
	ask: "ask.enabled",
	debug: "debug.enabled",
	eval: "eval.js",
	github: "github.enabled",
	glob: "glob.enabled",
	grep: "grep.enabled",
	find: "find.enabled",
	lsp: "lsp.enabled",
	checkpoint: "checkpoint.enabled",
	rewind: "checkpoint.enabled",
	context_notes: "compaction.experimentalContextManagement",
	new_context: "compaction.experimentalContextManagement",
	security_scan: "security.enabled",
	task: "task.maxRecursionDepth",
	irc: "task.crossInstance",
	wait: "async.enabled",
	todo: "todo.enabled",
	web_search: "web_search.enabled",
	memory_edit: "memory.backend",
	retain: "memory.backend",
	recall: "memory.backend",
	reflect: "memory.backend",
	chronicle_recall: "chronicler.recall.enabled",
	learn: "autolearn.enabled",
	manage_skill: "autolearn.enabled",
	ctl: "control.enabled",
	think: "externalThinking",
	goal: "goal.enabled",
	yield: "task.structured",
} satisfies Record<BuiltinToolName | HiddenToolName, string>;

const sdkLinks: Readonly<Record<string, string>> = {
	generate_image: "generate_image.enabled",
	tts: "speechgen.enabled",
};

export function settingsToolEntries(entries: readonly ToolCatalogEntry[]): SettingsToolEntry[] {
	return entries.map(({ name, wireName, origin, route, pending, unavailableReason, registered, settingsManaged }) => {
		const builtin = origin === "builtin";
		const help = builtin ? BUILTIN_TOOL_HELP[name as BuiltinToolName]?.summary : undefined;
		const source = t(`settings.tools.origin.${origin}`);
		const key = `settings.tools.summary.${route === "device-write" ? "device_write" : name}`;
		const localized = builtin ? t(key) : undefined;
		const summary =
			localized && localized !== key
				? localized
				: help
					? t("settings.tools.builtin_summary", { summary: help })
					: undefined;
		return {
			name,
			available: route !== undefined,
			status: t(
				`settings.tools.status.${route ?? (pending ? "connecting" : (unavailableReason ?? (registered ? "not_enabled" : "not_loaded")))}`,
			),
			description: [
				source,
				wireName && wireName !== name && t("settings.tools.wire_name", { name: wireName }),
				summary,
			]
				.filter(Boolean)
				.join(" · "),
			setting:
				builtin && Object.hasOwn(builtinLinks, name)
					? builtinLinks[name as keyof typeof builtinLinks]
					: origin === "mcp"
						? "mcp.evalNamespaces"
						: settingsManaged && Object.hasOwn(sdkLinks, name)
							? sdkLinks[name]!
							: "tools.xdev",
		};
	});
}
