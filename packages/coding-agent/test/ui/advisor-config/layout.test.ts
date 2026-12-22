import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { WatchdogConfigDoc } from "../../../src/advisor/advisor-config-types";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { AdvisorConfigOverlay } from "../../../src/ui/overlays/advisor-config";
import { mountNode } from "../../../src/ui/shell";
import { initTheme } from "../../../src/ui/theme/service";
import { sendInput } from "../settings/harness";

const theme = currentTheme();
let vim: boolean;
beforeAll(() => initTheme());
afterAll(() => setCurrentTheme(theme));
beforeEach(() => {
	vim = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => setMenuSearchVimMode(vim));

const enter = "\r",
	esc = "\x1b",
	down = "\x1b[B",
	up = "\x1b[A",
	erase = "\x7f",
	accept = "\x11";
function mount(doc: WatchdogConfigDoc, height = 40, width = 200) {
	const env = staticEnvironment(currentTheme());
	const saved: WatchdogConfigDoc[] = [];
	let applied = 0;
	let closed = 0;
	const view = mountNode(
		() =>
			AdvisorConfigOverlay({
				scope: "project",
				doc,
				deps: {
					getDefaultSystemPrompt: () => "Bundled advisor baseline",
					resolveModel: () => undefined,
					getAvailableModels: () => [],
					defaultToolNames: new Set(["read", "grep", "glob"]),
					scopedModels: [],
					mruOrder: [],
					availableToolNames: ["read", "grep", "glob", "lsp", "web_search"],
				},
				callbacks: {
					save: async (_scope, current) => {
						saved.push(structuredClone(current));
					},
					apply: async () => {
						applied++;
					},
					close: () => {
						closed++;
					},
					notify: message => {
						throw new Error(message);
					},
				},
			}),
		"advisor editor",
	);
	const rows = () => paintNode(env, view.node, width, height).rows.map(row => Bun.stripANSI(row));
	const key = (...keys: string[]) => {
		for (const raw of keys) sendInput(env, { root: view.node, height }, raw, width);
	};
	return {
		[Symbol.dispose]: view.dispose,
		rows,
		key,
		saved,
		get applied() {
			return applied;
		},
		get closed() {
			return closed;
		},
		text: () => rows().join("\n"),
		selectPrompt() {
			key(enter);
			const detail = rows();
			const at = detail.findIndex(row => row.includes("System prompt"));
			expect(at).toBeGreaterThan(detail.findIndex(row => row.includes("Instructions")));
			for (let i = 1; i < at; i++) key(down);
		},
	};
}

describe("Advisor configuration layout", () => {
	it("edits the base prompt below Instructions, cancels without mutation, and resets only from the list", () => {
		const advisor = { name: "Prompt", instructions: "Append this", systemPrompt: "XY" };
		using ui = mount({ advisors: [advisor] });
		ui.selectPrompt();
		ui.key(enter, erase, esc);
		expect(ui.text()).toContain("System prompt — Prompt");
		ui.key(esc);
		expect(advisor.systemPrompt).toBe("XY");
		expect(ui.text()).not.toContain("unsaved");
		ui.key(enter, erase, accept);
		expect(advisor.systemPrompt).toBe("X");
		ui.key(enter, erase, accept);
		expect(advisor.systemPrompt).toBe("");
		ui.key(erase);
		expect(advisor.systemPrompt).toBeUndefined();
		expect(advisor.instructions).toBe("Append this");
	});

	it("cancels the bundled base without an override and marks accepting it as an edit", () => {
		const doc: WatchdogConfigDoc = { advisors: [{ name: "Prompt" }] };
		using ui = mount(doc);
		ui.selectPrompt();
		ui.key(enter, esc, esc);
		expect(doc.advisors[0]!.systemPrompt).toBeUndefined();
		expect(ui.text()).not.toContain("unsaved");
		ui.key(enter, accept);
		expect(doc.advisors[0]!.systemPrompt).toBe("Bundled advisor baseline");
		expect(ui.text()).toContain("unsaved");
	});

	it("saves an explicit empty base on the default advisor and removes it after keyboard reset", async () => {
		using ui = mount({ advisors: [{ name: "default", systemPrompt: "" }] });
		ui.key("G", up, enter);
		await Bun.sleep(0);
		expect(ui.saved).toEqual([{ advisors: [{ name: "default", systemPrompt: "" }] }]);
		ui.selectPrompt();
		ui.key(erase, esc, "G", up, enter);
		await Bun.sleep(0);
		expect(ui.saved[1]).toEqual({ advisors: [] });
		expect(ui.applied).toBe(2);
	});

	it("paints a full-screen split frame: roster sidebar + selected-advisor preview", () => {
		using ui = mount({
			instructions: "shared baseline",
			advisors: [
				{ name: "Architecture", model: "x-ai/grok-code-fast:high" },
				{ name: "Security", tools: ["read", "web_search"] },
			],
		});
		expect(ui.rows()).toHaveLength(40);
		for (const label of [
			"Advisor configuration",
			"project",
			"Architecture",
			"Security",
			"+ Add advisor",
			"Save & apply",
			"x-ai/grok-code-fast:high",
			"read, grep, glob (default)",
		])
			expect(ui.text()).toContain(label);
	});
	it("renders an explicit no-tools advisor distinctly from the omitted default", () => {
		using ui = mount({ advisors: [{ name: "Blank", tools: [] }] });
		expect(ui.text()).toContain("no tools");
		expect(ui.text()).not.toContain("read, grep, glob (default)");
	});
	it("moves the preview with keyboard selection and preserves an explicit tool set", () => {
		using ui = mount({ advisors: [{ name: "Architecture" }, { name: "Security", tools: ["read", "web_search"] }] });
		expect(ui.text()).toContain("read, grep, glob (default)");
		ui.key(down);
		expect(ui.text()).toContain("read, web_search");
	});
	it("opens an advisor's detail editor on a left click in the sidebar", () => {
		using ui = mount({ advisors: [{ name: "Architecture" }, { name: "Security" }] }, 40, 120);
		ui.key("\x1b[<0;4;2M");
		expect(ui.text()).toContain("Editing Architecture");
	});
	it("shows disabled advisors with a dim circle marker and toggles them in the detail editor", () => {
		const doc = { advisors: [{ name: "Active" }, { name: "Disabled", enabled: false }] };
		using ui = mount(doc);
		for (const value of ["● Active", "○ Disabled", "● on"]) expect(ui.text()).toContain(value);
		ui.key(down, enter, down, enter);
		expect(doc.advisors[1]!.enabled).not.toBe(false);
	});
	for (const [height, count] of [
		[1, 40],
		[24, 40],
		[15, 1],
	] as const) {
		it(`keeps the final advisor preview content readable at G/End with ${height} terminal rows`, () => {
			const marker = "ADVISOR-LAST-CONTENT";
			const instructions = Array.from({ length: count }, (_, i) =>
				i === count - 1 ? marker : `Preview line ${i}`,
			).join("\n");
			using ui = mount({ advisors: [{ name: "reader", instructions }] }, height, 100);
			const initial = ui.rows();
			expect(initial).toHaveLength(Math.max(14, height));
			const overflow = count > 1;
			const contentRows = initial.length - 4 - Number(overflow);
			const last = () => ui.rows()[contentRows]!;
			ui.key("l", "\x04");
			if (overflow) expect(last()).toContain(`Preview line ${contentRows + Math.floor(contentRows / 2) - 11}`);
			else expect(ui.rows()).toEqual(initial);
			ui.key("G");
			if (overflow) {
				expect(last()).toContain(marker);
				ui.key("\x19");
				expect(last()).not.toContain(marker);
				ui.key("\x05");
				expect(last()).toContain(marker);
			} else {
				expect(last()).toContain(marker);
				expect(ui.text()).not.toContain("(end)");
			}
			ui.key("\x1b[5~");
			if (overflow) expect(last()).toContain(`Preview line ${count - 1 - contentRows}`);
			ui.key("\x1b[6~");
			expect(last()).toContain(marker);
			ui.key("\x1b[H");
			expect(ui.rows()).toEqual(initial);
			ui.key("\x1b[F");
			expect(last()).toContain(marker);
			ui.key("h", enter);
			expect(ui.text()).toContain("Editing reader");
			expect(ui.closed).toBe(0);
		});
	}
});
