/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The session tree (`/tree`): every entry of the session as a `tree` picker,
 * the branch holding the current leaf first, filter tabs (default, no tools,
 * user only, labeled, all) and fuzzy search over entry text. Enter switches
 * to the selected entry (Shift+Enter summarizes the abandoned branch first);
 * E labels it (the label editor takes the preview pane).
 */
import { batch, computed, onCleanup, type ScrollRequest, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspPickerAction, TspPickerItem, TspSpan, TspText } from "@oh-my-pi/pi-wire";
import {
	advisorLabel,
	advisorTreeDisplay,
	collectToolCalls,
	entrySearchText,
	formatToolCall,
	joinTextContent,
	modelUsageLabel,
	SEARCH_TEXT_LIMIT,
	sanitizeTreeField,
	serviceTierLabel,
	stripSystemWrapperTags,
	type TreeToolCall,
} from "../../../modes/view-model/overlays/tree-entry-labels";
import { isUserRequestEntry, type TranscriptEntryLike } from "../../../session/transcript/transcript-entry";
import { resolveAssistantErrorPresentation } from "../../../session/transcript/transcript-render-helpers";
import { fuzzyMatch } from "../../../utils/fuzzy";
import { replaceTabs } from "../../../utils/text-width";
import "../../styles/pickers/tree";
import type { TreeLookRow, TreeLookTerm } from "../../styles/pickers/tree";
import { editLine, type LineState } from "../settings/line-edit";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { collectBlocks, type Target, targetCopy, turnPreview } from "./copy-selector";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { UndoHistory, VimEditor } from "../../composer/vim-editor";
import { MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import { menuHelpLines } from "../../keys/menu-hints";
import { scrollWindow } from "@oh-my-pi/pi-tui/term/painters/picker";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { displayLocale } from "../../locale";

/** Session-tree display filters. */
export const TREE_FILTER_MODES = ["default", "no-tools", "user-only", "labeled-only", "all"] as const;
export type TreeFilterMode = (typeof TREE_FILTER_MODES)[number];

/** A persisted session entry as the tree shows it. */
export type SessionTreeEntry = { id: string; parentId: string | null } & (
	| TranscriptEntryLike
	| { type: "compaction"; tokensBefore: number }
	| { type: "branch_summary"; summary: string }
	| { type: "model_change"; model: string }
	| { type: "thinking_level_change"; thinkingLevel?: string | null }
	| { type: "custom"; customType: string }
	| { type: "label"; label?: string }
	| { type: "title_change"; title: string }
	| { type: "mode_change"; mode: string }
	| { type: string }
);

/** One node of the session tree. */
export interface TreeSelectorNode {
	entry: SessionTreeEntry;
	children: TreeSelectorNode[];
	label?: string;
}

interface TreeNavigation {
	readonly selected: string | null;
	readonly topId?: string;
	readonly collapsed: readonly string[];
	readonly search: LineState;
	readonly filter: TreeFilterMode;
	readonly label: { entryId: string; line: LineState } | null;
	readonly drafts: ReadonlyMap<string, LineState>;
}

export interface TreeSelectorProps {
	readonly navigation?: TreeNavigation;
	onLeave?(state: TreeNavigation): void;
	onVisit?(previous: TreeNavigation, page: string): void;
	readonly vim?: boolean;
	readonly roots: readonly TreeSelectorNode[];
	/** The session's current leaf. */
	readonly currentLeafId: string | null;
	/** Terminal rows: the list pages by about half of them. */
	readonly terminalHeight: number;
	onSelect(entryId: string, options: { summarize: boolean }): void;
	onCancel(): void;
	onToolAction?(id: "app.tools.toggleVisibility" | "app.tools.expand"): boolean;
	onLabelChange?(entryId: string, label: string | undefined): void;
	readonly initialFilterMode?: TreeFilterMode;
	/** The sheet's subtitle. */
	readonly sessionName?: string;
}

function filterTabs() {
	displayLocale();
	return [
		{ id: "default", label: t("settings.option.statusLine.preset.default.label") },
		{ id: "no-tools", label: t("overlays.tree_selector.filter_no_tools") },
		{ id: "user-only", label: t("overlays.tree_selector.filter_user_only") },
		{ id: "labeled-only", label: t("overlays.tree_selector.filter_labeled") },
		{ id: "all", label: t("overlays.tree_selector.filter_all") },
	];
}
const FILTER_LABELS: Readonly<Record<TreeFilterMode, string>> = {
	default: "[default]",
	"no-tools": "[no-tools]",
	"user-only": "[user]",
	"labeled-only": "[labeled]",
	all: "[all]",
};
const FILTER_KEYS: Readonly<Record<string, TreeFilterMode>> = {
	"alt+d": "default",
	"alt+t": "no-tools",
	"alt+u": "user-only",
	"alt+l": "labeled-only",
	"alt+a": "all",
};
/** Bookkeeping entries the default view hides. */
const SETTINGS_ENTRIES: Readonly<Record<string, true>> = {
	label: true,
	custom: true,
	model_change: true,
	model_usage: true,
	thinking_level_change: true,
	service_tier_change: true,
	title_change: true,
	credential_pin: true,
	session_init: true,
	ttsr_injection: true,
	mode_change: true,
	reset_boundary: true,
};

/** A part of an entry's row text. */
interface EntryPart {
	readonly t: string;
	readonly s?: string;
	readonly strong?: boolean;
}

interface MessageLike {
	role: string;
	content?: unknown;
	stopReason?: string;
	toolCallId?: string;
	toolName?: string;
	command?: string;
}

function messageOf(entry: SessionTreeEntry): MessageLike | undefined {
	return entry.type === "message" && "message" in entry ? (entry.message as MessageLike) : undefined;
}

const normalize = (text: string): string => text.replace(/[\n\t]/g, " ").trim();
/** Text for a single-line row or header: line breaks fold to spaces, escapes and controls go, tabs expand. */
const rowText = (text: string): string => replaceTabs(sanitizeText(text.replace(/[\r\n\u2028\u2029]/g, " ")));

/** An entry's row text as styled parts; a tool result is named by its call in `toolCalls`. */
function entryParts(entry: SessionTreeEntry, toolCalls: ReadonlyMap<string, TreeToolCall>): EntryPart[] {
	const message = messageOf(entry);
	if (message) {
		const content = normalize(joinTextContent(message.content, SEARCH_TEXT_LIMIT));
		switch (message.role) {
			case "user":
				return [
					{ t: t("overlays.tree_selector.user_role"), s: "accent", strong: true },
					{ t: content, s: "accent", strong: true },
				];
			case "developer":
				return [
					{ t: t("overlays.tree_selector.developer_role"), s: "dim" },
					{ t: content, s: "muted" },
				];
			case "assistant": {
				const head: EntryPart = { t: t("overlays.tree_selector.assistant_role"), s: "success" };
				const presentation = resolveAssistantErrorPresentation(
					message as Extract<AgentMessage, { role: "assistant" }>,
				);
				if (presentation.kind === "compact-recovered") return [head, { t: presentation.text, s: "dim" }];
				if (content) return [head, { t: content }];
				if (presentation.kind === "full") {
					return [head, { t: normalize(presentation.text).slice(0, 80), s: "error" }];
				}
				if (message.stopReason === "aborted") return [head, { t: "(aborted)", s: "muted" }];
				return [head, { t: t("overlays.tree_selector.no_content"), s: "muted" }];
			}
			case "toolResult": {
				const call = message.toolCallId ? toolCalls.get(message.toolCallId) : undefined;
				if (call) return [{ t: formatToolCall(call.name, call.arguments), s: "muted" }];
				return [{ t: `[${message.toolName ?? "tool"}]`, s: "muted" }];
			}
			case "bashExecution":
				return [{ t: `[bash]: ${normalize(message.command ?? "")}`, s: "dim" }];
			default:
				return [{ t: `[${message.role}]`, s: "dim" }];
		}
	}
	const record = entry as Record<string, unknown> & { type: string };
	switch (record.type) {
		case "custom_message": {
			if (record.customType === "advisor") {
				const { qualifier, text } = advisorTreeDisplay(record.details);
				return [
					{ t: advisorLabel(qualifier), s: "customMessageLabel" },
					{ t: normalize(text), s: "muted" },
				];
			}
			return [
				{ t: `[${String(record.customType)}]: `, s: "customMessageLabel" },
				{ t: normalize(stripSystemWrapperTags(joinTextContent(record.content))), s: "muted" },
			];
		}
		case "compaction":
			return [{ t: t("overlays.tree_selector.compaction_tokens", { tokens: String(Math.round(Number(record.tokensBefore) / 1000)) }), s: "borderAccent" }];
		case "branch_summary":
			return [{ t: t("overlays.tree_selector.branch_summary"), s: "warning" }, { t: normalize(String(record.summary)) }];
		case "model_change":
			return [{ t: t("overlays.tree_selector.model_entry", { model: String(record.model) }), s: "dim" }];
		case "model_usage":
			return [{ t: modelUsageLabel(record), s: "dim" }];
		case "thinking_level_change":
			return [{ t: t("overlays.tree_selector.thinking_entry", { thinkingLevel: String(record.thinkingLevel ?? "off") }), s: "dim" }];
		case "custom":
			return [{ t: t("overlays.tree_selector.custom_entry", { customType: String(record.customType) }), s: "dim" }];
		case "label":
			return [{ t: t("overlays.tree_selector.label_entry", { label: String(record.label ?? "(cleared)") }), s: "dim" }];
		case "title_change":
			return [{ t: t("overlays.tree_selector.title_entry", { normalize: normalize(String(record.title)) }), s: "dim" }];
		case "mode_change":
			return [{ t: t("overlays.tree_selector.mode_entry", { mode: String(record.mode) }), s: "dim" }];
		case "service_tier_change":
			return [{ t: serviceTierLabel(record.serviceTier), s: "dim" }];
		case "credential_pin":
			return [{ t: t("overlays.tree_selector.credential_pin_entry", { provider: sanitizeTreeField(String(record.provider)) }), s: "dim" }];
		default:
			return [{ t: `[${record.type.replaceAll("_", " ")}]`, s: "dim" }];
	}
}

function partSpan(part: EntryPart): TspSpan {
	const tokens = [part.s, part.strong ? "strong" : undefined].filter(Boolean).join(" ");
	return tokens ? { t: rowText(part.t), s: tokens } : { t: rowText(part.t) };
}

/** One structural row of the tree. */
interface Row {
	readonly node: TreeSelectorNode;
	readonly depth: number;
	readonly parent: string | undefined;
	/** Siblings under the same parent (branch heads have more than one). */
	readonly siblings: number;
	readonly lastSibling: boolean;
	/** Per guide level above the row: whether the fork it hangs under still has branches below it. */
	readonly guides: readonly boolean[];
}

export function TreeSelector(props: TreeSelectorProps): JSXNode {
	const leafId = props.currentLeafId;
	const toolCalls = collectToolCalls(props.roots);
	const partsOf = (entry: SessionTreeEntry): EntryPart[] => { displayLocale(); return entryParts(entry, toolCalls); }
	const parentOf = new Map<string, string | null>();
	const containsActive = new Map<TreeSelectorNode, boolean>();
	const visit = (node: TreeSelectorNode, parent: string | null): boolean => {
		parentOf.set(node.entry.id, parent);
		let has = node.entry.id === leafId;
		for (const child of node.children) if (visit(child, node.entry.id)) has = true;
		containsActive.set(node, has);
		return has;
	};
	for (const root of props.roots) visit(root, null);
	const activePath = new Set<string>();
	for (let id: string | null | undefined = leafId; id; id = parentOf.get(id)) activePath.add(id);
	const activeFirst = (nodes: readonly TreeSelectorNode[]): TreeSelectorNode[] =>
		[...nodes].sort((a, b) => Number(containsActive.get(b)) - Number(containsActive.get(a)));

	// Structural rows: a fork's branches nest one level deeper; a linear chain stays at its head's depth.
	const rows: Row[] = [];
	const walk = (
		nodes: readonly TreeSelectorNode[],
		depth: number,
		parent: string | undefined,
		guides: readonly boolean[],
	): void => {
		const ordered = activeFirst(nodes);
		ordered.forEach((node, index) => {
			const lastSibling = index === ordered.length - 1;
			rows.push({ node, depth, parent, siblings: ordered.length, lastSibling, guides });
			const childDepth =
				node.children.length > 1 || (props.roots.length > 1 && parent === undefined) ? depth + 1 : depth;
			// A branch head keeps its fork's guide running down its own branch while siblings follow it:
			// whatever the filter hides, the rows under it show where they hang.
			const below = Array.from({ length: childDepth }, (_, level) => guides[level] ?? false);
			if (ordered.length > 1 && depth > 0) below[depth - 1] = !lastSibling;
			walk(node.children, childDepth, node.entry.id, below);
		});
	};
	walk(props.roots, 0, undefined, []);
	const nodeById = new Map(rows.map(row => [row.node.entry.id, row.node]));
	const childOrder = new Map<TreeSelectorNode, TreeSelectorNode[]>();
	/** `node`'s children as rendered (the branch holding the current leaf first). */
	const orderedChildren = (node: TreeSelectorNode): TreeSelectorNode[] => {
		let ordered = childOrder.get(node);
		if (!ordered) childOrder.set(node, (ordered = activeFirst(node.children)));
		return ordered;
	};
	const branchPoints = new Set(
		rows.filter(row => row.parent !== undefined && row.siblings > 1).map(row => row.parent!),
	);
	const maxVisible = Math.max(
		1,
		Math.min(Math.max(5, Math.floor(props.terminalHeight / 2)), props.terminalHeight - 8),
	);

	const filter = signal<TreeFilterMode>(props.navigation?.filter ?? props.initialFilterMode ?? "default");
	const search = signal<LineState>(props.navigation?.search ?? { text: "", cursor: 0 });
	const pattern = computed(() => compileMenuRegex(search().text));
	const tokens = computed(() => search().text.toLowerCase().split(/\s+/).filter(Boolean));
	const editing = signal(false);
	let original = search();
	let vim: VimEditor | undefined;
	const labels = signal(new Map(rows.filter(row => row.node.label).map(row => [row.node.entry.id, row.node.label!])));
	const labelEditor = signal<{ entryId: string; line: LineState } | null>(null);

	const passes = (row: Row): boolean => {
		const node = row.node;
		const entry = node.entry;
		const message = messageOf(entry);
		if (message?.role === "assistant" && entry.id !== leafId) {
			const stopped = message.stopReason && message.stopReason !== "stop" && message.stopReason !== "toolUse";
			if (!joinTextContent(message.content).trim() && !stopped) return false;
		}
		const settings = SETTINGS_ENTRIES[entry.type] === true;
		switch (filter()) {
			case "user-only":
				if (!isUserRequestEntry(entry)) return false;
				break;
			case "no-tools":
				if (settings || message?.role === "toolResult") return false;
				break;
			case "labeled-only":
				if (!labels().has(entry.id)) return false;
				break;
			case "all":
				break;
			default:
				if (settings) return false;
		}
		if (!tokens().length) return true;
		const text = entrySearchText(entry, labels().get(entry.id));
		const regex = pattern();
		if (regex) return regex.regex?.test(text) ?? false;
		return tokens().every(token => fuzzyMatch(token, text).matches);
	};
	const collapsed = signal<ReadonlySet<string>>(new Set(props.navigation?.collapsed.filter(id => nodeById.has(id))));
	const visible = computed(() => {
		if (!collapsed().size) return rows.filter(passes);
		// Preorder guarantees a parent is visited before all its descendants.
		const hidden = new Set<string>();
		return rows.filter(row => {
			if (row.parent && (collapsed().has(row.parent) || hidden.has(row.parent))) {
				hidden.add(row.node.entry.id);
				return false;
			}
			return passes(row);
		});
	});

	/** The nearest visible row for `id`: itself, else its closest visible ancestor, else the first row. */
	const nearestVisible = (id: string | null): string | null => {
		const shown = new Set(visible().map(row => row.node.entry.id));
		for (let at: string | null | undefined = id; at; at = parentOf.get(at)) if (shown.has(at)) return at;
		return visible()[0]?.node.entry.id ?? null;
	};
	/** The selection the user made; shown as its nearest visible row. */
	const anchor = signal<string | null>(props.navigation?.selected ?? leafId ?? rows.at(-1)?.node.entry.id ?? null);
	const selected = computed(() => nearestVisible(anchor()));
	const keys = new MenuKeyReader();
	const help = signal(false);
	const helpLines = () => menuHelpLines(undefined, t("overlays.tree_selector.tree_navigation_help"));
	const request = signal<ScrollRequest | undefined>(undefined);
	const restored = props.navigation;
	const drafts = new Map(restored?.drafts);
	if (restored?.label && restored.label.entryId === selected()) labelEditor.set(restored.label);
	const initialTop = restored?.topId ? visible().findIndex(row => row.node.entry.id === restored.topId) : -1;
	const top = signal(initialTop >= 0 ? initialTop : undefined);
	const start = () => Math.max(0, Math.min(visible().length - maxVisible,
		top() ?? scrollWindow(visible().length, index(), maxVisible).start));
	const choose = (id: string | null) => {
		const from = start();
		anchor.set(id);
		top.set(scrollWindow(visible().length, index(), maxVisible, from).start);
	};
	const snapshot = (): TreeNavigation => ({
		selected: selected(), topId: visible()[start()]?.node.entry.id, collapsed: [...collapsed()],
		search: editing() ? original : search(), filter: filter(), label: labelEditor(), drafts: new Map(drafts),
	});
	onCleanup(() => props.onLeave?.(snapshot()));
	const fold = (direction: "left" | "right" | "toggle"): void => {
		const id = selected();
		if (!id) return;
		const hasChildren = !!nodeById.get(id)?.children.length;
		if (direction === "left" && (!hasChildren || collapsed().has(id))) {
			const parent = parentOf.get(id);
			if (parent && visible().some(row => row.node.entry.id === parent)) choose(parent);
			return;
		}
		if (!hasChildren || (direction === "right" && !collapsed().has(id))) return;
		const next = new Set(collapsed());
		if (!next.delete(id)) next.add(id);
		collapsed.set(next);
		choose(id);
	};
	const index = (): number => visible().findIndex(row => row.node.entry.id === selected());
	const selectAt = (at: number): void => {
		const row = visible()[at];
		if (row) choose(row.node.entry.id);
	};
	const move = (delta: number, wrap: boolean): void => {
		const total = visible().length;
		if (total === 0) return;
		let next = index() + delta;
		if (next < 0 || next >= total)
			next = wrap && Math.abs(delta) === 1 ? (next + total) % total : Math.max(0, Math.min(total - 1, next));
		selectAt(next);
	};
	const moveTurn = (direction: -1 | 1): void => {
		const shown = visible();
		for (let at = index() + direction; at >= 0 && at < shown.length; at += direction) {
			const role = messageOf(shown[at]!.node.entry)?.role;
			if (role === "user" || role === "assistant") return selectAt(at);
		}
	};
	/** Re-anchor on what shows after a filter or search change (an empty result keeps the anchor). */
	const settle = (): void => {
		if (visible().length > 0) choose(nearestVisible(anchor()));
	};
	const setFilter = (mode: TreeFilterMode): void => {
		filter.set(mode);
		settle();
	};
	const setSearch = (line: LineState): void => {
		search.set(line);
		settle();
	};
	const confirm = (summarize: boolean): void => {
		const id = selected();
		if (id) props.onSelect(id, { summarize });
	};
	const escape = (): void => {
		if (search().text) setSearch({ text: "", cursor: 0 });
		else props.onCancel();
	};
	const editLabel = (): void => {
		const id = selected();
		if (!id) return;
		const current = labels().get(id) ?? "";
		props.onVisit?.(snapshot(), `label:${id}`);
		labelEditor.set({ entryId: id, line: drafts.get(id) ?? { text: current, cursor: current.length } });
	};
	const cancelLabel = () => {
		const editor = labelEditor();
		if (!editor) return;
		drafts.set(editor.entryId, editor.line);
		props.onVisit?.(snapshot(), "");
		labelEditor.set(null);
	};
	const saveLabel = (): void => {
		const editor = labelEditor();
		if (!editor) return;
		if (editor.entryId !== selected()) return;
		drafts.delete(editor.entryId);
		props.onVisit?.(snapshot(), "");
		const value = editor.line.text.trim() || undefined;
		batch(() => {
			const next = new Map(labels());
			if (value) next.set(editor.entryId, value);
			else next.delete(editor.entryId);
			labels.set(next);
			labelEditor.set(null);
		});
		props.onLabelChange?.(editor.entryId, value);
	};
	const cycleFilter = (delta: 1 | -1): void => {
		const at = TREE_FILTER_MODES.indexOf(filter());
		setFilter(TREE_FILTER_MODES[(at + delta + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length]!);
	};

	/**
	 * Branch targets in rendered order: for every fork (siblings under one
	 * parent, or several roots), each branch's first visible row (its head, or
	 * its first visible descendant when the filter hides the head), keyed by
	 * every raw branch head that leads to it.
	 */
	const branchTargets = computed(() => {
		const shown = visible();
		const visibleIndex = new Map<string, number>();
		for (let at = 0; at < shown.length; at++) visibleIndex.set(shown[at]!.node.entry.id, at);
		// Rows are in pre-order: one bottom-up pass finds every node's first visible row.
		const firstVisible = new Map<string, TreeSelectorNode>();
		for (let at = rows.length - 1; at >= 0; at--) {
			const node = rows[at]!.node;
			let target = visibleIndex.has(node.entry.id) ? node : undefined;
			for (const child of target ? [] : orderedChildren(node)) {
				target = firstVisible.get(child.entry.id);
				if (target) break;
			}
			if (target) firstVisible.set(node.entry.id, target);
		}
		const byTarget = new Map<string, { heads: string[]; target: TreeSelectorNode }>();
		const addFork = (branches: readonly TreeSelectorNode[]): void => {
			if (branches.length < 2) return;
			for (const branch of branches) {
				const target = firstVisible.get(branch.entry.id);
				if (!target) continue;
				const existing = byTarget.get(target.entry.id);
				if (existing) existing.heads.push(branch.entry.id);
				else byTarget.set(target.entry.id, { heads: [branch.entry.id], target });
			}
		};
		addFork(activeFirst(props.roots));
		for (const row of rows) addFork(orderedChildren(row.node));
		const ordered = [...byTarget.values()].sort(
			(a, b) => visibleIndex.get(a.target.entry.id)! - visibleIndex.get(b.target.entry.id)!,
		);
		const indexByHead = new Map<string, number>();
		for (let at = 0; at < ordered.length; at++) for (const head of ordered[at]!.heads) indexByHead.set(head, at);
		return { targets: ordered.map(entry => entry.target.entry.id), indexByHead };
	});
	/** The head of the branch holding `id` at its nearest fork. */
	const branchHeadOf = (id: string): string | undefined => {
		let head = id;
		for (let parent = parentOf.get(head); parent !== undefined; parent = parentOf.get(head)) {
			const siblings = parent === null ? props.roots.length : (nodeById.get(parent)?.children.length ?? 0);
			if (siblings > 1) return head;
			if (parent === null) return undefined;
			head = parent;
		}
		return undefined;
	};
	/** Select the previous/next visible branch in rendered order, wrapping, across nested forks. */
	const moveBranch = (direction: -1 | 1): void => {
		const id = selected();
		if (!id) return;
		const { targets, indexByHead } = branchTargets();
		if (targets.length === 0) return;
		const head = branchHeadOf(id);
		const at = head === undefined ? -1 : (indexByHead.get(head) ?? -1);
		const next =
			at < 0 ? (direction > 0 ? 0 : targets.length - 1) : (at + direction + targets.length) % targets.length;
		choose(targets[next]!);
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const keybindings = getKeybindings();
		const editor = labelEditor();
		if (editor) {
			if (keybindings.matches(key, "tui.input.submit")) saveLabel();
			else if (matchesSelectCancel(key, keybindings) || key.id === "ctrl+c") cancelLabel();
			else {
				const next = editLine(editor.line, key);
				if (next) labelEditor.set({ ...editor, line: next });
			}
			return true;
		}
		const id = selectKeyId(key, keybindings);
		if (help() || (!editing() && key.text === "?")) {
			keys.reset();
			if (key.text === "?") help.set(!help());
			else if (matchesSelectCancel(key, keybindings) || id === "enter" || key.id === "ctrl+c") help.set(false);
			return true;
		}
		if (editing()) {
			if ((matchesSelectCancel(key, keybindings) && (!vim || vim.mode() === "normal")) || key.id === "ctrl+c") {
				setSearch(key.id === "ctrl+c" ? { text: "", cursor: 0 } : original);
				editing.set(false);
			} else if (key.id === "enter" || (!key.text && selectKeyId(key, keybindings) === "enter")) {
				if (!pattern()?.error) editing.set(false);
			} else if (!vim?.handle(key)) {
				const before = search();
				const next = editLine(before, key);
				if (next) {
					setSearch(next);
					vim?.edited(before);
				}
			}
			return true;
		}
		if (keybindings.matches(key, "tui.select.search")) {
			keys.reset();
			original = search();
			editing.set(true);
			if (props.vim) {
				vim = new VimEditor({
					text: () => search().text,
					cursor: () => search().cursor,
					set: (text, cursor) => {
						if (editing()) setSearch({ text: text.replace(/[\r\n]/g, ""), cursor });
					},
					history: new UndoHistory(),
				});
				vim.begin();
			}
			return true;
		}
		const motion = keys.read(key);
		if (motion === "pending") return true;
		if (motion) {
			switch (motion.kind) {
				case "scroll": {
					top.set(Math.max(0, Math.min(visible().length - maxVisible, start() + motion.delta)));
					const by = menuScrollBy(motion);
					if (by) request.set({ by, n: (request.peek()?.n ?? 0) + 1 });
					return true;
				}
				case "halfPage": move(motion.delta * Math.max(1, Math.floor(maxVisible / 2)), false); return true;
				case "boundary": selectAt(motion.edge === "first" ? 0 : visible().length - 1); return true;
				case "horizontal": fold(motion.delta < 0 ? "left" : "right"); return true;
				case "move": move(motion.delta, true); return true;
				case "context": cycleFilter(motion.delta); return true;
			}
		}
		switch (id) {
			case "up":
				move(-1, true);
				return true;
			case "down":
				move(1, true);
				return true;
			case "alt+up":
				moveTurn(-1);
				return true;
			case "alt+down":
				moveTurn(1);
				return true;
		}
		if (keybindings.matches(key, "app.tree.previousBranch")) {
			moveBranch(-1);
			return true;
		}
		if (keybindings.matches(key, "app.tree.nextBranch")) {
			moveBranch(1);
			return true;
		}
		if (keybindings.matches(key, "app.navigation.dismiss")) {
			escape();
			return true;
		}
		switch (id) {
			case "home":
				selectAt(0);
				return true;
			case "end":
				selectAt(visible().length - 1);
				return true;
			case "pageUp":
				move(-maxVisible, false);
				return true;
			case "pageDown":
				move(maxVisible, false);
				return true;
			case "left":
			case "shift+h":
				fold("left");
				return true;
			case "right":
			case "shift+l":
				fold("right");
				return true;
			case "space":
				fold("toggle");
				return true;
			case "shift+enter":
				confirm(true);
				return true;
			case "enter":
				// A bare LF is Shift+Enter on legacy terminals (iTerm2), as in the composer.
				confirm(key.raw === "\n");
				return true;
			case "ctrl+c":
				props.onCancel();
				return true;
			case "shift+tab":
				cycleFilter(-1);
				return true;
			case "tab":
				cycleFilter(1);
				return true;
		}
		const mode = FILTER_KEYS[key.id];
		if (mode) {
			setFilter(mode);
			return true;
		}
		if (key.id === "e") {
			editLabel();
			return true;
		}
		if (props.onToolAction && !key.text) {
			if (keybindings.matches(key, "app.tools.toggleVisibility")) return props.onToolAction("app.tools.toggleVisibility");
			if (keybindings.matches(key, "app.tools.expand")) return props.onToolAction("app.tools.expand");
		}
		return true;
	};

	const items = computed<TspPickerItem[]>(() =>
		rows.map(row => {
			const entry = row.node.entry;
			const message = messageOf(entry);
			let kind: TspPickerItem["node"] = "marker";
			let role: string | undefined;
			if (isUserRequestEntry(entry)) kind = "user";
			else if (message?.role === "assistant") kind = "assistant";
			else if (message?.role === "toolResult") [kind, role] = ["tool", `omp.tool.${message.toolName}`];
			else if (message?.role === "bashExecution") [kind, role] = ["tool", "omp.tool.bash"];
			else if (message?.role === "pythonExecution") [kind, role] = ["tool", "omp.tool.eval"];
			const label = labels().get(entry.id);
			return {
				id: entry.id,
				label: partsOf(entry).map(partSpan),
				depth: row.depth,
				node: kind,
				...(role ? { role } : {}),
				...(branchPoints.has(entry.id) || collapsed().has(entry.id) ? { open: !collapsed().has(entry.id) } : {}),
				...(label ? { badges: [{ text: rowText(label), tone: "warning" as const }] } : {}),
				...(activePath.has(entry.id) ? { dot: "accent" as const } : {}),
			};
		}),
	);
	const empty = (): TspText => {
		if (rows.length === 0) return [{ t: t("overlays.tree_selector.no_entries"), s: "muted" }];
		const query = search().text;
		return [{ s: "muted", t: query.length
			? t("overlays.tree_selector.search_no_matches_help", { query })
			: t("overlays.tree_selector.hidden_entries", { totalCount: String(rows.length), filterLabel: FILTER_LABELS[filter()] }) }];
	};
	const actions = (): TspPickerAction[] => help() ? [closeAction(t("tui.picker.close"))] :
		labelEditor()
			? [pickerAction("label-save", t("overlays.tree_selector.save_label"), confirmKbd(), { primary: true }), closeAction(t("overlays.tree_selector.back_keep_draft_title"))]
			: [
					pickerAction("switch", t("overlays.tree_selector.switch"), confirmKbd(), { primary: true }),
					pickerAction("summarize", t("overlays.tree_selector.summarize_switch"), ["shift", "enter"]),
					pickerAction("label", t("overlays.tree_selector.label_action"), "e"),
					pickerAction("expand", t("overlays.tree_selector.expand_collapse_action"), "space"),
					pickerAction("filter", t("overlays.tree_selector.next_filter"), ["tab"]),
					closeAction(),
				];
	const onAction = (act: string, value?: string): void => {
		if (help()) { help.set(false); return; }
		if (labelEditor()) {
			if (act === "label-save") saveLabel();
			else if (act === "close") cancelLabel();
			return;
		}
		if (editing() && act !== "clear") {
			if (act === "close") { setSearch(original); editing.set(false); }
			else if (act === "switch" && !pattern()?.error) editing.set(false);
			return;
		}
		switch (act) {
			case "tab": {
				const mode = TREE_FILTER_MODES.find(m => m === value);
				if (mode && mode !== filter()) setFilter(mode);
				return;
			}
			case "switch":
				return confirm(false);
			case "summarize":
				return confirm(true);
			case "label":
				return editLabel();
			case "expand":
				return fold("toggle");
			case "filter":
				return cycleFilter(1);
			case "close":
				return escape();
			case "clear":
				editing.set(false);
				return setSearch({ text: "", cursor: 0 });
		}
	};
	const term = (): TreeLookTerm => {
		const shown = visible();
		const lookRows: TreeLookRow[] = shown.map(row => {
			const id = row.node.entry.id;
			return {
				id,
				depth: row.depth,
				branch: row.siblings > 1,
				last: row.lastSibling,
				guides: row.guides,
				active: activePath.has(id),
				label: labels().get(id),
				collapsed: collapsed().has(id),
				parts: partsOf(row.node.entry),
			};
		});
		const editor = labelEditor();
		return {
			look: "omp.tree",
			entries: lookRows,
			field: search(),
			start: start(),
			help: help() ? helpLines() : undefined,
			maxRows: maxVisible,
			label: editor ? editor.line : undefined,
			filterLabel: filter() === "default" ? "" : ` ${FILTER_LABELS[filter()]}`,
			total: rows.length,
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={() => { displayLocale(); return t("overlays.tree_selector.session_tree_title_2"); }}
				scroll={request}
				subtitle={props.sessionName}
				icon="git-branch"
				noun="entries"
				size="lg"
				layout="tree"
				preview="side"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder={t("overlays.tree_selector.search_entries")}
				tabs={filterTabs}
				tab={filter}
				items={items}
				order={() => visible().map(row => row.node.entry.id)}
				selected={selected}
				current={leafId === null ? [] : [leafId]}
				total={rows.length}
				state={() => pattern()?.error ? "error" : "ready"}
				message={() => pattern()?.error ? "Invalid regex: " + pattern()?.error : undefined}
				empty={empty}
				focus={() => (help() || labelEditor() ? "preview" : "list")}
				actions={actions}
				term={term}
				onKey={onKey}
				onSelect={id => {
					if (!help() && !editing() && !labelEditor() && visible().some(row => row.node.entry.id === id)) choose(id);
				}}
				onActivate={id => {
					if (help() || editing() || labelEditor() || !visible().some(row => row.node.entry.id === id)) return;
					choose(id);
					confirm(false);
				}}
				onAction={(act, event) => onAction(act, event.value)}
			>
				{preview}
			</picker>
		</col>
	);

	/** The selected entry (its kind, label and content), or the label editor while open (a reactive child). */
	function preview(): JSXNode {
		if (help()) return <text text={helpLines().join("\n")} wrap="word" />;
		const editor = labelEditor();
		if (editor)
			return [
				<text text={t("overlays.tree_selector.label_title")} role="omp.picker.title" />,
				<text spans={[{ t: t("overlays.tree_selector.empty_to_remove"), s: "muted" }]} />,
				<input text={editor.line.text} cursor={editor.line.cursor} prompt="> " sendable={false} />,
			];
		const id = selected();
		const row = rows.find(r => r.node.entry.id === id);
		if (!row) return null;
		const entry = row.node.entry;
		const label = labels().get(entry.id);
		const parts = partsOf(entry)
			.map(part => rowText(part.t))
			.join("");
		const out: JSXNode[] = [];
		if (entry.type === "message" || entry.type === "custom_message") {
			// What `/copy` would take of the entry, shown as the transcript shows it.
			const target: Target = {
				turnId: entry.id,
				isUserTurn: isUserRequestEntry(entry),
				entries: [entry as TranscriptEntryLike],
			};
			const copy = targetCopy(target, collectBlocks(target));
			out.push(
				<text text={rowText(`${copy.label[0]!.toUpperCase()}${copy.label.slice(1)}`)} role="omp.picker.title" />,
			);
			if (label) out.push(<text spans={[{ t: rowText(label), s: "warning" }]} />);
			out.push(turnPreview(target, copy.content || parts));
		} else {
			out.push(<text text={parts} role="omp.picker.title" />);
			if (label) out.push(<text spans={[{ t: rowText(label), s: "warning" }]} />);
		}
		return out;
	}
}
