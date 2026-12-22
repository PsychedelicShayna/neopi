import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { beforeAll, describe, expect, test, beforeEach, afterEach } from "bun:test";
import { TSP_KINDS, type TspNode, type TspPickerItem, type TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext } from "../src/native/node";
import { ExtensionDashboard, type ExtensionDashboardRuntime } from "../src/overlays/extensions/extension-dashboard";
import type { LiveToolRecord } from "../src/overlays/extensions/inspector-model";
import type { Extension, ExtensionProvider } from "../src/overlays/extensions/types";
import { initTheme } from "../src/theme";
import { TspHarness } from "./native/tsp-harness";

beforeAll(async () => {
	await initTheme(false);
});

function extension(kind: Extension["kind"], name: string, provider: string): Extension {
	return {
		id: `${kind}:${name}`,
		kind,
		name,
		displayName: name,
		description: `${name} description`,
		path: `/home/u/.omp/${kind}/${name}.md`,
		source: { provider, providerName: provider, level: "user" },
		state: "active",
		raw: { content: `# ${name}` },
	};
}

interface Fixture {
	readonly runtime: ExtensionDashboardRuntime;
	readonly disabled: string[];
}

function fixture(
	extensions: Extension[] = [extension("skill", "alpha", "native"), extension("slash-command", "gamma", "claude")],
): Fixture {
	const disabled: string[] = [];
	const providers: ExtensionProvider[] = [
		{ id: "native", displayName: "OMP", enabled: true, userSourceEnabled: true, foreignUserSource: false },
		{ id: "claude", displayName: "Claude Code", enabled: true, userSourceEnabled: true, foreignUserSource: false },
	];
	const runtime: ExtensionDashboardRuntime = {
		getDisabledExtensions: () => disabled,
		setDisabledExtensions: ids => {
			disabled.splice(0, disabled.length, ...ids);
		},
		getProviders: () => providers,
		loadExtensions: async ids =>
			extensions.map(ext =>
				ids.includes(ext.id) ? { ...ext, state: "disabled", disabledReason: "item-disabled" } : ext,
			),
		toggleProvider: () => true,
		toggleUserSource: () => true,
		persistMcpToggle: async () => {},
		applyMcpToggle: async () => {},
		subscribeMcpChanges: () => [],
	};
	return { runtime, disabled };
}

async function open(fx: Fixture, kinds?: readonly string[]): Promise<TspHarness> {
	const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
	const harness = await TspHarness.start(
		tui => {
			tui.showOverlay(dashboard, { width: "100%", maxHeight: "100%", fullscreen: true });
			dashboard.onRequestRender = () => tui.requestRender();
		},
		kinds ? { kinds } : {},
	);
	await harness.render();
	return harness;
}

function pickerOf(harness: TspHarness): { node: TspNode; props: TspPickerProps } {
	const found = harness.find(node => node.k === "picker");
	if (found?.k !== "picker" || !found.p) throw new Error("no picker sheet");
	return { node: found, props: found.p };
}

const pickerContext: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: false,
	supports: kind => kind === "picker",
	feature: () => false,
};

function describedPicker(dashboard: ExtensionDashboard): TspPickerProps & { items: readonly TspPickerItem[] } {
	const described = dashboard.describe(pickerContext);
	if (described.k !== "picker" || !described.p) throw new Error("no extension picker");
	const items = described.p.items;
	if (!items) throw new Error("extension picker has no items catalogue");
	return { ...described.p, items };
}

