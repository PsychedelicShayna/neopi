/** @jsxImportSource @oh-my-pi/pi-tui */
import { Composer } from "../src/ui/composer";
import { getKeybindings, setKeybindings, KeybindingsManager } from "../src/config/keybindings/keybindings";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createSurface, signal, settle, createRoot, type JSXNode, For } from "@oh-my-pi/pi-tui";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { keyEvent } from "./helpers/input-harness";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { VtDriver } from "../../tui/test/driver-output/vt-driver";
import { initTheme } from "../src/ui/theme/service";
import { AssistantMessageBlock } from "../src/ui/transcript/messages/assistant-message";
import { AskDialog, AskDialogModel } from "../src/ui/overlays/panels/ask-dialog";
import "../src/ui/styles/messages";
import "../src/ui/styles/panels/ask-dialog";
const ROWS = 40;
const COLUMNS = 100;
const TRANSCRIPT_ROWS = 60;
const TRANSCRIPT_PREFIX = "Settled transcript row ";

/** A settled assistant turn carrying one text block, typed so schema drift fails at compile time. */
function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

const priorTheme = currentTheme();
const priorKeys = getKeybindings();
afterAll(() => {
	setCurrentTheme(priorTheme);
	setKeybindings(priorKeys);
});
beforeAll(() => {
	setKeybindings(KeybindingsManager.inMemory());
	initTheme();
});
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanups.splice(0).reverse()) dispose();
});
const numbered = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + i);
const widgets = (n: number) => numbered("Live widget row ", n);
function mount({
	columns = COLUMNS,
	rows = ROWS,
	count = TRANSCRIPT_ROWS,
	shell = [],
	resizeScrollback = "rebuild",
	initial = 0,
	composer,
}: {
	columns?: number;
	rows?: number;
	count?: number;
	shell?: string[];
	resizeScrollback?: "preserve" | "rebuild";
	initial?: number;
	composer?: Composer;
} = {}) {
	const driver = new VtDriver({ columns, rows, shell, resizeScrollback });
	const { vt } = driver;
	const gapRows = signal<string[]>([]);
	const before = signal(initial),
		below = signal(0),
		hud = signal(0),
		ask = signal<AskDialogModel | undefined>(undefined);
	const blocks = signal<(() => JSXNode)[]>(
		numbered(TRANSCRIPT_PREFIX, count).map(line => () => <rows lines={[line]} />),
	);
	const surface = createSurface(() => ({
		main: <For each={blocks}>{view => view()}</For>,
		dock: [
			<rows lines={() => widgets(hud())} />,
			<rows lines={() => widgets(before())} />,
			<rows lines={gapRows} />,
			() => {
				const model = ask();
				return model ? <AskDialog model={model} /> : (composer?.node ?? <rows lines={["EDITOR"]} />);
			},
			<rows lines={() => widgets(below())} />,
		],
	}));
	const backend = new TermBackend({ surface, driver, theme: currentTheme, separator: () => 1 });
	const render = () => backend.renderNow();
	const screen = () => vt.screen();
	const all = () => vt.transcript().map(l => l.trim());
	const history = () => all().filter(l => l.startsWith(TRANSCRIPT_PREFIX));
	const band = () => {
		const rows = vt.transcript();
		return rows.slice(rows.indexOf(TRANSCRIPT_PREFIX + 0), rows.lastIndexOf(TRANSCRIPT_PREFIX + (count - 1)) + 1);
	};
	const editor = () => screen().indexOf("EDITOR");
	const add = (view: () => JSXNode, done = true) => {
		blocks.set([...blocks(), view]);
		const node = surface.main().at(-1)!;
		if (done) settle(node);
		return node;
	};
	const answer = (revisable = false) => {
		const message = signal<AssistantMessage | undefined>(undefined),
			finalized = signal(false);
		const node = add(
			() => <AssistantMessageBlock model={{ message, transient: () => !finalized(), finalized, revisable }} />,
			false,
		);
		return {
			node,
			update(text: string, done = false) {
				message.set(reply(text));
				if (done) {
					finalized.set(true);
					settle(node);
				}
				render();
			},
		};
	};
	const dialog = (detailed = false) => {
		let submitted = false;
		const model = new AskDialogModel(
			[
				{
					id: "approve",
					question: "Approve this section and the complete design for writing the spec?",
					options: detailed
						? ["A", "B", "C", "D"].map(label => ({ label, description: `${label} described` }))
						: [{ label: "Approve" }, { label: "Revise" }],
				},
			],
			{
				onSubmit: () => {
					submitted = true;
					ask.set(undefined);
				},
				onCancel: () => {},
				onPrompt: async () => undefined,
			},
			{ terminalRows: () => rows },
		);
		ask.set(model);
		render();
		return {
			key(id: string) {
				model.key(keyEvent(id));
				render();
			},
			submitted: () => submitted,
		};
	};
	for (const node of surface.main()) settle(node);
	backend.start();
	cleanups.push(() => {
		backend.stop();
		surface.dispose();
		vt.writer.stop();
	});
	return {
		driver,
		gapRows,
		vt,
		before,
		below,
		hud,
		ask,
		blocks,
		surface,
		backend,
		render,
		screen,
		all,
		history,
		band,
		editor,
		add,
		answer,
		dialog,
	};
}
describe("inline retirement through the terminal writer", () => {
	it("answers an ask at 54x112 without losing, duplicating or stranding rows", () => {
		const h = mount({ columns: 112, rows: 54 });
		const ask = h.dialog();
		ask.key("enter");
		expect(ask.submitted()).toBe(true);
		expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
		expect(h.editor()).toBe(53);
	});
	it("holds the unfiltered transcript band when a pending ask is hidden and reopened", () => {
		const h = mount();
		const ask = h.dialog(true);
		expect(h.screen().join("\n")).toContain("D described");
		const prior = h.band();
		ask.key("alt+h");
		const node = h.surface.dock().find(n => n.kind !== "rows")!;
		const collapsed = paintNode(h.backend.environment, node, COLUMNS).rows.map(l => Bun.stripANSI(l).trimEnd());
		expect(collapsed).toHaveLength(1);
		expect(h.screen().at(-1)).toBe(collapsed[0]);
		expect(h.band()).toEqual(prior);
		expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
		ask.key("alt+h");
		expect(h.screen().join("\n")).toContain("D described");
		expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
		expect(h.band()).toEqual(prior);
	});
	it("keeps a short transcript top anchored", () => {
		const h = mount({ count: 3 });
		for (const n of [6, 0]) {
			h.before.set(n);
			h.render();
			expect(h.screen()[0]).toBe(TRANSCRIPT_PREFIX + 0);
		}
		expect(h.editor()).toBeGreaterThan(0);
		expect(h.editor()).toBeLessThan(39);
	});
	it("retires displaced rows immediately, leaves slack below them and fills it without replay", () => {
		const h = mount();
		expect(h.editor()).toBe(39);
		h.before.set(24);
		h.render();
		expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
		for (let i = 60; i < 80; i++) {
			h.add(() => <rows lines={[TRANSCRIPT_PREFIX + i]} />);
			h.render();
		}
		h.before.set(0);
		h.render();
		expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 80));
		expect(h.editor()).toBe(39);
		const at = h.screen().indexOf(TRANSCRIPT_PREFIX + 79);
		expect(at).toBeGreaterThanOrEqual(0);
		expect(
			h
				.screen()
				.slice(at + 1, 39)
				.every(row => row === ""),
		).toBe(true);
		h.add(() => <rows lines={[TRANSCRIPT_PREFIX + 80]} />);
		h.render();
		expect(h.screen().indexOf(TRANSCRIPT_PREFIX + 80)).toBe(at + 2);
		expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 81));
	});
	for (const policy of ["preserve", "rebuild"] as const) {
		for (const step of [1, 3])
			it(`keeps every wrapped paragraph once at ${step} per frame (${policy})`, () => {
				const h = mount({ count: 3, rows: 20, resizeScrollback: policy });
				h.add(() => <rows lines={["", "PROMPT", ""]} />);
				const answer = h.answer();
				const paragraphs = Array.from(
					{ length: 24 },
					(_, p) => `P${String(p).padStart(2, "0")} ${"word ".repeat(28).trim()}`,
				);
				for (let n = step; n <= 24; n += step) {
					answer.update(paragraphs.slice(0, n).join("\n\n"));
					expect(h.all().flatMap(row => row.match(/\bP\d\d\b/g) ?? [])).toEqual(
						paragraphs.slice(0, n).map(p => p.slice(0, 3)),
					);
				}
			});
		for (const earlier of ["", "| A | B |\n|---|---|\n| x | y |\n\nSome prose between.\n\n"])
			it(`keeps a streaming table aligned and reachable (${policy}, earlier: ${!!earlier})`, () => {
				const h = mount({ count: 3, rows: 20, resizeScrollback: policy });
				const answer = h.answer();
				const rows = Array.from(
					{ length: 24 },
					(_, r) => `| R${String(r).padStart(2, "0")} | ${"cell ".repeat(2 + (r % 7)).trim()} |`,
				);
				const head = "| Key | Value |\n|---|---|";
				const tokens = (lines: string[]) => lines.flatMap(l => l.match(/\bR\d\d\b/g) ?? []);
				let seen: string[] = [];
				for (let n = 1; n <= rows.length; n++) {
					answer.update(earlier + [head, ...rows.slice(0, n), rows[n]?.slice(0, 8) ?? ""].join("\n"));
					const now = tokens(h.all());
					expect(seen.filter(id => !now.includes(id))).toEqual([]);
					seen = now;
				}
				answer.update(earlier + [head, ...rows].join("\n"), true);
				const buffer = h.vt.transcript();
				const table = buffer
					.slice(Math.max(0, buffer.findIndex(l => l.includes("Key")) - 1))
					.filter(l => /^\s*[│├┌└]/.test(l));
				expect(tokens(table)).toEqual(rows.map(r => r.slice(2, 5)));
				expect(new Set(table.map(l => l.length)).size).toBe(1);
			});
	}
});

