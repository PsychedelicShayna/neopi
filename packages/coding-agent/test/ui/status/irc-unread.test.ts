import { describe, expect, it } from "bun:test";
import { nativeWidget, paintedWidget, theme, type WidgetContext } from "./widget-render";
import { STATUS_LINE_PRESETS } from "../../../src/modes/view-model/status-line/presets";
import {
	CUSTOM_STATUS_LINE_DEFAULTS,
	IRC_UNREAD_SEGMENT_IDS,
	isStatusLineSegmentId,
	type StatusLineSegmentId,
} from "../../../src/config/status-line-schema";
import { formatIrcUnread } from "../../../src/ui/status/segments";
import type { IrcUnreadStatus, StatusLineSegmentOptions } from "../../../src/modes/view-model/status-line/types";

function context(ircUnread: IrcUnreadStatus | null, options: StatusLineSegmentOptions = {}): WidgetContext {
	return { ircUnread, options } as WidgetContext;
}

function ansiText(id: StatusLineSegmentId, ctx: WidgetContext): string | undefined {
	const rendered = paintedWidget(id, ctx);
	return rendered.visible ? Bun.stripANSI(rendered.content) : undefined;
}

function nativeText(id: StatusLineSegmentId, ctx: WidgetContext): string | undefined {
	return nativeWidget(id, ctx)
		?.spans.map(part => part.t)
		.join("");
}

describe("IRC unread number forms", () => {
	it("formats decimal, thousands and hexadecimal counts", () => {
		const counts = [0, 300, 999, 1000, 1340, 65535];
		expect(counts.map(count => formatIrcUnread(count, "n"))).toEqual(["0", "300", "999", "1000", "1340", "65535"]);
		expect(counts.map(count => formatIrcUnread(count, "k1"))).toEqual(["0.0", "0.3", "1.0", "1.0", "1.3", "65.5"]);
		expect(counts.map(count => formatIrcUnread(count, "k2"))).toEqual([
			"0.00",
			"0.30",
			"1.00",
			"1.00",
			"1.34",
			"65.54",
		]);
		expect(counts.map(count => formatIrcUnread(count, "hex"))).toEqual(["0", "12C", "3E7", "3E8", "53C", "FFFF"]);
	});
});

describe("IRC unread segments", () => {
	it("shows each default template identically in the ANSI and native views", () => {
		const expected: [number, string, string, string][] = [
			[300, "300", "0.3k", "0x12C"],
			[999, "999", "1.0k", "0x3E7"],
			[1000, "1000", "1.0k", "0x3E8"],
			[1340, "1340", "1.3k", "0x53C"],
			[65535, "65535", "65.5k", "0xFFFF"],
		];
		for (const [count, decimal, thousands, hex] of expected) {
			const ctx = context({ count, fresh: false });
			expect(IRC_UNREAD_SEGMENT_IDS.map(id => ansiText(id, ctx))).toEqual([decimal, thousands, hex]);
			expect(IRC_UNREAD_SEGMENT_IDS.map(id => nativeText(id, ctx))).toEqual([decimal, thousands, hex]);
		}
	});

	it("keeps the text typed around any placeholder, and restores the default for a blank template", () => {
		const status = { count: 300, fresh: false };
		const bare = context(status, { ircUnread: { templates: { irc_unread_hex: "{hex}" } } });
		expect(ansiText("irc_unread_hex", bare)).toBe("12C");
		expect(nativeText("irc_unread_hex", bare)).toBe("12C");

		const mixed = context(
			{ count: 1340, fresh: false },
			{ ircUnread: { templates: { irc_unread: "irc {n} ~{k2}k {{{hex}}} {other}" } } },
		);
		expect(ansiText("irc_unread", mixed)).toBe("irc 1340 ~1.34k {53C} {other}");
		expect(nativeText("irc_unread", mixed)).toBe("irc 1340 ~1.34k {53C} {other}");

		const blank = context(status, { ircUnread: { templates: { irc_unread_hex: "   " } } });
		expect(ansiText("irc_unread_hex", blank)).toBe("0x12C");
	});

	it("draws in the unread colour only while traffic is new since IRC was last opened", () => {
		const accent = theme.fgSgr("accent");
		const muted = theme.fgSgr("muted");
		expect(accent).not.toBe(muted);
		for (const id of IRC_UNREAD_SEGMENT_IDS) {
			const fresh = context({ count: 300, fresh: true });
			expect(paintedWidget(id, fresh).content.startsWith(accent)).toBe(true);
			expect(nativeWidget(id, fresh)?.spans.map(part => part.s)).toEqual(["accent"]);

			const seen = context({ count: 300, fresh: false });
			expect(paintedWidget(id, seen).content.startsWith(muted)).toBe(true);
			expect(paintedWidget(id, seen).content).not.toContain(accent);
			expect(nativeWidget(id, seen)?.spans.map(part => part.s)).toEqual(["muted"]);
		}
	});

	it("hides with nothing unviewed, and without a host that counts", () => {
		for (const id of IRC_UNREAD_SEGMENT_IDS) {
			for (const ctx of [context({ count: 0, fresh: true }), context(null), {} as WidgetContext]) {
				expect(paintedWidget(id, ctx)).toEqual({ content: "", visible: false });
				expect(nativeWidget(id, ctx)).toBeNull();
			}
		}
	});

	it("is accepted in custom layouts and absent from every preset", () => {
		for (const id of IRC_UNREAD_SEGMENT_IDS) {
			expect(isStatusLineSegmentId(id)).toBe(true);
			expect([...CUSTOM_STATUS_LINE_DEFAULTS.left, ...CUSTOM_STATUS_LINE_DEFAULTS.right]).not.toContain(id);
			for (const preset of Object.values(STATUS_LINE_PRESETS)) {
				expect([...preset.leftSegments, ...preset.rightSegments]).not.toContain(id);
			}
		}
	});
});
