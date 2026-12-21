/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { mountLayer } from "../../../helpers/layer-terminal";
import type { Model } from "@oh-my-pi/pi-ai";
import type { KeyId } from "../../../../src/config/keybindings/key-id";
import type { ModelPickerOptions, ResolvedRoleModel } from "../../../../src/modes/view-model/overlays/model-picker";
import type { ConfiguredThinkingLevel } from "../../../../src/utils/render-utils";
import { ModelPicker, type ModelPickerRegistry } from "../../../../src/ui/overlays/pickers/model-picker";
import { type Driver, pickerSuite } from "./harness";
import { MODELS, source } from "./model-fixtures";

function registry(models: Model[]): ModelPickerRegistry {
	return {
		getError: () => undefined,
		getAvailable: () => models,
		getAll: () => models,
	};
}

const quickRoles: ResolvedRoleModel[] = [
	{ role: "default", model: MODELS[2]!, explicitThinkingLevel: false },
	{ role: "smol", model: MODELS[5]!, explicitThinkingLevel: true, thinkingLevel: "low" as ConfiguredThinkingLevel },
	{ role: "slow", model: MODELS[1]!, explicitThinkingLevel: false },
];

const full: ModelPickerOptions = {
	currentSelector: "demo/demo",
	currentContextTokens: 150_000,
	quickRoles,
	quickRoleOrder: ["default", "smol", "slow", "missing"],
	currentQuickRole: "smol",
	taskModeKeys: ["alt+p" as KeyId],
	taskSelector: "openai/gpt-5.6",
	thinkingLevelFor: () => "high" as ConfiguredThinkingLevel,
};

const CASES: Readonly<
	Record<string, { options: ModelPickerOptions; rows?: number; models?: Model[]; refresh?: () => Promise<undefined> }>
> = {
	"full-options": { options: full },
	"minimal-options": { options: {} },
	"short-terminal-no-quick-roles": { options: { ...full, quickRoles: [] }, rows: 10 },
	"refresh-fails": {
		options: full,
		refresh: async () => {
			throw new Error("models.yml: bad provider");
		},
	},
	"no-models": { options: full, models: [] },
};

const action =
	(act: string, value?: string) =>
	(d: Driver): void =>
		void d.emit({ type: "action", key: "", act, mods: [], ...(value !== undefined ? { value } : {}) });
const event =
	(type: "select" | "activate", item: string, key = "") =>
	(d: Driver): void =>
		void d.emit({ type, key, item });

pickerSuite({
	dir: "overlays/model-picker",
	mount(caseName) {
		const spec = CASES[caseName]!;
		const log: string[] = [];
		const settings = source({ default: "demo/demo", smol: "openai/gpt-5.6-mini" }, ["demo/demo", "openai/gpt-5.6"]);
		const models = spec.models ?? MODELS;
		let changed: (() => void) | undefined;
		return {
			view: () => (
				<ModelPicker
					source={settings}
					registry={{ ...registry(models), subscribeCatalogChanges(listener) { changed = listener; return () => { changed = undefined; }; } }}
					scopedModels={models.map(entry => ({ model: entry }))}
					callbacks={{
						onCatalogRefreshed: spec.refresh,
						onPick: (_m, selector, meta) =>
							log.push(`pick:${selector}:${meta.overContext}:${meta.thinkingLevel ?? "-"}`),
						onPickRole: entry => log.push(`role:${entry.role}`),
						onPickTask: (_m, selector) => log.push(`task:${selector}`),
						onKeepThinking: level => log.push(`keep:${level}`),
						onCancel: () => log.push("cancel"),
					}}
					options={spec.options}
					terminalRows={() => spec.rows ?? 40}
				/>
			),
			steps: {
				tick: () => { changed?.(); return Bun.sleep(0); },
				"scope openai": action("scope", "provider:openai"),
				"scope bogus": action("scope", "provider:nope"),
				"select mini": event("select", "openai/gpt-5.6-mini"),
				"level low": action("level", "low"),
				"level bogus": action("level", "bogus"),
				"scope openai again → all": action("scope", "provider:openai"),
				"select tiny (no reasoning)": event("select", "local/tiny"),
				"level on frozen": action("level", "low"),
				"select demo-lite": event("select", "demo/demo-lite"),
				"task on": action("task"),
				"activate in task mode": event("activate", "anthropic/claude-opus-5"),
				"task off": action("task"),
				"typed query": d => {
					d.press("c");
					d.press("l");
				},
				clear: action("clear"),
				"clear empty": action("clear"),
				"activate demo": event("activate", "demo/demo"),
				"foreign key event": event("select", "demo/demo", "elsewhere"),
				close: action("close"),
			},
		};
	},
});


test("a dropped provider stays empty until explicitly widened, and late catalog results cannot restore it", async () => {
	let changed!: () => void;
	const first = Promise.withResolvers<{ model: Model }[]>();
	const second = Promise.withResolvers<{ model: Model }[]>();
	const demo = MODELS.find(model => model.provider === "demo")!;
	const other = MODELS.find(model => model.provider === "openai")!;
	const onPick = vi.fn(() => {});
	let requests = 0;
	const layer = mountLayer(() => ModelPicker({ source: source({}, []), registry: { ...registry([demo, other]),
		subscribeCatalogChanges(listener) { changed = listener; return () => {}; } }, scopedModels: [{ model: demo }, { model: other }],
		callbacks: { onPick, onCancel: () => {}, onCatalogRefreshed: () => ++requests === 1 ? first.promise : second.promise },
	}), { columns: 160, rows: 40 });
	try {
		const root = layer.term.surface.layer()[0]!;
		const scope = (value: string) => bubbleEvent([root], { type: "action", key: "", act: "scope", value, mods: [] });
		expect(requests).toBe(0);
		scope("provider:demo");
		changed(); changed();
		second.resolve([{ model: other }]);
		await second.promise;
		first.resolve([{ model: demo }]);
		await first.promise;
		expect(layer.text(160)).toContain("demo");
		layer.press("enter");
		expect(onPick).not.toHaveBeenCalled();
		scope("all");
		layer.press("enter");
		expect(onPick).toHaveBeenCalledWith(other, other.provider + "/" + other.id, { overContext: false });
	} finally { layer.dispose(); }
});

test("native activation first confirms a quick-role filter and never changes task target while editing", () => {
	const onPickRole = vi.fn(() => {});
	const onPickTask = vi.fn(() => {});
	const layer = mountLayer(() => ModelPicker({ source: source({}, []), registry: registry(MODELS), scopedModels: [],
		options: full, callbacks: { onPickRole, onPickTask, onPick: () => {}, onCancel: () => {} } }), { columns: 160, rows: 40 });
	try {
		const root = layer.term.surface.layer()[0]!;
		layer.handleInput("/@smol");
		bubbleEvent([root], { type: "action", key: "", act: "task", mods: [] });
		const activate = () => bubbleEvent([root], { type: "activate", key: "", item: "@smol" });
		activate();
		expect(onPickRole).not.toHaveBeenCalled();
		activate();
		expect(onPickRole).toHaveBeenCalledWith(quickRoles[1]);
		expect(onPickTask).not.toHaveBeenCalled();
	} finally { layer.dispose(); }
});