describe("ExtensionDashboard native", () => {
	test("is a picker sheet whose row activation toggles like Space and whose scopes switch provider", async () => {
		const fx = fixture();
		const harness = await open(fx);
		expect(harness.tui.nativeFallbackCount).toBe(0);
		const sf = harness.terminal.surface!;
		const sheet = pickerOf(harness);
		const alpha = sheet.props.items?.find(item => item.label === "alpha");
		expect(alpha).toBeDefined();

		harness.event({ ev: "activate", sf, id: sheet.node.id, item: alpha!.id });
		expect(fx.disabled).toEqual(["skill:alpha"]);

		harness.event({ ev: "action", sf, id: sheet.node.id, act: "scope", value: "claude", mods: [] });
		const scoped = pickerOf(harness).props;
		expect(scoped.scope).toBe("claude");
		expect(scoped.items?.map(item => item.label)).toContain("gamma");
		expect(scoped.items?.map(item => item.label)).not.toContain("alpha");
		expect(harness.tui.nativeFallbackCount).toBe(0);
		harness.stop();
	});

	test("without picker it is a page whose list activation toggles the row", async () => {
		const fx = fixture();
		const harness = await open(
			fx,
			TSP_KINDS.filter(kind => kind !== "picker"),
		);
		expect(harness.tui.nativeFallbackCount).toBe(0);
		const list = harness.find(node => node.k === "list");
		const alpha = list?.c?.find(row => row.k === "item" && JSON.stringify(row.p?.label).includes('"alpha"'));
		expect(alpha).toBeDefined();
		harness.event({ ev: "activate", sf: harness.terminal.surface!, id: list!.id, item: alpha!.id });
		expect(fx.disabled).toEqual(["skill:alpha"]);
		harness.stop();
	});

	test("a row switched off stays activatable so a second activation switches it back on", async () => {
		for (const kinds of [undefined, TSP_KINDS.filter(kind => kind !== "picker")]) {
			const fx = fixture();
			const harness = await open(fx, kinds);
			const sf = harness.terminal.surface!;
			const alphaRow = (): { owner: TspNode; id: string; off: boolean; disabled: unknown } => {
				const picker = harness.find(node => node.k === "picker");
				if (picker?.k === "picker" && picker.p) {
					const item = picker.p.items?.find(entry => entry.label === "alpha");
					return { owner: picker, id: item!.id, off: item!.tone === "muted", disabled: item!.disabled };
				}
				const list = harness.find(node => node.k === "list")!;
				const row = list.c!.find(r => r.k === "item" && JSON.stringify(r.p?.label).includes('"alpha"'))!;
				if (row.k !== "item") throw new Error("alpha row is not a list item");
				return {
					owner: list,
					id: row.id,
					off: JSON.stringify(row.p?.label).includes('"dim"'),
					disabled: row.p && "disabled" in row.p ? row.p.disabled : undefined,
				};
			};

			const first = alphaRow();
			harness.event({ ev: "activate", sf, id: first.owner.id, item: first.id });
			expect(fx.disabled).toEqual(["skill:alpha"]);
			// The dashboard refreshes its list asynchronously after a toggle.
			await harness.until(() => alphaRow().off);

			const off = alphaRow();
			expect(off.disabled === undefined || off.disabled === false).toBe(true);
			harness.event({ ev: "activate", sf, id: off.owner.id, item: off.id });
			expect(fx.disabled).toEqual([]);
			harness.stop();
		}
	});
});