interface Mounted {
	answer(): { update(text: string, done?: boolean): void };
	all(): string[];
	add(view: () => JSXNode): void;
	render(): void;
}
function stream(h: Mounted, count = 110) {
	const lines = numbered("line", count);
	const answer = h.answer();
	for (let n = 1; n <= count; n++) {
		answer.update(lines.slice(0, n).join("\n\n"));
		if (count === 40) expect(h.all().filter(row => /^line\d+$/.test(row))).toEqual(lines.slice(0, n));
	}
	answer.update(lines.join("\n\n"), true);
	return lines;
}
const recorded = (h: Mounted) => h.all().filter(row => /^(shell|line|next|after)\d+$/.test(row));
function append(h: Mounted, rows: string[]) {
	for (const line of rows) h.add(() => <rows lines={[line]} />);
	h.render();
}
const shell = numbered("shell", 12);
const idle = async (h: Mounted) => {
	await Bun.sleep(300);
	h.render();
};
it("resets the old generation and lets an empty session shrink in place", () => {
	const h = mount();
	h.blocks.set([]);
	h.driver.resetDisplay();
	h.render();
	h.before.set(45);
	h.render();
	h.before.set(3);
	h.render();
	expect(h.editor()).toBe(3);
	expect(h.history()).toEqual([]);
});
it("answers below an oversize response and tool without stranding the editor", () => {
	const h = mount({ count: 0 });
	h.add(() => <rows lines={numbered(TRANSCRIPT_PREFIX, 80)} />);
	h.add(() => <rows lines={numbered("Tool row ", 11)} />);
	h.render();
	const ask = h.dialog();
	ask.key("enter");
	expect(ask.submitted()).toBe(true);
	expect(h.editor()).toBe(39);
	expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 80));
	expect(h.all().filter(r => r.startsWith("Tool row "))).toEqual(numbered("Tool row ", 11));
});
it("keeps inter-block separators and the latest line when the dock grows", () => {
	const h = mount();
	h.before.set(3);
	h.render();
	expect(h.editor()).toBe(39);
	expect(h.screen()[35]).toBe(TRANSCRIPT_PREFIX + 59);
	expect(h.screen().slice(33, 36)).toEqual([TRANSCRIPT_PREFIX + 58, "", TRANSCRIPT_PREFIX + 59]);
	h.before.set(0);
	h.render();
	expect(h.editor()).toBe(39);
	expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
});
it("keeps the bottom input through height resize with an expanded dock", async () => {
	const h = mount();
	h.before.set(24);
	h.render();
	h.driver.resize(100, 30);
	await h.vt.settle();
	for (let i = 0; i < 5; i++) h.render();
	h.before.set(0);
	h.render();
	expect(h.editor()).toBe(29);
	expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
});
it("does not move the editor when a live preview collapses under retired history", () => {
	const h = mount();
	const tool = signal(12);
	h.add(() => <rows lines={() => numbered("Tool row ", tool())} />, false);
	h.render();
	tool.set(4);
	h.render();
	expect(h.editor()).toBe(39);
	expect(h.screen().filter(row => row.startsWith("Tool row "))).toEqual(numbered("Tool row ", 4));
	expect(h.history()).toEqual(numbered(TRANSCRIPT_PREFIX, 60));
});
it("keeps every streamed word in order when the working loader disappears", () => {
	const h = mount({ rows: 30 });
	h.hud.set(2);
	const a = h.answer();
	let text = "";
	for (let p = 0; p < 12; p++) {
		const words = numbered(`p${p}w`, 25 + (p % 4) * 10).join(" ");
		for (const chunk of [words.slice(0, words.length / 2), words]) a.update(text + chunk);
		text += words + "\n\n";
	}
	h.hud.set(0);
	a.update(text.trim(), true);
	const buffer = h.all();
	const start = buffer.findIndex(l => l.includes("p0w0"));
	const end = buffer.findIndex(l => l.includes("p11w54"));
	expect(buffer.slice(start, end + 1).join("\n")).not.toContain("\n\n\n");
	expect(Array.from(buffer.join(" ").match(/\bp\d+w\d+\b/g) ?? [])).toEqual(text.trim().split(/\s+/));
});
for (const placement of ["before", "below"] as const)
	for (const timing of ["during stream", "before settlement", "after settlement"]) {
		it(`preserves shell and transcript with a widget ${placement} the editor ${timing}`, async () => {
			const h = mount({ rows: 30, count: 0, shell });
			const persistent = timing === "during stream" ? 0 : 3;
			h.hud.set(persistent);
			if (!persistent) h[placement].set(7);
			const expected = [...shell, ...stream(h)];
			if (timing === "after settlement") await idle(h);
			h[placement].set(7);
			h.render();
			await idle(h);
			expect(recorded(h)).toEqual(expected);
			expect(h.screen().filter(row => row.startsWith("Live widget"))).toEqual([
				...widgets(persistent),
				...widgets(7),
			]);
			h[placement].set(0);
			h.render();
			for (let i = 0; i < (persistent ? 2 : 4); i++) {
				await idle(h);
				expect(h.editor()).toBe(29);
				expect(recorded(h)).toEqual(expected);
			}
			if (!persistent) {
				const next = numbered("next", 40);
				append(h, next);
				await idle(h);
				expect(h.editor()).toBe(29);
				expect(recorded(h)).toEqual([...expected, ...next]);
			}
		});
	}
