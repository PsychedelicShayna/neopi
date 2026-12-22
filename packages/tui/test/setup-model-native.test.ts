import { beforeAll, describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspNode, TspPickerProps } from "@oh-my-pi/pi-wire";
import { TspDocument } from "../src/native/apply";
import type { DescribeContext, NativeNode } from "../src/native/node";
import { Reconciler } from "../src/native/reconcile";
import { spansLine } from "../src/native/spans";
import type { ModelBrowserSource } from "../src/overlays/model-browser";
import { modelSetupScene } from "../src/setup/scenes/model";
import type { SetupHost, SetupSceneController, SetupSceneResult } from "../src/setup/scenes/types";
import { initTheme } from "../src/theme";

const cx: DescribeContext = { cols: 120, reduceMotion: false, dark: true, supports: () => true, feature: () => true };
const withoutPicker: DescribeContext = { ...cx, supports: kind => kind !== "picker" };
const DOWN = "\x1b[B";
const ENTER = "\r";

beforeAll(async () => {
	await initTheme(false);
});

function model(provider: string, id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});
}

const source: ModelBrowserSource = {
	revision: 0,
	defaultThinkingLevel: "off",
	modelProviderOrder: [],
	knownRoleIds: ["default"],
	mruOrder: [],
	modelPerf: new Map(),
	getRoleInfo: role => ({ tag: role, name: `${role} role`, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: (value, models) => ({
		model: models.find(candidate => `${candidate.provider}/${candidate.id}` === value),
		explicitThinkingLevel: false,
	}),
	getModelRole: () => undefined,
};

interface Mounted {
	scene: SetupSceneController;
	results: SetupSceneResult[];
	/** Settles on the scene's first `finish`. */
	finished: Promise<SetupSceneResult>;
}

function mount(
	models: Model[],
	selectModel: SetupHost["selectModel"],
	refreshModels: SetupHost["refreshModels"] = async () => {},
): Mounted {
	const results: SetupSceneResult[] = [];
	const finished = Promise.withResolvers<SetupSceneResult>();
	const ctx = {
		modelSource: source,
		getModels: () => ({ available: models, all: models, current: undefined }),
		refreshModels,
		selectModel,
	} as unknown as SetupHost;
	const scene = modelSetupScene.mount({
		ctx,
		requestRender() {},
		finish: result => {
			results.push(result);
			finished.resolve(result);
		},
		setFocus() {},
		restoreFocus() {},
	});
	return { scene, results, finished: finished.promise };
}

/** The picker sheet the scene presents (hoisted out of its page column by the reconciler). */
function sheet(scene: SetupSceneController): TspPickerProps {
	const root = scene.describe?.(cx);
	const picker = root?.c?.find((child): child is NativeNode => "k" in child && child.k === "picker");
	expect(picker).toBeDefined();
	return picker!.p as TspPickerProps;
}

function rowIds(props: TspPickerProps): string[] {
	return (props.order ?? []).filter((entry): entry is string => typeof entry === "string");
}

function fallback(scene: SetupSceneController): TspNode {
	const doc = new TspDocument("s:setup");
	const reconciler = new Reconciler(doc.surface);
	const ops = reconciler.reconcile({ main: [scene], dock: [], layer: [] }, withoutPicker);
	expect(doc.applyFrame({ sf: doc.surface, s: 1, ops })).toEqual([]);
	return doc.snapshot();
}

function findList(root: TspNode): Extract<TspNode, { k: "list" }> | undefined {
	if (root.k === "list") return root;
	for (const child of root.c ?? []) {
		const list = findList(child);
		if (list) return list;
	}
	return undefined;
}

const LOADING = "Discovering available models…";
const EMPTY = "No models yet. Skip this step and run /login to sign in to a provider.";
const FAILURE = "Error: fixture discovery failed";

function expectUnlisted(scene: SetupSceneController, message: string, state?: "loading" | "error"): void {
	const picker = sheet(scene);
	expect(picker).toMatchObject({ query: "one", selected: null, order: [] });
	expect(picker.state).toBe(state);
	expect(picker.message).toBe(state ? message : undefined);
	expect(picker.empty).toBe(state ? undefined : message);
	expect(picker.actions?.some(action => action.id === "save")).toBe(false);

	const native = fallback(scene);
	const list = findList(native);
	expect(list).toBeDefined();
	expect(list?.p?.selected ?? null).toBeNull();
	const empty = list?.p?.empty;
	expect(empty ? Bun.stripANSI(spansLine(empty)) : undefined).toBe(message);
	const ansi = Bun.stripANSI(scene.render(120).join("\n"));
	for (const rendered of [ansi, JSON.stringify(native), JSON.stringify(picker)]) {
		expect(rendered.split(message)).toHaveLength(2);
		for (const other of [LOADING, EMPTY, FAILURE]) {
			if (other !== message) expect(rendered).not.toContain(other);
		}
	}
}

describe("setup model scene", () => {
	it("keeps the sheet's selection on the row the keyboard moved to, past the first screen", async () => {
		const models = Array.from({ length: 40 }, (_, i) =>
			model(i < 20 ? "alpha" : "beta", `m-${String(i).padStart(2, "0")}`),
		);
		const { scene } = mount(models, async () => {});
		await scene.onMount?.();
		const rows = rowIds(sheet(scene));
		expect(sheet(scene).selected).toBe(rows[0]);

		for (let i = 0; i < 35; i++) scene.handleInput?.(DOWN);

		expect(sheet(scene).selected).toBe(rows[35]);
	});

	it.each(["failure", "empty"] as const)("keeps discovery state while a valid query is typed: %s", async result => {
		const discovery = Promise.withResolvers<void>();
		const { scene } = mount(
			[],
			async () => {},
			() => discovery.promise,
		);
		const mounted = scene.onMount?.();
		for (const key of "/one") scene.handleInput?.(key);
		expectUnlisted(scene, LOADING, "loading");

		if (result === "failure") discovery.reject(new Error("fixture discovery failed"));
		else discovery.resolve();
		await mounted;
		expectUnlisted(scene, result === "failure" ? FAILURE : EMPTY, result === "failure" ? "error" : undefined);
	});

	it("keeps a cached match selectable even if discovery fails", async () => {
		const discovery = Promise.withResolvers<void>();
		const saved: string[] = [];
		const { scene, finished } = mount(
			[model("alpha", "one")],
			async (_model, selector) => {
				saved.push(selector);
			},
			() => discovery.promise,
		);
		const mounted = scene.onMount?.();
		for (const key of "/one") scene.handleInput?.(key);
		scene.handleInput?.(ENTER);
		const pending = sheet(scene);
		expect(rowIds(pending)).toEqual(["alpha/one"]);
		expect(pending.state).toBeUndefined();
		expect(pending.selected).toBe("alpha/one");

		discovery.reject(new Error("fixture discovery failed"));
		await mounted;
		const failed = sheet(scene);
		expect(failed.state).toBeUndefined();
		expect(rowIds(failed)).toEqual(["alpha/one"]);
		expect(JSON.stringify(failed.subtitle)).toContain("fixture discovery failed");
		expect(failed.actions?.find(action => action.primary)?.id).toBe("save");
		scene.handleInput?.(ENTER);
		expect(await finished).toBe("done");
		expect(saved).toEqual(["alpha/one"]);
	});

	it("shows an invalid regex instead of discovery loading or failure while editing", async () => {
		const discovery = Promise.withResolvers<void>();
		let refreshes = 0;
		const { scene } = mount(
			[],
			async () => {},
			() => {
				refreshes++;
				return discovery.promise;
			},
		);
		const mounted = scene.onMount?.();
		expect(sheet(scene).state).toBe("loading");
		for (const key of "/re:(") scene.handleInput?.(key);
		expect(sheet(scene)).toMatchObject({ state: "error", message: expect.stringMatching(/invalid regex/i) });
		discovery.reject(new Error("fixture discovery failed"));
		await mounted;
		const invalid = sheet(scene);
		expect(invalid).toMatchObject({
			state: "error",
			message: expect.stringMatching(/invalid regex/i),
			order: [],
			selected: null,
		});
		expect(invalid.actions?.map(action => action.id)).toEqual(["skip"]);
		scene.handleInput?.(ENTER);
		expect(refreshes).toBe(1);
		scene.handleInput?.("\x03");
		expect(sheet(scene)).toMatchObject({ state: "error", message: FAILURE });
		expect(sheet(scene).actions?.map(action => action.id)).toContain("retry");
	});

	it("keeps the scene and its list on a failed save, then saves on the next Enter", async () => {
		const models = [model("alpha", "one"), model("alpha", "two")];
		const failure = Promise.withResolvers<void>();
		const saves = [failure.promise, Promise.resolve()];
		const saved: string[] = [];
		const { scene, results, finished } = mount(models, (_model, selector) => {
			saved.push(selector);
			return saves.shift()!;
		});
		await scene.onMount?.();

		scene.handleInput?.(ENTER);
		failure.reject(new Error("config is read-only"));
		// The scene awaited the save first, so its error handling has run once this settles.
		await failure.promise.catch(() => {});
		const failed = sheet(scene);
		expect(results).toEqual([]);
		expect(rowIds(failed)).toHaveLength(2);
		expect(JSON.stringify(failed.subtitle)).toContain("config is read-only");
		expect(failed.actions?.find(action => action.primary)?.disabled).toBeUndefined();

		scene.handleInput?.(ENTER);
		expect(await finished).toBe("done");
		expect(saved).toEqual([failed.selected!, failed.selected!]);
		expect(results).toEqual(["done"]);
	});
});
