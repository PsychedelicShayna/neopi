import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { truncateToWidth } from "../../../utils/text-width";
import {
	isIrcUnreadSegmentId,
	isStatusLineSegmentId,
	parseUsageBarSegmentId,
	type IrcUnreadSegmentId,
	type StatusLineSegmentId,
} from "../../../config/status-line-schema";

export const DEFAULT_LIVE_METER_TEMPLATE = "Mic {mic}  Out {output}";
export const DEFAULT_IRC_UNREAD_TEMPLATES: Record<IrcUnreadSegmentId, string> = {
	irc_unread: "{n}",
	irc_unread_k: "{k1}k",
	irc_unread_hex: "0x{hex}",
};
export const DEFAULT_USAGE_BAR_TEMPLATE = "{label} {percent} {age}";
/** Templates are status-bar text; cap the source's terminal width without splitting Unicode. */
export const USAGE_BAR_TEMPLATE_MAX_LENGTH = 80;

/** Bound safe single-line editor text while preserving spaces needed for typing. */
export function limitUsageBarTemplate(template: string): string {
	return truncateToWidth(sanitizeDisplaySingleLine(template), USAGE_BAR_TEMPLATE_MAX_LENGTH, "");
}

/** What applying the editor writes: the status-line widgets, their usage templates, and the composer. */
export interface StatusLineLayout {
	composerShape: string;
	leftSegments: StatusLineSegmentId[];
	rightSegments: StatusLineSegmentId[];
	/** Usage-bar templates that differ from the default, keyed by segment id. */
	usageTemplates: Record<string, string>;
}

/** One widget in the editor's stable list; disabled widgets keep their place. */
export interface StatusLineWidgetRow {
	id: StatusLineSegmentId;
	enabled: boolean;
}

export type StatusLineEditorFocus = "list" | "template" | "search";

/**
 * The editor's unapplied state, autosaved after every change and restored on
 * reopen. `base` is the active layout the draft was last reconciled with: a
 * draft that still equals its base holds no edits and follows later changes
 * to the active layout, while a draft with edits is kept until it is applied
 * or explicitly reset.
 */
export interface StatusLineEditorDraft {
	version: 1;
	base: StatusLineLayout;
	composerShape: string;
	left: StatusLineWidgetRow[];
	right: StatusLineWidgetRow[];
	usageTemplates: Record<string, string>;
	/** Selected row: `composer`, `reset`, or a widget id. */
	selected: string;
	/** First visible list line. */
	top: number;
	focus: StatusLineEditorFocus;
	query: string;
}

/** Persistence and live preview belong to the host, never to the overlay. */
export interface StatusLineConfigCallbacks {
	/** The layout currently in effect. */
	active: () => StatusLineLayout;
	/** Draft persisted by an earlier editor session, already validated. */
	draft?: StatusLineEditorDraft;
	/** Capture each snapshot synchronously; the host coalesces disk writes and preserves it on rejection. */
	saveDraft: (draft: StatusLineEditorDraft) => Promise<void>;
	/** Persist `layout` as the active configuration. */
	apply: (layout: StatusLineLayout) => Promise<void>;
	/** Show `layout` live; undefined restores the active configuration. */
	preview: (layout: StatusLineLayout | undefined) => void;
	close: () => void;
	requestRender: () => void;
	notify: (message: string) => void;
	usageReports?: readonly UsageReport[];
	renderPreview?: (shape: string, width: number) => readonly string[];
}

const COMPOSER_ROW = "composer";

function sameIds(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameTemplates(a: Record<string, string>, b: Record<string, string>): boolean {
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}

export function sameStatusLineLayout(a: StatusLineLayout, b: StatusLineLayout): boolean {
	return (
		a.composerShape === b.composerShape &&
		sameIds(a.leftSegments, b.leftSegments) &&
		sameIds(a.rightSegments, b.rightSegments) &&
		sameTemplates(a.usageTemplates, b.usageTemplates)
	);
}

function defaultWidgetTemplate(id: string): string | undefined {
	if (id === "live_meter") return DEFAULT_LIVE_METER_TEMPLATE;
	if (isIrcUnreadSegmentId(id)) return DEFAULT_IRC_UNREAD_TEMPLATES[id];
	return parseUsageBarSegmentId(id) ? DEFAULT_USAGE_BAR_TEMPLATE : undefined;
}

/** Keep only templates that differ from the widget default. */
function normalizeTemplates(value: unknown): Record<string, string> {
	const templates: Record<string, string> = {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) return templates;
	for (const [id, template] of Object.entries(value)) {
		const defaultTemplate = defaultWidgetTemplate(id);
		if (!defaultTemplate || typeof template !== "string") continue;
		const text = limitUsageBarTemplate(template);
		if (text.trim() && text !== defaultTemplate) templates[id] = text;
	}
	return templates;
}

function normalizeIds(value: unknown): StatusLineSegmentId[] {
	if (!Array.isArray(value)) return [];
	const ids = new Set<StatusLineSegmentId>();
	for (const id of value) if (typeof id === "string" && isStatusLineSegmentId(id)) ids.add(id);
	return [...ids];
}

function normalizeLayout(value: unknown): StatusLineLayout | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (
		typeof record.composerShape !== "string" ||
		!Array.isArray(record.leftSegments) ||
		!Array.isArray(record.rightSegments)
	) {
		return undefined;
	}
	const leftSegments = normalizeIds(record.leftSegments);
	const left = new Set(leftSegments);
	return {
		composerShape: record.composerShape,
		leftSegments,
		rightSegments: normalizeIds(record.rightSegments).filter(id => !left.has(id)),
		usageTemplates: normalizeTemplates(record.usageTemplates),
	};
}

function normalizeRows(value: unknown, seen: Set<string>): StatusLineWidgetRow[] {
	if (!Array.isArray(value)) return [];
	const rows: StatusLineWidgetRow[] = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null) continue;
		const { id, enabled } = entry as Record<string, unknown>;
		if (typeof id !== "string" || !isStatusLineSegmentId(id) || seen.has(id)) continue;
		seen.add(id);
		rows.push({ id, enabled: enabled === true });
	}
	return rows;
}

/**
 * Validate a persisted draft. Unknown widgets, duplicate rows and malformed
 * templates are dropped; anything without a usable layout is rejected, so a
 * damaged file never replaces the active layout.
 */
export function parseStatusLineEditorDraft(value: unknown): StatusLineEditorDraft | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (
		record.version !== 1 ||
		typeof record.composerShape !== "string" ||
		!Array.isArray(record.left) ||
		!Array.isArray(record.right)
	) {
		return undefined;
	}
	const base = normalizeLayout(record.base);
	if (!base) return undefined;
	const seen = new Set<string>();
	const left = normalizeRows(record.left, seen);
	const right = normalizeRows(record.right, seen);
	const focus = record.focus === "template" || record.focus === "search" ? record.focus : "list";
	return {
		version: 1,
		base,
		composerShape: record.composerShape,
		left,
		right,
		usageTemplates: normalizeTemplates(record.usageTemplates),
		selected: typeof record.selected === "string" ? record.selected : COMPOSER_ROW,
		top: typeof record.top === "number" && Number.isInteger(record.top) && record.top > 0 ? record.top : 0,
		focus,
		query: typeof record.query === "string" ? sanitizeDisplaySingleLine(record.query) : "",
	};
}
