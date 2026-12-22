import { afterEach, describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { createRoot, resolveChildren, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { modelScene } from "../../../src/ui/setup/scenes/model";
import type { SetupHost, SceneResult } from "../../../src/ui/setup/types";
import { corpusModel as model, fakeHost, sceneContext } from "./host";
import { findKind } from "./harness";

const DOWN = "\x1b[B";
const ENTER = "\r";
const env = corpusEnvironment("dark");
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanups.splice(0)) dispose();
	setNativeRenderingForTest(false);
});

function mount(
	models: Model[],
	selectModel: SetupHost["selectModel"],
	refreshModels: SetupHost["refreshModels"] = async () => {},
) {
	setNativeRenderingForTest(true);
	return createRoot(dispose => {
		const results: SceneResult[] = [];
		const finished = Promise.withResolvers<SceneResult>();
		const host = fakeHost({ models });
		Object.assign(host, { selectModel, refreshModels });
		const view = modelScene.mount({
			...sceneContext(host, 18),
			finish: result => {
				results.push(result);
				finished.resolve(result);
			},
		});
		cleanups.push(() => {
			view.dispose?.();
			dispose();
		});
		const root = resolveChildren(view.body)()[0]!;
		const scene = {
			root,
			onMount: view.onMount,
			press(raw: string) {
				const target = view.focusTarget?.(root) ?? root;
				bubbleKey(pathTo([root], target), decodeKey(raw, { kitty: false, backspaceIsCtrl: false })!);
			},
		};
		return { scene, results, finished: finished.promise };
	});
}

function sheet(scene: { root: UiNode }): TspPickerProps {
	const picker = findKind(scene.root, "picker");
	expect(picker).toBeDefined();
	return picker!.props() as TspPickerProps;
}

function rowIds(props: TspPickerProps): string[] {
	return (props.order ?? []).filter((entry): entry is string => typeof entry === "string");
}

const LOADING = "Discovering available models…";
const EMPTY = "No models yet. Skip this step and run /login to sign in to a provider.";
const FAILURE = "Error: fixture discovery failed";

function expectUnlisted(scene: { root: UiNode }, message: string, state?: "loading" | "error"): void {
	const picker = sheet(scene);
	expect(picker).toMatchObject({ query: "one", selected: null, order: [] });
	expect(picker.state).toBe(state);
	expect(picker.message).toBe(state ? message : undefined);
	expect(picker.empty).toBe(state ? undefined : message);
	expect(picker.actions?.some(action => action.id === "save")).toBe(false);

	setNativeRenderingForTest(false);
	const list = findKind(scene.root, "list");
	expect(list).toBeDefined();
	expect((list!.props() as { selected?: string }).selected ?? null).toBeNull();
	const native = describeTree(scene.root, env, 120);
	const ansi = Bun.stripANSI(paintNode(env, scene.root, 120).rows.join("\n"));
	setNativeRenderingForTest(true);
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

		for (let i = 0; i < 35; i++) scene.press(DOWN);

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
		for (const key of "/one") scene.press(key);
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
		for (const key of "/one") scene.press(key);
		scene.press(ENTER);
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
		scene.press(ENTER);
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
		for (const key of "/re:(") scene.press(key);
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
		scene.press(ENTER);
		expect(refreshes).toBe(1);
		scene.press("\x03");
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

		scene.press(ENTER);
		failure.reject(new Error("config is read-only"));
		// The scene awaited the save first, so its error handling has run once this settles.
		await failure.promise.catch(() => {});
		const failed = sheet(scene);
		expect(results).toEqual([]);
		expect(rowIds(failed)).toHaveLength(2);
		expect(JSON.stringify(failed.subtitle)).toContain("config is read-only");
		expect(failed.actions?.find(action => action.primary)?.disabled).toBeUndefined();

		scene.press(ENTER);
		expect(await finished).toBe("done");
		expect(saved).toEqual([failed.selected!, failed.selected!]);
		expect(results).toEqual(["done"]);
	});
});
