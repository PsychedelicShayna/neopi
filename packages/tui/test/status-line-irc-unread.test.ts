import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { TspProps } from "@oh-my-pi/pi-wire";
import type { NativeChild, NativeNode } from "../src/native/node";
import { setNativeRendering } from "../src/native/state";
import { StatusLineConfigOverlayComponent, type StatusLineLayout } from "../src/overlays/status-line-config";
import { STATUS_LINE_PRESETS } from "../src/status-line/presets";
import {
	CUSTOM_STATUS_LINE_DEFAULTS,
	IRC_UNREAD_SEGMENT_IDS,
	isStatusLineSegmentId,
	type StatusLineSegmentId,
} from "../src/status-line/schema";
import { describeSegment, formatIrcUnread, renderSegment, type SegmentContext } from "../src/status-line/segments";
import { createStartupStatusLine } from "../src/status-line/startup";
import type { IrcUnreadStatus, StatusLineSegmentOptions, StatusLineSettings } from "../src/status-line/types";
import { initTheme, theme } from "../src/theme";

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	setNativeRendering(false);
});

function context(ircUnread: IrcUnreadStatus | null, options: StatusLineSegmentOptions = {}): SegmentContext {
	return { ircUnread, options } as SegmentContext;
}

function ansiText(id: StatusLineSegmentId, ctx: SegmentContext): string | undefined {
	const rendered = renderSegment(id, ctx);
	return rendered.visible ? Bun.stripANSI(rendered.content) : undefined;
}