for (const [name, height, delay] of [
	["turn HUD", 12, false],
	["draft", 15, false],
	["draft after idle", 15, true],
	["delayed loader", 23, false],
	["mid-run gap", 23, true],
	["HUD surviving idle", 8, true],
] as const)
	it(`retires once through ${name} removal`, async () => {
		const h = mount({ rows: 30, count: 0, shell });
		const slot = name.startsWith("draft") ? h.before : h.hud;
		slot.set(height);
		const expected = [...shell, ...stream(h)];
		if (delay) await idle(h);
		expect(recorded(h)).toEqual(expected);
		expect(h.editor()).toBe(29);
		slot.set(0);
		h.render();
		await idle(h);
		expect(h.editor()).toBe(29);
		expect(recorded(h)).toEqual(expected);
		expect(h.screen()).toContain(" line109");
		expect(h.screen().filter(row => row.startsWith("Live widget"))).toEqual([]);
	});
it("removes a persistent widget masked by a tall draft without losing shell or new output", async () => {
	const h = mount({ count: 0, rows: 30, shell });
	h.hud.set(7);
	const expected = [...shell, ...stream(h)];
	for (const [widget, draft] of [
		[7, 0],
		[7, 15],
		[0, 15],
	] as const) {
		h.hud.set(widget);
		h.before.set(draft);
		h.render();
		await idle(h);
		expect(h.screen().filter(r => r.startsWith("Live widget"))).toEqual([...widgets(widget), ...widgets(draft)]);
		expect(recorded(h)).toEqual(expected);
	}
	const next = numbered("next", 40);
	append(h, next);
	expect(h.screen().filter(r => r.startsWith("Live widget"))).toEqual(widgets(15));
	h.before.set(0);
	h.render();
	await idle(h);
	expect(h.editor()).toBe(29);
	expect(h.screen()).toContain("next39");
	expect(recorded(h)).toEqual([...expected, ...next]);
	expect(h.screen().filter(r => r.startsWith("Live widget"))).toEqual([]);
});
for (const first of [true, false])
	it(`keeps every line and both anchors through working-row removal (first: ${first})`, () => {
		const h = mount({ count: 0, rows: 20, initial: first ? 2 : 0 });
		h.before.set(2);
		const lines = stream(h, 40);
		const last = h.screen().findIndex(r => r.trim() === "line39");
		expect(last).toBeGreaterThanOrEqual(0);
		expect(h.editor()).toBe(19);
		h.before.set(0);
		let passes = 0;
		Object.assign(h.driver, { images: { settle: () => ++passes === 1 } });
		h.render();
		expect(passes).toBe(2);
		expect(h.screen()[last]?.trim()).toBe("line39");
		expect(h.editor()).toBe(19);
		expect(18 - last).toBeGreaterThanOrEqual(2);
		expect(h.screen().slice(last + 1, 19)).toEqual(Array(18 - last).fill(""));
		expect(recorded(h)).toEqual(lines);
	});
