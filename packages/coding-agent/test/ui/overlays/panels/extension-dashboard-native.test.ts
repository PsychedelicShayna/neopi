import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { TSP_KINDS, type TspPickerProps } from "@oh-my-pi/pi-wire";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { ExtensionDashboard } from "../../../../src/ui/overlays/panels/extensions-dashboard";
import {
	ExtensionDashboardModel,
	type ExtensionDashboardRuntime,
} from "../../../../src/ui/overlays/panels/extensions-dashboard-model";
import type { LiveToolRecord, ToolRuntimeSource } from "../../../../src/ui/overlays/panels/extensions-data";
import type { Extension, ExtensionProvider } from "../../../../src/extensibility/inventory/types";
import { key } from "../../composer/harness";
import { nativeShell } from "../../../helpers/native-shell";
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
		{ id: "native", displayName: "OMP", enabled: true },
		{ id: "claude", displayName: "Claude Code", enabled: true },
	];
	const runtime: ExtensionDashboardRuntime = {
		getDisabledExtensions: () => disabled,
		getToggleBlocks: () => ({ ids: new Map() }),
		setExtensionDisabled: (id, value) => {
			const index = disabled.indexOf(id);
			if (value && index < 0) disabled.push(id);
			if (!value && index >= 0) disabled.splice(index, 1);
		},
		getProviders: () => providers,
		loadExtensions: async ids =>
			extensions.map(ext =>
				ids.includes(ext.id) ? { ...ext, state: "disabled", disabledReason: "item-disabled" } : ext,
			),
		toggleProvider: () => true,
		persistMcpToggle: async () => {},
		applyMcpToggle: async () => {},
		subscribeMcpChanges: () => [],
	};
	return { runtime, disabled };
}

const terminal = { size: () => ({ columns: 120, rows: 30 }), theme: currentTheme };
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanups.splice(0).reverse()) dispose();
});
async function modelFor(fx: Fixture, toolSource?: ToolRuntimeSource) {
	const model = await ExtensionDashboardModel.create({ runtime: fx.runtime, terminal, toolSource });
	cleanups.push(() => model.dispose());
	return model;
}
async function open(fx: Fixture, picker = true, toolSource?: ToolRuntimeSource) {
	const ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(k => picker || k !== "picker") });
	const model = await modelFor(fx, toolSource);
	ui.shell.overlays.show(() => ExtensionDashboard({ model }));
	const root = () => ui.node(picker ? "picker" : "list");
	const shown = () => root().p as unknown as TspPickerProps;
	const row = () => {
		if (picker) {
			const item = shown().items?.find(i => i.label === "alpha");
			if (!item) throw Error("missing alpha");
			return { id: item.id, off: item.tone === "muted", disabled: item.disabled };
		}
		const item = ui.children(root()).find(x => JSON.stringify(x.p.label).includes("alpha"));
		if (!item) throw Error("missing alpha");
		return { id: item.id, off: JSON.stringify(item.p.label).includes("dim"), disabled: item.p.disabled };
	};
	const activate = () => ui.send({ ev: "activate", sf: ui.sf, id: root().id, item: row().id });
	return { ...ui, model, shown, row, activate, root };
}
function render(model: ExtensionDashboardModel) {
	return createRoot(dispose => {
		cleanups.push(dispose);
		const node = ExtensionDashboard({ model });
		if (!isUiNode(node)) throw Error();
		const env = corpusEnvironment("dark");
		return () =>
			paintNode(env, node, 120, 30)
				.rows.map(line => Bun.stripANSI(line))
				.join("\n");
	});
}
function press(model: ExtensionDashboardModel, raw: string) {
	if (raw.startsWith("\x1b")) model.key(key(raw));
	else for (const ch of raw) model.key(key(ch));
}