describe("ExtensionDashboard menu navigation", () => {
	test("switches provider tabs and list/viewer focus, preserving both viewport states without replay", async () => {
		const alpha = extension("skill", "alpha", "native");
		alpha.raw = { content: Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n") };
		const fx = fixture([alpha, extension("slash-command", "gamma", "claude")]);
		const loadExtensions = fx.runtime.loadExtensions;
		let loads = 0;
		fx.runtime.loadExtensions = async ids => {
			loads++;
			return loadExtensions(ids);
		};
		const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
		dashboard.render(120);
		dashboard.handleInput("j");
		const selected = dashboard.navigationSnapshot().list.selected;
		expect(
			describedPicker(dashboard).items?.find(item => item.id === describedPicker(dashboard).selected)?.label,
		).toBe("alpha");
		dashboard.handleInput("\x0f");
		expect(dashboard.navigationSnapshot().inspector.expanded).toBe(false);
		dashboard.handleInput("\x1be");
		expect(dashboard.navigationSnapshot().inspector.expanded).toBe(true);
		dashboard.render(120);
		dashboard.handleInput("\t");
		expect(dashboard.navigationSnapshot().pane).toBe("inspector");
		expect(describedPicker(dashboard).focus).toBe("preview");
		dashboard.handleInput("j");
		expect(dashboard.navigationSnapshot().inspectorViewport).toMatchObject({ scrollOffset: 1 });
		dashboard.handleInput("\x05");
		expect(dashboard.navigationSnapshot().inspectorViewport).toMatchObject({ scrollOffset: 2 });
		dashboard.handleInput("\x04");
		expect(dashboard.navigationSnapshot().inspectorViewport).not.toMatchObject({ scrollOffset: 2 });
		dashboard.handleInput("\x15");
		expect(dashboard.navigationSnapshot().inspectorViewport).toMatchObject({ scrollOffset: 2 });
		dashboard.handleInput("\x1b[6~");
		dashboard.handleInput("\x1b[5~");
		expect(dashboard.navigationSnapshot().inspectorViewport).toMatchObject({ scrollOffset: 2 });
		expect(dashboard.navigationSnapshot().list.selected).toBe(selected);
		dashboard.handleInput(" ");
		expect(fx.disabled).toEqual([]);
		const saved = dashboard.navigationSnapshot();
		dashboard.handleInput("G");
		dashboard.handleInput("g");
		dashboard.handleInput("g");
		expect(dashboard.navigationSnapshot().inspectorViewport).toMatchObject({ scrollOffset: 0 });
		dashboard.handleInput("\x10");
		expect(dashboard.navigationSnapshot().pane).toBe("list");
		dashboard.handleInput("l");
		expect(describedPicker(dashboard).scope).not.toBe("all");
		dashboard.handleInput("h");
		expect(describedPicker(dashboard).scope).toBe("all");
		dashboard.restoreNavigation(saved);
		dashboard.render(120);
		expect(dashboard.navigationSnapshot()).toEqual(saved);
		expect(loads).toBe(1);
		expect(fx.disabled).toEqual([]);
		dashboard.handleInput("\x0e");
		expect(dashboard.navigationSnapshot().pane).toBe("list");
		dashboard.dispose();
	});

	test("keeps query typing literal and native Close leaves a focused field before closing", async () => {
		const fx = fixture();
		const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
		let closes = 0;
		dashboard.onClose = () => closes++;
		for (const char of "/alpha h/l") dashboard.handleInput(char);
		expect(dashboard.navigationSnapshot().provider).toBe("all");
		expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "alpha h/l", focused: true });
		expect(describedPicker(dashboard).actions?.find(action => action.id === "close")?.label).toBe("Back to list");
		expect(describedPicker(dashboard).actions?.find(action => action.id === "toggle")?.keys).toBeUndefined();
		dashboard.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(closes).toBe(0);
		expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "", focused: false });
		expect(describedPicker(dashboard).actions?.find(action => action.id === "close")?.label).toBe("Close");
		dashboard.handleInput("/");
		dashboard.handleInput("\t");
		expect(dashboard.navigationSnapshot().pane).toBe("list");
		expect(dashboard.navigationSnapshot().list.search.focused).toBe(true);
		dashboard.handleInput("\n");
		dashboard.handleInput("\t");
		expect(dashboard.navigationSnapshot().pane).toBe("inspector");
		expect(dashboard.navigationSnapshot().list.search.focused).toBe(false);
		dashboard.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(closes).toBe(1);
		expect(fx.disabled).toEqual([]);
	});

	test("cancels unconfirmed status searches and retains the last confirmed regex", async () => {
		const fx = fixture([extension("skill", "alpha", "native"), extension("skill", "beta", "native")]);
		const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
		try {
			for (const char of "/alpha") dashboard.handleInput(char);
			expect(describedPicker(dashboard).items.map(item => item.label)).toEqual(["alpha"]);
			expect(dashboard.navigationSnapshot().list.search.query).toBe("");
			dashboard.handleInput("\x1b");
			dashboard.handleInput("\x1b");
			expect(describedPicker(dashboard).items.map(item => item.label)).toEqual(["alpha", "beta"]);
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "", focused: false });

			for (const char of "//beta") dashboard.handleInput(char);
			dashboard.handleInput("\r");
			expect(describedPicker(dashboard).items.map(item => item.label)).toEqual(["beta"]);
			dashboard.handleInput("/");
			dashboard.handleInput("\x15");
			dashboard.handleInput("alpha");
			expect(describedPicker(dashboard).items.map(item => item.label)).toEqual(["alpha"]);
			dashboard.handleInput("\x1b");
			dashboard.handleInput("\x1b");
			expect(describedPicker(dashboard).items.map(item => item.label)).toEqual(["beta"]);
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({
				value: "/beta",
				query: "/beta",
				focused: false,
			});
			expect(fx.disabled).toEqual([]);
		} finally {
			dashboard.dispose();
		}
	});

	test("keeps Vim search editing in normal mode after changing a status pattern", async () => {
		const dashboard = await ExtensionDashboard.create({ runtime: fixture().runtime, terminalHeight: 30 });
		try {
			for (const char of "/alpha") dashboard.handleInput(char);
			dashboard.handleInput("\x1b");
			dashboard.handleInput("0");
			dashboard.handleInput("x");
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "lpha", cursor: 0 });
			dashboard.handleInput("x");
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "pha", cursor: 0, query: "" });
			dashboard.handleInput("\x1b");
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "", focused: false });
		} finally {
			dashboard.dispose();
		}
	});

	test("native row selection cancels a draft without leaving stale filtered rows", async () => {
		const fx = fixture([extension("skill", "alpha", "native"), extension("skill", "beta", "native")]);
		const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
		try {
			for (const char of "/beta") dashboard.handleInput(char);
			const [item] = describedPicker(dashboard).items;
			if (!item) throw new Error("filtered extension picker has no beta row");
			dashboard.handleNativeEvent({ type: "select", key: "", item: item.id });
			expect(describedPicker(dashboard).items.map(item => item.label)).toEqual(["alpha", "beta"]);
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({
				value: "",
				query: "",
				focused: false,
			});
			expect(dashboard.navigationSnapshot().list.selected).toContain("skill:beta");
			expect(fx.disabled).toEqual([]);
		} finally {
			dashboard.dispose();
		}
	});

	test("blocks history for MCP mutations but not their read-only refresh tail", async () => {
		const server = extension("mcp", "server", "native");
		const fx = fixture([server]);
		const persisted = Promise.withResolvers<void>();
		const refreshed = Promise.withResolvers<Extension[]>();
		let loads = 0;
		let applies = 0;
		fx.runtime.loadExtensions = async () => (++loads === 1 ? [server] : refreshed.promise);
		fx.runtime.persistMcpToggle = () => persisted.promise;
		fx.runtime.applyMcpToggle = async () => {
			applies++;
		};
		const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
		dashboard.handleInput("G");
		dashboard.handleInput(" ");
		expect(dashboard.blocksMenuHistory).toBe(true);
		persisted.resolve();
		await Bun.sleep(0);
		expect(applies).toBe(1);
		expect(loads).toBe(2);
		expect(dashboard.blocksMenuHistory).toBe(false);
		refreshed.resolve([server]);
		await Bun.sleep(0);
		dashboard.dispose();
	});

	test("persists rule toggles before awaiting the live session refresh", async () => {
		const fx = fixture([extension("rule", "guard", "native")]);
		const applied: string[][] = [];
		const pending = Promise.withResolvers<void>();
		fx.runtime.onRulesChanged = async () => {
			applied.push([...fx.disabled]);
			await pending.promise;
		};
		const dashboard = await ExtensionDashboard.create({ runtime: fx.runtime, terminalHeight: 30 });
		try {
			dashboard.handleInput("G");
			dashboard.handleInput(" ");
			expect(applied).toEqual([["rule:guard"]]);
			expect(dashboard.blocksMenuHistory).toBe(true);
			pending.resolve();
			await Bun.sleep(0);
			expect(dashboard.blocksMenuHistory).toBe(false);
			dashboard.handleInput(" ");
			await Bun.sleep(0);
			expect(applied).toEqual([["rule:guard"], []]);
		} finally {
			pending.resolve();
			dashboard.dispose();
		}
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});