for (const gap of [true, false])
	it(`preserves exact physical rows when output arrives with ${gap ? "the editor gap" : "idle status"}`, async () => {
		const h = mount({ count: 0, rows: gap ? 20 : 12 });
		h.hud.set(2);
		const lines = stream(h, 40);
		h.hud.set(0);
		h.gapRows.set(gap ? [""] : ["Idle", "Status"]);
		const extra = numbered("after", 3);
		append(h, extra);
		const document = [...lines, ...extra].join("\n\n").split("\n");
		for (let i = 0; i < 2; i++) {
			if (i) await idle(h);
			const buffer = h.all();
			const start = buffer.indexOf("line0");
			expect(buffer.slice(start, start + document.length)).toEqual(document);
			expect(recorded(h)).toEqual([...lines, ...extra]);
		}
	});

it("keeps the live reply against history when its preceding card collapses", () => {
	const h = mount({ columns: 107, rows: 50, count: 10 });
	const card = signal(25);
	h.add(() => <rows lines={() => widgets(card())} />, false);
	const a = h.answer();
	h.hud.set(2);
	h.render();
	const table = [
		"| When | Where / unit | What he reports |",
		"|---|---|---|",
		`| 2024-08→ | **Kursk** | ${"Joined the Kursk counterattack after Ukraine's incursion; the unit retook territory; in Feb 2025 awarded a medal. ".repeat(3)} |`,
	].join("\n");
	const text = `**What the sources describe** — his own account, as printed in the interviews.\n\n${table}\n\n**Motivation.** Another paragraph of the reply, long enough to wrap at this width.\n`;
	for (let i = 1; i <= text.length; i += 24) {
		if (i / text.length > 0.7) card.set(1);
		a.update(text.slice(0, i));
	}
	h.hud.set(0);
	a.update(text, true);
	const view = h.screen();
	const bottom = view.findIndex(r => r.includes("└"));
	expect(bottom).toBeGreaterThan(0);
	expect(view[0]).not.toBe("");
	expect(view.slice(0, bottom + 1).join("\n")).not.toContain("\n\n\n");
	expect(h.editor()).toBe(49);
});
it("clears a replayed startup draft after streaming without mixing it into shell history", async () => {
	const composer = createRoot(dispose => {
		cleanups.push(dispose);
		return new Composer({ text: "draft1\ndraft2\ndraft3\ndraft4\ndraft5" });
	});
	const h = mount({ rows: 30, count: 0, shell, composer });
	expect(h.screen().join("\n")).toContain("draft1");
	const expected = [...shell, ...stream(h)];
	await idle(h);
	composer.setText("EDITOR");
	h.render();
	await idle(h);
	expect(h.screen().join("\n")).not.toContain("draft1");
	expect(h.screen().findIndex(row => row.includes("EDITOR"))).toBeGreaterThanOrEqual(27);
	expect(recorded(h)).toEqual(expected);
});
it("lays out a revisable table just like a fresh answer and never publishes a provisional row", () => {
	const h = mount({ count: 0, rows: 20 });
	const a = h.answer(true);
	const rows = Array.from(
		{ length: 24 },
		(_, i) => `| R${String(i).padStart(2, "0")} | ${"cell ".repeat(1 + Math.floor(i / 3)).trim()} |`,
	);
	const head = "| Key | Value |\n|---|---|";
	for (let n = 1; n <= rows.length; n++) {
		a.update([head, ...rows.slice(0, n), rows[n]?.slice(0, 8) ?? ""].join("\n"));
		expect(h.vt.scrollback().join("\n")).not.toMatch(/R\d\d/);
	}
	const full = [head, ...rows].join("\n");
	a.update(full, true);
	const fresh = mount({ count: 0, rows: 20 });
	fresh.answer(true).update(full, true);
	expect(h.vt.transcript()).toEqual(fresh.vt.transcript());
	expect(Array.from(h.all().join("\n").match(/R\d\d/g) ?? [])).toEqual(rows.map(r => r.slice(2, 5)));
});
for (const resizeScrollback of ["preserve", "rebuild"] as const)
	it(`keeps retired column widths through late growth and prose without replay (${resizeScrollback})`, () => {
		const h = mount({ count: 0, rows: 20, shell, resizeScrollback });
		const present = h.driver.present.bind(h.driver);
		let replays = 0;
		h.driver.present = frame => {
			if (frame.history?.kind === "replay") replays++;
			return present(frame);
		};
		const a = h.answer();
		const rows = Array.from(
			{ length: 24 },
			(_, i) => `| R${String(i).padStart(2, "0")} | ${i === 22 ? "late wider cell ".repeat(4) : "small"} |`,
		);
		const head = "| Key | Value |\n|---|---|";
		for (let n = 1; n <= 24; n++) {
			a.update([head, ...rows.slice(0, n), ""].join("\n"));
			if (n === 21) expect(h.vt.scrollback().some(row => row.includes("R00"))).toBe(true);
		}
		const full = [head, ...rows, "", "Following prose."].join("\n");
		a.update(full);
		a.update(full, true);
		expect(replays).toBe(0);
		expect(h.all().slice(0, shell.length)).toEqual(shell);
		const grid = h.all().filter(l => /^[│├┌└]/.test(l));
		expect(new Set(grid.map(l => l.length)).size).toBe(1);
		expect(Array.from(grid.join("\n").match(/R\d\d/g) ?? [])).toEqual(rows.map(r => r.slice(2, 5)));
		expect(h.all()).toContain("Following prose.");
	});