function nativeText(id: StatusLineSegmentId, ctx: SegmentContext): string | undefined {
	return describeSegment(id, ctx)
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
		const accent = theme.getFgAnsi("accent");
		const muted = theme.getFgAnsi("muted");
		expect(accent).not.toBe(muted);
		for (const id of IRC_UNREAD_SEGMENT_IDS) {
			const fresh = context({ count: 300, fresh: true });
			expect(renderSegment(id, fresh).content.startsWith(accent)).toBe(true);
			expect(describeSegment(id, fresh)?.spans.map(part => part.s)).toEqual(["accent"]);

			const seen = context({ count: 300, fresh: false });
			expect(renderSegment(id, seen).content.startsWith(muted)).toBe(true);
			expect(renderSegment(id, seen).content).not.toContain(accent);
			expect(describeSegment(id, seen)?.spans.map(part => part.s)).toEqual(["muted"]);
		}
	});

	it("hides with nothing unviewed, and without a host that counts", () => {
		for (const id of IRC_UNREAD_SEGMENT_IDS) {
			for (const ctx of [context({ count: 0, fresh: true }), context(null), {} as SegmentContext]) {
				expect(renderSegment(id, ctx)).toEqual({ content: "", visible: false });
				expect(describeSegment(id, ctx)).toBeNull();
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

function statusLine(rightSegments: StatusLineSegmentId[]) {
	return createStartupStatusLine({
		settings: { preset: "custom", leftSegments: [], rightSegments, separator: "none" },
		gitEnabled: false,
		autoThinking: false,
		fastMode: false,
		usingSubscription: false,
		autoCompactEnabled: false,
		compactionBoundaries: null,
	});
}

function isNode(child: NativeChild | undefined): child is NativeNode {
	return child !== undefined && "k" in child;
}

describe("status line IRC unread source", () => {
	it("repaints the bar with the host's new count and colour", () => {
		const line = statusLine(["irc_unread_hex"]);
		try {
			let status: IrcUnreadStatus = { count: 300, fresh: true };
			line.setIrcUnreadSource({ track() {}, read: () => status });
			const first = line.getTopBorder(120).content;
			expect(Bun.stripANSI(first)).toContain("0x12C");
			expect(first).toContain(`${theme.getFgAnsi("accent")}0x12C`);

			status = { count: 301, fresh: false };
			expect(line.ircUnreadChanged()).toBe(true);
			const second = line.getTopBorder(120).content;
			expect(Bun.stripANSI(second)).toContain("0x12D");
			expect(second).toContain(`${theme.getFgAnsi("muted")}0x12D`);
			// Nothing shown moved: no repaint is asked for.
			expect(line.ircUnreadChanged()).toBe(false);
		} finally {
			line.dispose();
		}
	});

	it("describes the count among the native composer facts", () => {
		setNativeRendering(true);
		const line = statusLine(["irc_unread_k"]);
		try {
			line.setIrcUnreadSource({ track() {}, read: () => ({ count: 1340, fresh: true }) });
			const extras = line.describeComposerFacts().extras;
			const fact = (extras.c ?? []).filter(isNode).find(child => child.key === "irc_unread_k");
			expect((fact?.p as TspProps<"seg"> | undefined)?.spans).toEqual([{ t: "1.3k", s: "accent" }]);
		} finally {
			line.dispose();
		}
	});

	it("has the host count only while the layout, a preview included, shows the number", () => {
		const line = statusLine(["time"]);
		try {
			const tracking: boolean[] = [];
			let reads = 0;
			line.setIrcUnreadSource({
				track: enabled => tracking.push(enabled),
				read: () => {
					reads++;
					return { count: 300, fresh: true };
				},
			});
			expect(Bun.stripANSI(line.getTopBorder(120).content)).not.toContain("300");
			expect(line.ircUnreadChanged()).toBe(false);
			expect(tracking).toEqual([]);
			expect(reads).toBe(0);

			const custom: StatusLineSettings = { preset: "custom", leftSegments: [], separator: "none" };
			line.updateSettings({ ...custom, rightSegments: ["time", "irc_unread"] });
			expect(tracking).toEqual([true]);
			expect(Bun.stripANSI(line.getTopBorder(120).content)).toContain("300");
			line.updateSettings({ ...custom, rightSegments: ["irc_unread_hex"] });
			expect(tracking).toEqual([true]);

			line.updateSettings({ ...custom, rightSegments: ["time"] });
			expect(tracking).toEqual([true, false]);
			expect(Bun.stripANSI(line.getTopBorder(120).content)).not.toContain("300");
		} finally {
			line.dispose();
		}
	});

	it("keeps applied tracking through a preview that hides the last widget, and stops it on committed removal", () => {
		const line = statusLine(["irc_unread"]);
		try {
			const tracking: boolean[] = [];
			line.setIrcUnreadSource({
				track: enabled => tracking.push(enabled),
				read: () => ({ count: 300, fresh: true }),
			});
			expect(tracking).toEqual([true]);

			const custom: StatusLineSettings = { preset: "custom", leftSegments: [], separator: "none" };
			// Preview hiding the segment must not tell the source to discard its count/fresh flag.
			line.updateSettings({ ...custom, rightSegments: ["time"] }, true);
			expect(tracking).toEqual([true]);
			expect(Bun.stripANSI(line.getTopBorder(120).content)).not.toContain("300");

			// Cancelling restores the applied layout without a stop/start cycle.
			line.updateSettings({ ...custom, rightSegments: ["irc_unread"] });
			expect(tracking).toEqual([true]);
			expect(Bun.stripANSI(line.getTopBorder(120).content)).toContain("300");

			// A committed removal still stops tracking.
			line.updateSettings({ ...custom, rightSegments: ["time"] });
			expect(tracking).toEqual([true, false]);
		} finally {
			line.dispose();
		}
	});

	it("holds tracking while a save publishes a provisional removal, until the save settles", () => {
		const line = statusLine(["irc_unread"]);
		try {
			const tracking: boolean[] = [];
			line.setIrcUnreadSource({
				track: enabled => tracking.push(enabled),
				read: () => ({ count: 300, fresh: true }),
			});
			expect(tracking).toEqual([true]);
			const custom: StatusLineSettings = { preset: "custom", leftSegments: [], separator: "none" };

			// Failed save: live listeners publish the provisional removal, then the rollback.
			const releaseFailed = line.holdIrcUnreadTracking();
			line.updateSettings({ ...custom, rightSegments: ["time"] });
			expect(tracking).toEqual([true]);
			line.updateSettings({ ...custom, rightSegments: ["irc_unread"] });
			releaseFailed();
			expect(tracking).toEqual([true]);
			expect(Bun.stripANSI(line.getTopBorder(120).content)).toContain("300");

			// Successful save: releasing against the saved removal stops tracking.
			const releaseSaved = line.holdIrcUnreadTracking();
			line.updateSettings({ ...custom, rightSegments: ["time"] });
			expect(tracking).toEqual([true]);
			releaseSaved();
			expect(tracking).toEqual([true, false]);
		} finally {
			line.dispose();
		}
	});

	it("starts a newly attached host counting when a segment already shows the number", () => {
		const line = statusLine(["irc_unread"]);
		try {
			const tracking: boolean[] = [];
			line.setIrcUnreadSource({ track: enabled => tracking.push(enabled), read: () => null });
			expect(tracking).toEqual([true]);
		} finally {
			line.dispose();
		}
	});
});

describe("status-line editor IRC unread rows", () => {
	const ACTIVE: StatusLineLayout = {
		composerShape: "band",
		leftSegments: ["model"],
		rightSegments: ["time"],
		usageTemplates: {},
	};
	const BACKSPACE = "\x7f";

	function setup() {
		const previews: (StatusLineLayout | undefined)[] = [];
		const overlay = new StatusLineConfigOverlayComponent({
			active: () => structuredClone(ACTIVE),
			saveDraft: async () => {},
			apply: async () => {},
			preview: layout => {
				previews.push(layout && structuredClone(layout));
			},
			close: () => {},
			requestRender: () => {},
			notify: () => {},
		});
		overlay.render(160);
		return {
			previews,
			press: (...keys: string[]) => {
				for (const key of keys) overlay.handleInput(key);
			},
			text: () => Bun.stripANSI(overlay.render(160).join("\n")),
		};
	}

	it("offers the three forms disabled, and edits one form's template", () => {
		const h = setup();
		expect(h.previews.at(-1)?.rightSegments).toEqual(["time"]);
		h.press("/", ..."irc_unread_hex", "\r");
		const details = h.text();
		expect(details).toContain("[ ] IRC unread (hex)");
		expect(details).toContain("{n} {k1} {k2} {hex}");
		expect(details).toContain("0x{hex}");

		h.press("\t", ...Array.from({ length: 30 }, () => BACKSPACE), ..."{hex}", "\r");
		expect(h.previews.at(-1)?.usageTemplates).toEqual({ irc_unread_hex: "{hex}" });
		h.press(" ");
		expect(h.previews.at(-1)?.rightSegments).toEqual(["time", "irc_unread_hex"]);
		// Typing the default back removes the override instead of storing a copy.
		h.press("\t", ...Array.from({ length: 30 }, () => BACKSPACE), ..."0x{hex}", "\r");
		expect(h.previews.at(-1)?.usageTemplates).toEqual({});
	});
});