describe("ExtensionDashboard live tool frames", () => {
	function toolExtension(name: string): Extension {
		return {
			id: `tool:${name}`,
			kind: "tool",
			name,
			displayName: name,
			description: `${name} custom tool`,
			path: `/home/u/.omp/tools/${name}.ts`,
			source: { provider: "native", providerName: "OMP", level: "user" },
			state: "active",
			raw: { name, path: `/home/u/.omp/tools/${name}.ts` },
		};
	}

	function liveTools(record: LiveToolRecord) {
		const source = {
			record,
			reads: 0,
			getLiveTool: (name: string) => (name === source.record.name ? source.record : undefined),
			listLiveTools: () => {
				source.reads++;
				return [source.record];
			},
		};
		return source;
	}

	test("does not enumerate live tools for frames without a tool row or tool inspector", async () => {
		const source = liveTools({ name: "gmail_send" });
		const dashboard = await ExtensionDashboard.create({
			runtime: fixture().runtime,
			terminalHeight: 30,
			toolSource: source,
		});
		for (let i = 0; i < 3; i++) {
			dashboard.render(120);
			dashboard.handleInput("\x1b[B");
		}
		describedPicker(dashboard);
		expect(source.reads).toBe(0);
	});

	test("shares one enumeration per ANSI frame and shows a changed tool on the next frame", async () => {
		const source = liveTools({ name: "gmail_send", description: "Send mail" });
		const dashboard = await ExtensionDashboard.create({
			runtime: fixture([toolExtension("gmail_send")]).runtime,
			terminalHeight: 30,
			toolSource: source,
		});
		const first = dashboard.render(120).map(Bun.stripANSI).join("\n");
		expect(source.reads).toBe(1);
		expect(first).toContain("Send mail");
		expect(first).not.toContain("hidden");

		source.record = { name: "gmail_send", description: "Send drafts", hidden: true };
		const next = dashboard.render(120).map(Bun.stripANSI).join("\n");
		expect(source.reads).toBe(2);
		expect(next).toContain("Send drafts");
		expect(next).toContain("hidden");
	});

	test("rebuilds the native sheet when a read tool changes under the same name", async () => {
		const source = liveTools({ name: "gmail_send", description: "Send mail" });
		const dashboard = await ExtensionDashboard.create({
			runtime: fixture([toolExtension("gmail_send")]).runtime,
			terminalHeight: 30,
			toolSource: source,
		});
		const first = dashboard.describe(pickerContext);
		expect(JSON.stringify(first)).toContain("Send mail");
		expect(dashboard.describe(pickerContext)).toBe(first);

		source.record = { name: "gmail_send", description: "Send drafts" };
		const next = dashboard.describe(pickerContext);
		expect(next).not.toBe(first);
		expect(JSON.stringify(next)).toContain("Send drafts");
		expect(JSON.stringify(next)).not.toContain("Send mail");
	});
});
