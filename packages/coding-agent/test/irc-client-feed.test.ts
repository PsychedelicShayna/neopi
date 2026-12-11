import { afterEach, describe, expect, it } from "bun:test";
import { IrcClientFeed } from "@oh-my-pi/pi-coding-agent/modes/components/irc-client-feed";
import { visibleWidth } from "@oh-my-pi/pi-tui";
import { agentColored } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { createTheme, getBuiltinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme/theme";
import type { IrcLogEntry } from "@oh-my-pi/pi-tui/tools/irc";

const SGR_FG = /\x1b\[38;[25];[\d;]+m/g;

function entry(id: string, from: string, body: string, ts: number): IrcLogEntry {
	return { message: { id, from, to: "Main", group: "everyone", body, ts }, outcome: "injected", broadcast: false };
}

/** The foreground escapes that open on a line, in order. */
function foregrounds(line: string): string[] {
	return line.match(SGR_FG) ?? [];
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
});
