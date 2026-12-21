/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The tool-approval prompt: the call (its first prompt line as title, the
 * rest as scrolling details, command segments tinted by whether a rule
 * allowed them), the choices (remember across sessions, per-grant scopes,
 * once, for the session, deny), and Deny/Approve buttons; `Details` swaps in
 * the full prompt when there is one.
 *
 * Approval keys and clicks wait {@link APPROVE_ARM_MS} after opening so an
 * input already in flight cannot grant permission. Deny acts immediately. With a draft
 * host, typing edits the composer draft; submitting it steers and denies the
 * call. An explicit Deny leaves the draft in place.
 */
import {
	type Accessor,
	type JSXNode,
	type KeyEvent,
	type PasteEvent,
	onCleanup,
	type ScrollRequest,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { provenanceColor, uiProvenance, uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { APPROVE_ARM_MS } from "../../../modes/view-model/overlays/approval-dialog";
import "../../styles/panels/approval-dialog";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import {
	appApproveKeys,
	appToolsExpandKeys,
	matchesAnyKey,
	appInterruptKeys,
	matchesAppInterrupt,
	selectKeyId,
} from "../../../config/keybindings/matchers";
import { kbdOf } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";
import { ActionButton } from "./common";

/** A scope a grant choice approves (this session, or always once remembered). */
export interface ApprovalGrant {
	readonly label: string;
	readonly alwaysLabel: string;
}

/** What the user chose to approve. */
export type ApprovalChoice =
	| { readonly kind: "once" }
	| { readonly kind: "session" }
	| { readonly kind: "grant"; readonly index: number; readonly remember: boolean };

export interface ApprovalDialogOptions {
	/** The whole call, shown by Details. */
	readonly fullPrompt?: string;
	readonly grants?: readonly ApprovalGrant[];
	/** Approve every call of this kind for the session. */
	readonly session?: { readonly label: string };
	/** The composer draft typing goes to (deny and steer). */
	readonly draft?: {
		readonly hasDraft: Accessor<boolean>;
		handleInput(key: KeyEvent): void;
		handlePaste(paste: PasteEvent): void;
	};
	/** Deny after this many ms without input (every key restarts the countdown). */
	readonly timeout?: number;
	/** The countdown ran out; the dialog denies right after. */
	onTimeout?(): void;
	/** The countdown started (the dialog opened with a timeout). */
	onTimeoutStart?(): void;
	/** Input restarted the countdown. */
	onTimeoutReset?(): void;
	/** Clock (ms), for the arming delay. */
	readonly now?: () => number;
}

export interface ApprovalDialogProps {
	readonly prompt: string;
	readonly options?: ApprovalDialogOptions;
	onApprove(choice: ApprovalChoice): void;
	/** Deny without sending or clearing the draft. */
	onDeny(): void;
}

/** Prompt lines as shown: escapes stripped, tabs expanded, trailing blank lines dropped. */
function promptLines(text: string): string[] {
	const lines = replaceTabs(stripEscapes(text)).split("\n");
	while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
	return lines;
}

const ALLOWED_SEGMENT_RE = /^(\s*)✓(\s+)(.+)(\s+\((?:allowed: .*|\d+ allowed segments?)\))$/u;
const PROMPTED_SEGMENT_RE = /^(\s*)\?(\s+)(.+)(\s+\((?:requires approval|prompt: .*|critical pattern)\))$/u;

/**
 * Indexes `[start, end)` of compound bash segment rows: the indented rows right after the first
 * `Command:` row, when that row is bare. Lines elsewhere (a multi-line command, code, file
 * content) are never styled as covered or prompted, however they read.
 */
function segmentRowRange(details: readonly string[]): readonly [number, number] {
	const label = details.findIndex(line => line.startsWith("Command:"));
	if (label < 0 || details[label] !== "Command:") return [0, 0];
	let end = label + 1;
	while (end < details.length && details[end]!.startsWith("  ")) end++;
	return [label + 1, end];
}

/** Only the approval formatter's segment rows carry a rule verdict. */
function approvalDetails(lines: readonly string[]) {
	const [start, end] = segmentRowRange(lines);
	let prompted = -1;
	const rows = lines.map((text, index) => {
		if (index < start || index >= end) return { text };
		const allowed = ALLOWED_SEGMENT_RE.exec(text);
		const match = allowed ?? PROMPTED_SEGMENT_RE.exec(text);
		if (!match) return { text };
		const [, indent, space, command, suffix] = match;
		const spans: TspSpan[] = [{ t: indent! }, { s: allowed ? "success" : "warning", t: allowed ? "✓" : "?" }, { t: space! }];
		if (allowed) spans.push({ s: "dim", t: command! + suffix! });
		else {
			if (prompted < 0) prompted = index;
			spans.push({ s: "accent strong", t: command! }, { s: "warning", t: suffix! });
		}
		return { spans };
	});
	return { rows, prompted };
}

/** Details rows shown before they scroll. */
const DETAIL_ROWS = 8;

export function ApprovalDialog(props: ApprovalDialogProps): JSXNode {
	const options = props.options ?? {};
	const now = options.now ?? Date.now;
	const openedAt = now();
	const summary = promptLines(props.prompt);
	const title = summary[0] ?? "";
	const denyKey = appInterruptKeys()[0];
	const expandKey = appToolsExpandKeys()[0]!;
	const compact = approvalDetails(summary.slice(1));
	const full = options.fullPrompt === undefined ? undefined : approvalDetails(promptLines(options.fullPrompt).slice(1));
	const grants = options.grants ?? [];
	const expanded = signal(false);
	const remember = signal(false);
	const scroll = signal<ScrollRequest>({ by: "start", n: 0 });
	const ids = [
		...(grants.length > 0 ? ["remember"] : []),
		...grants.map((_, i) => `grant${i}`),
		"once",
		...(options.session ? ["session"] : []),
		"deny",
	];
	const selected = signal("once");
	const drafting = () => options.draft?.hasDraft() ?? false;
	const current = () => (drafting() ? "deny" : selected());
	const onceLabel = t(grants.length > 0 ? "tui.approval.approve_once" : "tui.approval.approve");
	const labelOf = (id: string): string => {
		if (id === "remember") return `${remember() ? "☑" : "☐"} ${t("tui.approval.remember")}`;
		if (id.startsWith("grant")) {
			const grant = grants[Number(id.slice(5))]!;
			return remember() ? grant.alwaysLabel : grant.label;
		}
		if (id === "once") return onceLabel;
		if (id === "session") return options.session!.label;
		return t("tui.approval.deny");
	};
	const armed = () => now() - openedAt >= APPROVE_ARM_MS;
	const choose = (id: string) => {
		if (!ids.includes(id)) return;
		if (id === "remember") remember.set(!untrack(remember));
		else if (id === "deny") props.onDeny();
		else if (!armed()) return;
		else if (id === "once") props.onApprove({ kind: "once" });
		else if (id === "session") props.onApprove({ kind: "session" });
		else props.onApprove({ kind: "grant", index: Number(id.slice(5)), remember: untrack(remember) });
	};
	const move = (delta: number) => {
		const at = ids.indexOf(untrack(selected));
		selected.set(ids[(at + delta + ids.length) % ids.length]!);
	};
	/** First details row the terminal shows (it clamps to the details). */
	const openingOffset = Math.max(0, compact.prompted - DETAIL_ROWS + 1);
	const offset = signal(openingOffset);
	const scrollBy = (by: ScrollRequest["by"]) => {
		scroll.set({ by, n: untrack(scroll).n + 1 });
		const page = DETAIL_ROWS - 1;
		offset.set(
			Math.max(0, Math.min(untrack(offset) + (by === "page-down" ? page : -page), details().length - DETAIL_ROWS)),
		);
	};
	const toggle = () => {
		if (!full) return;
		expanded.set(!untrack(expanded));
		offset.set(expanded() ? 0 : openingOffset);
	};
	const details = () => (expanded() && full ? full : compact).rows;
	// The countdown: restarted by every key, it denies when it runs out.
	const timeout = options.timeout !== undefined && options.timeout > 0 ? options.timeout : undefined;
	let timer: Timer | undefined;
	const startCountdown = (): void => {
		if (timeout === undefined) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			options.onTimeout?.();
			props.onDeny();
		}, timeout);
	};
	const resetCountdown = () => {
		if (timeout === undefined) return;
		startCountdown();
		options.onTimeoutReset?.();
	};
	if (timeout !== undefined) {
		options.onTimeoutStart?.();
		startCountdown();
		onCleanup(() => clearTimeout(timer));
	}
	return (
		<col
			role="omp.editor.ask.approval"
			gap="md"
			term={() => ({
				title: `${title}${uiProvenanceSuffix("features", "approval-dialog", true)}${options.timeout !== undefined ? ` (${Math.round(options.timeout / 1000)}s)` : ""}`,
				drafting: drafting(),
				draftHost: options.draft !== undefined,
				expandable: full !== undefined,
				expanded: expanded(),
				offset: offset(),
			})}
			onKey={key => {
				if (key.kind === "release") return false;
				resetCountdown();
				if (matchesAnyKey(key, appApproveKeys())) {
					if (key.kind === "press") choose("once");
					return true;
				}
				if (matchesAnyKey(key, appToolsExpandKeys())) {
					if (!full) return false;
					toggle();
					return true;
				}
				const draft = options.draft;
				const editing = draft?.hasDraft();
				const bindings = getKeybindings();
				if (matchesAppInterrupt(key)) {
					props.onDeny();
					return true;
				}
				if (draft && editing) {
					draft.handleInput(key);
					return true;
				}
				switch (selectKeyId(key)) {
					case "up":
						move(-1);
						return true;
					case "down":
						move(1);
						return true;
					case "pageUp":
						scrollBy("page-up");
						return true;
					case "pageDown":
						scrollBy("page-down");
						return true;
					case "enter":
						if (key.kind === "press") choose(untrack(selected));
						return true;
				}
				if (draft && !bindings.matches(key, "tui.input.submit")) {
					draft.handleInput(key);
					return true;
				}
				return false;
			}}
			onPaste={paste => {
				if (!options.draft) return false;
				resetCountdown();
				options.draft.handlePaste(paste);
				return true;
			}}
			onAction={act => {
				if (act === "approve") {
					choose("once");
				} else if (act === "deny") props.onDeny();
				else if (act === "expand" && full) {
					resetCountdown();
					toggle();
				}
			}}
		>
			<text key="title" role="omp.approval.title" spans={[
				{ s: "accent", t: title },
				{ s: provenanceColor(uiProvenance("features", "approval-dialog")), t: uiProvenanceSuffix("features", "approval-dialog") },
			]} />
			{() =>
				details().length > 0 && (
					<list key="details-scroll" max={{ lines: DETAIL_ROWS }}>
						<col key="details" role="omp.approval.details" scroll={scroll}>
							{() => {
								const cut = !(expanded() && full);
								return details().map((line, i) => {
									const reveal = cut && openingOffset > 0 && i === compact.prompted ? "nearest" : undefined;
									return <text key={String(i)} {...line} reveal={reveal} truncate={cut ? "end" : undefined} />;
								});
							}}
						</col>
					</list>
				)
			}
			<list key="choices" role="omp.approval.choices" selected={current} onSelect={choose} onActivate={choose}>
				{ids.map(id => (
					<item
						key={id}
						role="omp.approval.choice"
						tone={id === "deny" ? "error" : "accent"}
						label={() => labelOf(id)}
					/>
				))}
			</list>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				{options.timeout !== undefined && <elapsed format="short" age={-options.timeout} />}
				<spacer grow={1} />
				{full && (
					<ActionButton
						id="expand"
						label={() => t(expanded() ? "tui.approval.less" : "tui.approval.details")}
						title={() => `${t(expanded() ? "tui.approval.summarize_call" : "tui.approval.show_details")}  ${keyTitle(expandKey)}`}
						keys={kbdOf(expandKey)}
					/>
				)}
				<ActionButton
					id="deny"
					label={t("tui.approval.deny")}
					title={`${t("tui.approval.deny_call")}${denyKey ? `  ${keyTitle(denyKey)}` : ""}`}
					tone="error"
					keys={denyKey ? kbdOf(denyKey) : []}
				/>
				<ActionButton
					id="approve"
					label={onceLabel}
					title={`${t("tui.approval.approve_call")}  ${keyTitle(appApproveKeys()[0]!)}`}
					tone="accent"
					keys={kbdOf(appApproveKeys()[0] ?? "ctrl+enter")}
				/>
			</row>
		</col>
	);
}