describe("ExtensionDashboard native", () => {
	test("is a picker sheet whose row activation toggles like Space and whose scopes switch provider", async () => {
		const fx = fixture();
		await using h = await open(fx);
		expect(h.root().k).toBe("picker");
		h.activate();
		expect(fx.disabled).toEqual(["skill:alpha"]);
		h.send({ ev: "action", sf: h.sf, id: h.root().id, act: "scope", value: "claude" });
		expect(h.shown().scope).toBe("claude");
		expect(h.shown().items?.map(i => i.label)).toContain("gamma");
		expect(h.shown().items?.map(i => i.label)).not.toContain("alpha");
	});
	test("without picker it is a page whose list activation toggles the row", async () => {
		const fx = fixture();
		await using h = await open(fx, false);
		expect(h.root().k).toBe("list");
		h.activate();
		expect(fx.disabled).toEqual(["skill:alpha"]);
	});
	test("a row switched off stays activatable so a second activation switches it back on", async () => {
		for (const picker of [true, false]) {
			const fx = fixture();
			await using h = await open(fx, picker);
			h.activate();
			expect(fx.disabled).toEqual(["skill:alpha"]);
			await Bun.sleep(0);
			expect(h.row().off).toBeTrue();
			expect(h.row().disabled ?? false).toBe(false);
			h.activate();
			expect(fx.disabled).toEqual([]);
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
		await using h = await open(fx);
		const dashboard = h.model;
		const paint = render(dashboard);
		paint();
		press(dashboard, "j");
		const selected = dashboard.navigationSnapshot().list.selected;
		expect(h.shown().items?.find(item => item.id === h.shown().selected)?.label).toBe("alpha");
		press(dashboard, "\x0f");
		expect(dashboard.navigationSnapshot().expanded).toBe(false);
		press(dashboard, "\x1be");
		expect(dashboard.navigationSnapshot().expanded).toBe(true);
		paint();
		press(dashboard, "\t");
		expect(dashboard.navigationSnapshot().pane).toBe("inspector");
		expect(h.shown().focus).toBe("preview");
		press(dashboard, "j");
		expect(dashboard.navigationSnapshot().scroll).toBe(1);
		press(dashboard, "\x05");
		expect(dashboard.navigationSnapshot().scroll).toBe(2);
		press(dashboard, "\x04");
		expect(dashboard.navigationSnapshot().scroll).not.toBe(2);
		press(dashboard, "\x15");
		expect(dashboard.navigationSnapshot().scroll).toBe(2);
		press(dashboard, "\x1b[6~");
		press(dashboard, "\x1b[5~");
		expect(dashboard.navigationSnapshot().scroll).toBe(2);
		expect(dashboard.navigationSnapshot().list.selected).toBe(selected);
		press(dashboard, " ");
		expect(fx.disabled).toEqual([]);
		const saved = dashboard.navigationSnapshot();
		press(dashboard, "G");
		press(dashboard, "g");
		press(dashboard, "g");
		expect(dashboard.navigationSnapshot().scroll).toBe(0);
		press(dashboard, "\x10");
		expect(dashboard.navigationSnapshot().pane).toBe("list");
		press(dashboard, "l");
		expect(h.shown().scope).not.toBe("all");
		press(dashboard, "h");
		expect(h.shown().scope).toBe("all");
		dashboard.restoreNavigation(saved);
		paint();
		expect(dashboard.navigationSnapshot()).toEqual(saved);
		expect(loads).toBe(1);
		expect(fx.disabled).toEqual([]);
		press(dashboard, "\x0e");
		expect(dashboard.navigationSnapshot().pane).toBe("list");
		dashboard.dispose();
	});

	test("keeps query typing literal and native Close leaves a focused field before closing", async () => {
		const fx = fixture();
		await using h = await open(fx);
		const dashboard = h.model;
		let closes = 0;
		dashboard.options.onClose = () => closes++;
		for (const char of "/alpha h/l") press(dashboard, char);
		expect(dashboard.navigationSnapshot().provider).toBe("all");
		expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "alpha h/l", focused: true });
		expect(h.shown().actions?.find(action => action.id === "close")?.label).toBe("Back to list");
		expect(h.shown().actions?.find(action => action.id === "toggle")?.keys).toBeUndefined();
		h.send({ ev: "action", sf: h.sf, id: h.root().id, act: "close" });
		expect(closes).toBe(0);
		expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "", focused: false });
		expect(h.shown().actions?.find(action => action.id === "close")?.label).toBe("Close");
		press(dashboard, "/");
		press(dashboard, "\t");
		expect(dashboard.navigationSnapshot().pane).toBe("list");
		expect(dashboard.navigationSnapshot().list.search.focused).toBe(true);
		press(dashboard, "\n");
		press(dashboard, "\t");
		expect(dashboard.navigationSnapshot().pane).toBe("inspector");
		expect(dashboard.navigationSnapshot().list.search.focused).toBe(false);
		h.send({ ev: "action", sf: h.sf, id: h.root().id, act: "close" });
		expect(closes).toBe(1);
		expect(fx.disabled).toEqual([]);
	});

	test("cancels unconfirmed status searches and retains the last confirmed regex", async () => {
		const fx = fixture([extension("skill", "alpha", "native"), extension("skill", "beta", "native")]);
		await using h = await open(fx);
		const dashboard = h.model;
		try {
			for (const char of "/alpha") press(dashboard, char);
			expect(h.shown().items?.map(item => item.label)).toEqual(["alpha"]);
			expect(dashboard.navigationSnapshot().list.search.query).toBe("");
			press(dashboard, "\x1b");
			press(dashboard, "\x1b");
			expect(h.shown().items?.map(item => item.label)).toEqual(["alpha", "beta"]);
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "", focused: false });

			for (const char of "//beta") press(dashboard, char);
			press(dashboard, "\r");
			expect(h.shown().items?.map(item => item.label)).toEqual(["beta"]);
			press(dashboard, "/");
			press(dashboard, "\x15");
			press(dashboard, "alpha");
			expect(h.shown().items?.map(item => item.label)).toEqual(["alpha"]);
			press(dashboard, "\x1b");
			press(dashboard, "\x1b");
			expect(h.shown().items?.map(item => item.label)).toEqual(["beta"]);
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
		const dashboard = await modelFor(fixture());
		try {
			for (const char of "/alpha") press(dashboard, char);
			press(dashboard, "\x1b");
			press(dashboard, "0");
			press(dashboard, "x");
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "lpha", cursor: 0 });
			press(dashboard, "x");
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "pha", cursor: 0, query: "" });
			press(dashboard, "\x1b");
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({ value: "", focused: false });
		} finally {
			dashboard.dispose();
		}
	});

	test("native row selection cancels a draft without leaving stale filtered rows", async () => {
		const fx = fixture([extension("skill", "alpha", "native"), extension("skill", "beta", "native")]);
		await using h = await open(fx);
		const dashboard = h.model;
		try {
			h.type("/beta");
			const [item] = h.shown().items ?? [];
			expect(item?.label).toBe("beta");
			if (!item) throw new Error("filtered extension picker has no beta row");
			h.send({ ev: "select", sf: h.sf, id: h.root().id, item: item.id });
			expect(dashboard.searchQuery).toBe("");
			expect(h.shown().items?.map(item => item.label)).toEqual(["alpha", "beta"]);
			expect(dashboard.navigationSnapshot().list.search).toMatchObject({
				value: "",
				query: "",
				focused: false,
			});
			expect(dashboard.navigationSnapshot().list.selected).toBe(item.id);
			expect(h.shown().selected).toBe(item.id);
			expect(dashboard.list.selectedExtension()?.id).toBe("skill:beta");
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
		const dashboard = await modelFor(fx);
		press(dashboard, "G");
		press(dashboard, " ");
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

	test("persists rule toggles before awaiting the dashboard reload", async () => {
		const fx = fixture([extension("rule", "guard", "native")]);
		const applied: string[][] = [];
		const pending = Promise.withResolvers<void>();
		const dashboard = await modelFor(fx);
		const load = fx.runtime.loadExtensions;
		fx.runtime.loadExtensions = async ids => {
			applied.push([...fx.disabled]);
			await pending.promise;
			return load(ids);
		};
		try {
			press(dashboard, "G");
			press(dashboard, " ");
			expect(applied).toEqual([["rule:guard"]]);
			expect(dashboard.blocksMenuHistory).toBe(true);
			pending.resolve();
			await Bun.sleep(0);
			expect(dashboard.blocksMenuHistory).toBe(false);
			press(dashboard, " ");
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
		const listeners = new Set<() => void>();
		const source = {
			subscribe: (fn: () => void) => {
				listeners.add(fn);
				return () => {
					listeners.delete(fn);
				};
			},
			change(next: LiveToolRecord) {
				source.record = next;
				for (const fn of listeners) fn();
			},
			listeners,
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
		await using h = await open(fixture(), true, source);
		const paint = render(h.model);
		for (let i = 0; i < 3; i++) {
			paint();
			h.type("\x1b[B");
		}
		h.shown();
		expect(source.reads).toBe(0);
	});
	test("shares one enumeration per ANSI frame and shows a changed tool on the next frame", async () => {
		const source = liveTools({ name: "gmail_send", description: "Send mail" });
		const m = await modelFor(fixture([toolExtension("gmail_send")]), source);
		const paint = render(m);
		const first = paint();
		expect(source.reads).toBe(1);
		expect(first).toContain("Send mail");
		expect(first).not.toContain("hidden");
		source.change({ name: "gmail_send", description: "Send drafts", hidden: true });
		const next = paint();
		expect(source.reads).toBe(2);
		expect(next).toContain("Send drafts");
		expect(next).toContain("hidden");
	});
	test("rebuilds the native sheet when a read tool changes under the same name", async () => {
		const source = liveTools({ name: "gmail_send", description: "Send mail" });
		await using h = await open(fixture([toolExtension("gmail_send")]), true, source);
		const shown = () => JSON.stringify(h.tree(h.root().id));
		const first = shown();
		expect(first).toContain("Send mail");
		const reads = source.reads;
		expect(reads).toBe(1);
		expect(shown()).toBe(first);
		expect(source.reads).toBe(reads);
		source.change({ name: "gmail_send", description: "Send drafts" });
		const next = shown();
		expect(source.reads).toBe(2);
		expect(next).not.toBe(first);
		expect(next).toContain("Send drafts");
		expect(next).not.toContain("Send mail");
		h.model.dispose();
		expect(source.listeners.size).toBe(0);
	});
});
test("a peer without picker keeps provider controls, filter errors, clear, expansion and close", async () => {
	const fx = fixture();
	await using h = await open(fx, false);
	let closed = 0;
	h.model.options.onClose = () => closed++;
	h.click("button", "scope:claude");
	expect(h.model.activeProviderId()).toBe("claude");
	expect(JSON.stringify(h.tree(h.root().id))).toContain("gamma");
	expect(JSON.stringify(h.tree(h.root().id))).not.toContain("alpha");
	h.click("button", "scope:all");
	h.type("/re:[");
	expect(h.node("text", "search").p.text).toContain("re:[");
	expect(h.node("text", "search").p.text).toMatch(/invalid/i);
	expect(h.node("button", "toggle").p.keys).toBeUndefined();
	h.click("button", "clear");
	expect(h.model.searchQuery).toBe("");
	expect(h.node("text", "search").p.text).not.toContain("re:[");
	h.click("button", "expand");
	expect(h.model.inspector.expanded).toBeTrue();
	h.click("button", "close");
	expect(closed).toBe(1);
	expect(fx.disabled).toEqual([]);
});
test("a disabled provider leaves its own switch available but prevents row activation on both peers", async () => {
	for (const picker of [true, false]) {
		const fx = fixture([extension("skill", "alpha", "claude")]);
		const providers = fx.runtime.getProviders();
		fx.runtime.getProviders = () =>
			providers.map(provider => (provider.id === "claude" ? { ...provider, enabled: false } : provider));
		await using h = await open(fx, picker);
		if (picker) h.send({ ev: "action", sf: h.sf, id: h.root().id, act: "scope", value: "claude" });
		else h.click("button", "scope:claude");
		expect(h.model.activeProviderId()).toBe("claude");
		expect(h.model.list.masterDisabled()).toBeTrue();
		expect(h.row().disabled).toBeTruthy();
		h.activate();
		expect(fx.disabled).toEqual([]);
		const master = picker ? h.shown().items?.[0] : h.children(h.root())[0]?.p;
		expect(master).toBeDefined();
		expect(master?.disabled ?? false).toBe(false);
	}
});

describe("buildProviderTabs", () => {
	test("mutes empty enabled providers but keeps disabled providers selectable", async () => {
		await using h = await open(fixture());
		h.model.tabs = [
			{ id: "all", label: "ALL", enabled: true, count: 5 },
			{ id: "skills", label: "Skills", enabled: true, count: 3 },
			{ id: "empty", label: "Empty", enabled: true, count: 0 },
			{ id: "off", label: "Off", enabled: false, count: 2 },
		];
		const tabs = h.model.tabViews();

		const all = tabs.find(t => t.id === "all");
		const skills = tabs.find(t => t.id === "skills");
		const empty = tabs.find(t => t.id === "empty");
		const off = tabs.find(t => t.id === "off");

		// The "all" tab is never muted or marked; it still shows its total count.
		expect(all?.muted).toBe(false);
		expect(all?.label).toBe("ALL (5)");
		// A populated enabled provider shows its count and stays selectable.
		expect(skills?.muted).toBe(false);
		expect(skills?.label).toBe("Skills (3)");
		// Empty *enabled* provider is muted (unselectable).
		expect(empty?.muted).toBe(true);
		// Disabled provider stays selectable (not muted) so it can be re-enabled.
		expect(off?.muted).toBe(false);
		expect(off?.label).toContain("Off (2)");
	});
});

test("without picker the selected group and hidden skill hint are visible", async () => {
	const e = extension("skill", "alpha", "native");
	await using h = await open(fixture([{ ...e, raw: { content: "abc", frontmatter: { hide: true } } }]), false);
	const [header, item] = h.children(h.root());
	expect(h.root().p.selected).toBe(header!.id);
	expect(JSON.stringify(header!.p.label)).toMatch(/skills/i);
	expect(JSON.stringify(header!.p.value)).toContain("1");
	expect(JSON.stringify(item!.p.detail)).toContain("hidden");
	h.type("j");
	expect(h.root().p.selected).toBe(item!.id);
});
import { dashboardLayout } from "../../../../src/ui/styles/panels/extensions";
test("after growing the dashboard a click toggles the visible extension, not the old window offset", async () => {
	const fx = fixture(
		Array.from({ length: 20 }, (_, i) => extension("skill", `row-${String(i).padStart(2, "0")}`, "native")),
	);
	const model = await modelFor(fx);
	model.list.setMaxVisible(5);
	model.list.navigate({ kind: "boundary", edge: "last" });
	const layout = dashboardLayout(model, 120, 18, currentTheme());
	const row = layout.tabRows + 4;
	expect(Bun.stripANSI(layout.rows[row]!)).toContain("row-10");
	const click = () => model.mouse(layout, { action: "press", button: "left", row, col: 5, mods: [] }, row, 5);
	click();
	expect(model.selected?.name).toBe("row-10");
	expect(fx.disabled).toEqual([]);
	click();
	expect(fx.disabled).toEqual(["skill:row-10"]);
});
