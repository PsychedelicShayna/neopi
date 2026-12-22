import { afterEach, describe, expect, it } from "bun:test";
import { IrcClientFeed, ircFeedNodeKey } from "@oh-my-pi/pi-coding-agent/modes/components/irc-client-feed";
import { visibleWidth } from "@oh-my-pi/pi-tui";
import { agentColored } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { createTheme, getBuiltinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme/theme";
import type { NativeChild, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import type { IrcLogEntry } from "@oh-my-pi/pi-tui/tools/irc";

const SGR_FG = /\x1b\[38;[25];[\d;]+m/g;

function entry(id: string, from: string, body: string, ts: number): IrcLogEntry {
	return { message: { id, from, to: "Main", group: "everyone", body, ts }, outcome: "injected", broadcast: false };
}

/** The foreground escapes that open on a line, in order. */
function foregrounds(line: string): string[] {
	return line.match(SGR_FG) ?? [];
}

/** A multi-paragraph room message whose body reads are counted in `reads`. */
function counted(index: number, reads: { n: number }): IrcLogEntry {
	const body = `Message ${index}, first paragraph.\n\nSecond paragraph, long enough to wrap in a narrow pane.`;
	const message = { id: `c${index}`, from: index % 2 ? "alpha" : "beta", to: "Main", group: "council", ts: index };
	Object.defineProperty(message, "body", {
		enumerable: true,
		get: () => {
			reads.n++;
			return body;
		},
	});
	return { message: message as IrcLogEntry["message"], outcome: "injected", broadcast: false };
}

function history(count: number, reads = { n: 0 }): IrcLogEntry[] {
	return Array.from({ length: count }, (_, index) => counted(index, reads));
}

function isNode(child: NativeChild): child is NativeNode {
	return "k" in child;
}

/** Keys of the message cards a described feed list mounts, in order. */
function cardKeys(list: NativeNode): string[] {
	return (list.c ?? []).filter(isNode).flatMap(child => (child.k === "card" && child.key ? [child.key] : []));
}

const entries = [
	entry("m1", "alpha", "first message from alpha that is long enough to wrap onto a second line", 1),
	entry("m2", "beta", "beta replies", 2),
];

const original = theme;
afterEach(() => setThemeInstance(original));

describe("IRC client feed", () => {
	it("keeps the last displayed selection when a message arrives before the scroll frame", () => {
		const feed = new IrcClientFeed();
		const before = feed.describe(entries, true, id => id, false, "");
		feed.scroll(-1);
		const after = feed.describe([...entries, entry("m3", "alpha", "new arrival", 3)], true, id => id, false, "");
		if (before.k !== "list" || after.k !== "list") throw new Error("expected native feed lists");
		expect(after.p?.selected).toBe(before.p?.selected);
	});

	it("keeps following when opposite scroll motions cancel before the next frame", () => {
		const feed = new IrcClientFeed();
		const before = feed.describe(entries, true, id => id, false, "");
		feed.scroll(-1);
		feed.scroll(1);
		const next = [...entries, entry("m3", "alpha", "new arrival", 3)];
		const after = feed.describe(next, true, id => id, false, "");
		expect(after.scroll?.n).toBe(before.scroll?.n);
		expect(feed.following).toBe(true);
		expect(feed.selected(next)).toBe(next[2]);
	});

	it("does not change the TUI Traffic selection when a message arrives during scroll", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		const feed = new IrcClientFeed();
		feed.render(entries, 40, 2, true, id => id, true);
		feed.scroll(-1);
		const next = [...entries, entry("m3", "alpha", "new arrival", 3)];
		feed.render(next, 40, 2, true, id => id, true);
		expect(feed.selected(next)).toBe(entries[1]);
	});

	for (const mode of ["dark", "light"] as const) {
		it(`separates messages and marks each with its sender's colour (${mode})`, () => {
			setThemeInstance(createTheme(getBuiltinThemes()[mode]!, { mode: "truecolor" }));
			const width = 40;
			const lines = new IrcClientFeed().render(entries, width, 30, false, id => id, false);
			const plain = lines.map(line => Bun.stripANSI(line));
			const beta = plain.findIndex(line => line.includes("beta") && !line.includes("replies"));
			// alpha: header + two wrapped body lines, then the blank separator, then beta.
			expect(plain[beta - 1]).toBe("");
			expect(plain.at(-1)).toContain("beta replies");
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);

			for (const [from, rows] of [
				["alpha", lines.slice(0, beta - 1)],
				["beta", lines.slice(beta)],
			] as const) {
				const color = foregrounds(agentColored(theme, from, "x"))[0]!;
				const [header, ...body] = rows;
				// Rail and name carry the agent's own colour.
				expect(foregrounds(header!)[0]).toBe(color);
				expect(Bun.stripANSI(header!).startsWith("▎")).toBe(true);
				expect(header!.includes(`${color}${theme.bold(from)}`)).toBe(true);
				for (const line of body) {
					expect(Bun.stripANSI(line).startsWith("▎ ")).toBe(true);
					const [rail, text] = foregrounds(line);
					expect(rail).toBe(color);
					// The body leans toward the agent's colour without taking it.
					expect(text).toBeDefined();
					expect(text).not.toBe(color);
					expect(text).not.toBe(foregrounds(theme.fg("text", "x"))[0]);
				}
			}
		});
	}

	it("groups one sender's consecutive messages under one header and separates the next sender", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		const run = [
			...Array.from({ length: 3 }, (_, index) => entry(`a${index}`, "alpha", `alpha ${index}`, index)),
			entry("b0", "beta", "beta 0", 3),
			// Past the grouping window, the same sender starts a new group.
			entry("b1", "beta", "beta 1", 3 + 10 * 60_000),
		];
		const plain = new IrcClientFeed().render(run, 40, 30, false, id => id, false).map(line => Bun.stripANSI(line));
		expect(plain.filter(line => line.includes("alpha") && !/alpha \d/.test(line))).toHaveLength(1);
		expect(plain.slice(0, 4).map(line => line.replace(/\s+\d\d:\d\d$/, ""))).toEqual([
			"▎alpha",
			"▎ alpha 0",
			"▎ alpha 1",
			"▎ alpha 2",
		]);
		expect(plain[4]).toBe("");
		expect(plain.filter(line => /^▎beta\s/.test(line))).toHaveLength(2);
	});

	it("shows distinct remote recipients in the same session's conversation", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		const run = (
			[
				{ actingId: "Scout", role: "agent" },
				{ actingId: "crew", role: "group" },
			] as const
		).map<IrcLogEntry>(({ actingId, role }, index) => ({
			message: {
				id: `out-${index}`,
				from: "Main",
				to: actingId,
				body: `Message ${index}`,
				ts: index,
				remote: { actingId, role, sessionId: "target", primaryId: "Main", direction: "outbound" },
			},
			outcome: "injected",
			broadcast: false,
		}));
		const text = new IrcClientFeed()
			.render(run, 60, 30, false, id => id, false)
			.map(Bun.stripANSI)
			.join("\n");
		expect(text).toContain("Scout (agent)");
		expect(text).toContain("#crew");
	});

	it("labels inbound remote DMs to different agents and group sends separately", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		const run = [undefined, undefined, "crew"].map<IrcLogEntry>((group, index) => ({
			message: {
				...entry(`in-${index}`, "Scout", `Message ${index}`, index).message,
				to: index === 0 ? "Main" : "Reviewer",
				group,
				remote: { actingId: "Scout", role: "agent", sessionId: "source", primaryId: "Main", direction: "inbound" },
			},
			outcome: "injected",
			broadcast: group !== undefined,
		}));
		const lines = new IrcClientFeed().render(run, 60, 30, false, id => id, false).map(Bun.stripANSI);
		expect(lines.filter(line => line.includes("Scout (agent)"))).toHaveLength(3);
		expect(lines.find(line => line.includes("→ Main"))).toContain("Scout (agent)");
		expect(lines.find(line => line.includes("→ Reviewer"))).toContain("Scout (agent)");
		expect(lines.find(line => line.includes("#crew"))).toContain("Scout (agent)");
	});

	it("counts group separators when following the live edge", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		const many = Array.from({ length: 6 }, (_, index) =>
			entry(`m${index}`, index % 2 ? "beta" : "alpha", `body ${index}`, index),
		);
		const lines = new IrcClientFeed().render(many, 40, 5, false, id => id, false);
		const plain = lines.map(line => Bun.stripANSI(line));
		expect(plain).toHaveLength(5);
		expect(plain.at(-1)).toContain("body 5");
		expect(plain.at(-3)).toBe("");
	});

	it("keeps Traffic groups to one route, and half-page motion lands on the rows Traffic draws", () => {
		setThemeInstance(createTheme(getBuiltinThemes().dark!, { mode: "truecolor" }));
		// One sender alternating between a room and a DM: each message is its own group in Traffic.
		const mixed = Array.from({ length: 12 }, (_, index) => ({
			...entry(`m${index}`, "alpha", `body ${index}`, index),
			message: {
				id: `m${index}`,
				from: "alpha",
				to: "Main",
				body: `body ${index}`,
				ts: index,
				group: index % 2 ? undefined : "everyone",
			},
		})) as IrcLogEntry[];
		const feed = new IrcClientFeed();
		const plain = feed.render(mixed, 40, 9, true, id => id, true).map(line => Bun.stripANSI(line));
		expect(plain.filter(line => line.startsWith("▍alpha") || line.startsWith("▎alpha"))).not.toHaveLength(0);
		expect(feed.position).toEqual({ index: 12, total: 12, below: 0 });
		// Each message takes header + body + gap = 3 rows; half of 9 rows is 4, so one step moves two messages.
		feed.halfPage(mixed, -1);
		feed.render(mixed, 40, 9, true, id => id, true);
		expect(feed.position.index).toBe(10);
	});

	describe("long conversations", () => {
		it("mounts the same bounded page however long the conversation, following or at its first message", () => {
			const mounted = (count: number, home: boolean) => {
				const feed = new IrcClientFeed();
				const list = history(count);
				if (home) feed.select(list, 0);
				return cardKeys(feed.describe(list, true, id => id, false, "")).length;
			};
			expect(mounted(300, false)).toBeLessThan(300);
			expect(mounted(1500, false)).toBe(mounted(300, false));
			expect(mounted(1500, true)).toBe(mounted(300, true));
		});

		it("reads only each arriving message's body, following or pinned, however long the capped history", () => {
			const readsPerArrivals = (count: number, pinned: boolean) => {
				const reads = { n: 0 };
				const feed = new IrcClientFeed();
				let list = history(count, reads);
				if (pinned) feed.move(list, -1);
				feed.describe(list, true, id => id, false, "");
				reads.n = 0;
				for (let arrival = 0; arrival < 3; arrival++) {
					// The ledger is at its cap: each arrival evicts the oldest message.
					list = [...list.slice(1), counted(count + arrival, reads)];
					feed.describe(list, true, id => id, false, "");
				}
				return reads.n;
			};
			for (const pinned of [false, true]) {
				expect(readsPerArrivals(300, pinned)).toBe(3);
				expect(readsPerArrivals(1500, pinned)).toBe(3);
			}
		});

		it("measures a page motion from the selection without wrapping the whole history", () => {
			const pageReads = (count: number) => {
				const reads = { n: 0 };
				const feed = new IrcClientFeed();
				const list = history(count, reads);
				feed.measure(40, 20);
				feed.describe(list, true, id => id, false, "");
				reads.n = 0;
				feed.page(list, -1);
				return reads.n;
			};
			expect(pageReads(1500)).toBe(pageReads(300));
		});

		it("pages the native list with its earlier and newer rows, selecting the first message the old page hid", () => {
			const list = history(180);
			const feed = new IrcClientFeed();
			const describe = () => feed.describe(list, true, id => id, false, "");
			const tail = describe();
			const tailKeys = cardKeys(tail);
			expect(tail.c?.filter(isNode)[0]?.key).toBe("earlier");
			expect(tailKeys.at(-1)).toBe(ircFeedNodeKey(list[179]!));
			const firstShown = list.findIndex(entry => ircFeedNodeKey(entry) === tailKeys[0]);

			feed.turnPage(list, -1);
			const earlier = describe();
			expect(earlier.p).toMatchObject({ selected: ircFeedNodeKey(list[firstShown - 1]!) });
			expect(feed.following).toBe(false);
			// The pages overlap, so the message the reader stood at is still there.
			expect(cardKeys(earlier)).toContain(ircFeedNodeKey(list[firstShown]!));
			expect(cardKeys(earlier)[0]).toBe(ircFeedNodeKey(list[0]!));
			expect(earlier.c?.filter(isNode)[0]?.key).not.toBe("earlier");
			const lastShown = list.findIndex(entry => ircFeedNodeKey(entry) === cardKeys(earlier).at(-1));

			// The newer page is the partial last one; it selects the next hidden message, not the newest.
			feed.turnPage(list, 1);
			const newer = describe();
			expect(newer.p).toMatchObject({ selected: ircFeedNodeKey(list[lastShown + 1]!) });
			expect(feed.following).toBe(false);
			expect(cardKeys(newer).at(-1)).toBe(ircFeedNodeKey(list[179]!));
			expect(newer.c?.filter(isNode).at(-1)?.key).not.toBe("newer");
		});

		it("moves the page only when the keyboard selection leaves it, and keeps the selection mounted", () => {
			const list = history(400);
			const feed = new IrcClientFeed();
			feed.describe(list, true, id => id, false, "");
			feed.move(list, -1);
			const pinned = cardKeys(feed.describe(list, true, id => id, false, ""));
			// Inside the page, the cards stay put.
			feed.move(list, -1);
			expect(cardKeys(feed.describe(list, true, id => id, false, ""))).toEqual(pinned);
			// Past its top, the page moves with the selection.
			const top = list.findIndex(entry => ircFeedNodeKey(entry) === pinned[0]);
			feed.select(list, top - 1);
			const moved = feed.describe(list, true, id => id, false, "");
			expect(cardKeys(moved)).toContain(ircFeedNodeKey(list[top - 1]!));
			expect(cardKeys(moved).length).toBe(pinned.length);
			expect(feed.position.index).toBe(top);
			expect(feed.position.total).toBe(400);
		});

		it("keeps an earlier page in place when the capped history drops its first message", () => {
			let list = history(190);
			const feed = new IrcClientFeed();
			feed.describe(list, true, id => id, false, "");
			feed.turnPage(list, -1);
			const before = cardKeys(feed.describe(list, true, id => id, false, ""));
			expect(before[0]).toBe(ircFeedNodeKey(list[0]!));
			list = [...list.slice(1), counted(190, { n: 0 })];
			const after = cardKeys(feed.describe(list, true, id => id, false, ""));
			// The page now starts at the oldest message kept; every other card it showed is still there.
			expect(after[0]).toBe(ircFeedNodeKey(list[0]!));
			expect(after.slice(0, -1)).toEqual(before.slice(1));
		});
	});
});
