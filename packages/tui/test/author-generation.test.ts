import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { KeybindingsManager } from "../src/app-keybindings";
import { getKeybindings, setKeybindings } from "../src/keybindings";
import {
	AuthorGeneration,
	type AuthorGenerationDeps,
	type AuthorGenerationKind,
	type AuthorGenerationRequest,
	AuthorOverrideMemory,
} from "../src/overlays/author-generation";
import { getThemeByName, setThemeInstance } from "../src/theme";
import type { TUI } from "../src/tui";

const roleModel = buildModel({
	id: "role-model",
	name: "Role model",
	provider: "example",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 1024,
});
const alternate = { ...roleModel, id: "alternate", name: "Alternate model" };
const once = { kind: "once", selector: "example/alternate", effort: Effort.High } as const;
const ESC = "\x1b";
const ENTER = "\r";

beforeAll(async () => {
	const theme = await getThemeByName("dark");
	if (theme) setThemeInstance(theme);
});

let previousBindings = getKeybindings();
beforeEach(() => {
	previousBindings = getKeybindings();
	setKeybindings(KeybindingsManager.inMemory());
});
afterEach(() => setKeybindings(previousBindings));

function fixture(overrideModel = alternate) {
	let current = true;
	const memory = new AuthorOverrideMemory();
	const deps: AuthorGenerationDeps = {
		browserSource: {
			revision: 0,
			defaultThinkingLevel: "low",
			modelProviderOrder: [],
			knownRoleIds: [],
			mruOrder: [],
			modelPerf: new Map(),
			getModelRole: () => undefined,
			getRoleInfo: name => ({ name, section: "chat", accepts: () => true }),
			defaultRoleChain: () => [],
			resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
		},
		models: () => [roleModel, overrideModel],
		preview: target =>
			target.kind === "once"
				? { ...target, model: overrideModel }
				: { selector: "example/role-model", model: roleModel, effort: ThinkingLevel.Low },
		memory,
		isCurrent: () => current,
	};
	const requests: AuthorGenerationRequest[] = [];
	const onCancel = mock(() => {});
	const onResult = mock((_result: string) => {});
	const create = (
		kind: AuthorGenerationKind,
		run: (request: AuthorGenerationRequest) => Promise<string> = async () => "Draft",
	) => {
		const panel = new AuthorGeneration<string>({ terminal: { rows: 40 } } as unknown as TUI, {
			kind,
			deps,
			destination: "Example destination",
			references: async () => [{ id: "ref-1", label: "A selected reference" }],
			requirement: "brief-or-reference",
			run: request => {
				requests.push(request);
				return run(request);
			},
			onCancel,
			onResult,
			requestRender: () => {},
		});
		return {
			panel,
			frame: () => Bun.stripANSI(panel.render(120).join("\n")),
			press: (...keys: string[]) => keys.forEach(key => panel.handleInput(key)),
			select: (item: string) => panel.handleNativeEvent({ type: "activate", key: "list", item }),
			act: (act: string) => panel.handleNativeEvent({ type: "action", key: "", act, mods: [] }),
		};
	};
	return {
		create,
		requests,
		onCancel,
		onResult,
		switchSession: () => {
			current = false;
		},
	};
}

describe("shared authoring panel", () => {
	it("opens on the brief with the role route, and sends selected references only on explicit Generate", async () => {
		const h = fixture();
		const terminal = h.create("live");
		expect(terminal.frame()).toContain("Agent author · example/role-model · low");
		expect(terminal.frame()).not.toContain("Choose a model");
		terminal.press(ENTER, "Describe a focused collaborator", "\x11");
		terminal.select("references");
		await Promise.resolve();
		terminal.press("\x1b[B", " ", ESC);
		expect(terminal.frame()).toContain("1 selected");
		expect(h.requests).toHaveLength(0);
		terminal.select("generate");
		await Promise.resolve();
		expect(h.requests).toMatchObject([
			{
				target: { kind: "role" },
				description: "Describe a focused collaborator",
				references: ["ref-1"],
			},
		]);
		expect(h.onResult).toHaveBeenCalledWith("Draft");
	});

	it("stages a complete one-run pair and only suggests it again for the same kind", async () => {
		const h = fixture();
		const first = h.create("persona");
		first.select("override");
		first.select("example/alternate");
		expect(first.frame()).toContain("Choose the effort for example/alternate");
		first.select("effort:high");
		expect(first.frame()).toContain("This run only · example/alternate · high");
		first.select("brief");
		first.panel.pasteText("Frame the user's questions.");
		first.act("submit");
		expect(h.requests).toHaveLength(0);
		first.select("generate");
		await Promise.resolve();
		expect(h.requests[0]?.target).toEqual(once);

		const next = h.create("persona");
		expect(next.frame()).toContain("Agent author · example/role-model · low");
		next.select("override");
		next.press(ENTER, ENTER);
		expect(next.frame()).toContain("This run only · example/alternate · high");
		next.select("use-role");
		next.press("\x1b[H", ENTER, "A role run", "\x11", ENTER);
		await Promise.resolve();
		expect(h.requests[1]?.target).toEqual({ kind: "role" });

		const other = h.create("personality");
		other.select("override");
		other.press(ENTER, ENTER);
		expect(other.frame()).toContain("This run only · example/role-model · low");
	});

	it("does not offer Off for a model that requires reasoning", () => {
		const mandatory = { ...alternate, thinking: { ...alternate.thinking!, requiresEffort: true } };
		const terminal = fixture(mandatory).create("persona");
		terminal.select("override");
		terminal.select("example/alternate");
		expect(terminal.frame()).toContain("Choose the effort for example/alternate");
		expect(terminal.frame()).not.toMatch(/\boff\b/i);
		terminal.select("effort:off");
		expect(terminal.frame()).toContain("Choose the effort for example/alternate");
		terminal.select("effort:high");
		expect(terminal.frame()).toContain("This run only · example/alternate · high");
	});

	it("cancels and consumes a staged override without remembering it or applying a late draft", async () => {
		const h = fixture();
		const slow = Promise.withResolvers<string>();
		const first = h.create("agent", () => slow.promise);
		first.select("brief");
		first.press("Keep this brief", "\x11");
		first.select("override");
		first.select("example/alternate");
		first.select("effort:high");
		first.select("generate");
		expect(first.frame()).toContain("Generating draft…");
		first.act("author-back");
		expect(h.requests[0]?.signal.aborted).toBe(true);
		expect(first.frame()).toContain("Keep this brief");
		expect(first.frame()).toContain("Generate with Agent author");
		slow.resolve("A late draft");
		await Promise.resolve();
		expect(h.onResult).not.toHaveBeenCalled();
		first.select("override");
		first.press(ENTER, ENTER);
		expect(first.frame()).toContain("This run only · example/role-model · low");
	});

	it("leaves the editor dismissible after a session switch and discards its pending result", async () => {
		const h = fixture();
		const slow = Promise.withResolvers<string>();
		const first = h.create("advisor", () => slow.promise);
		first.select("brief");
		first.press("Watch for lost data", "\x11", ENTER);
		h.switchSession();
		slow.resolve("The old session's draft");
		await Promise.resolve();
		expect(h.onResult).not.toHaveBeenCalled();
		first.press(ESC);
		expect(h.onCancel).toHaveBeenCalledTimes(1);
	});
});
