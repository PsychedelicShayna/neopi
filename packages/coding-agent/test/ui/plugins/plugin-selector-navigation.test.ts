import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { type PluginCatalogue, type PluginNavigation, PluginSelector } from "../../../src/ui/overlays/plugins/selector";
import { findKind, mountOverlay } from "../../helpers/overlay-terminal";

const alpha = { plugin: { name: "alpha" }, marketplace: "shop", scope: "user" } as const;
const beta = { ...alpha, plugin: { name: "beta" } };
const project = { ...alpha, scope: "project" } as const;
const catalogue: PluginCatalogue = { plugins: [alpha, beta], marketplaceCount: 1, installedIds: new Set() };
const shared = { ...catalogue, plugins: [alpha, project], projectRegistryPath: "/a/plugins.json" };
function make(mode: "install" | "uninstall", initial?: PluginNavigation, loading = false) {
	const selected: string[] = [];
	let saved: PluginNavigation | undefined;
	const source = signal<PluginCatalogue | Error | undefined>(loading ? undefined : catalogue);
	const term = mountOverlay(() =>
		PluginSelector({
			mode,
			initial,
			catalogue: source,
			onLeave: state => {
				saved = state;
			},
			callbacks: {
				onSelect: (name, _marketplace, scope) => selected.push(name + ":" + scope),
				onCancel: () => term.dispose(),
			},
		}),
	);
	const root = term.surface.layer()[0]!;
	const picker = findKind(root, "picker")!;
	return {
		term,
		selected,
		source,
		props: () => picker.props() as TspPickerProps,
		confirm: (act = "uninstall:alpha@shop#user") =>
			bubbleEvent([root, picker], { type: "action", key: "picker", act, mods: [] }),
		leave: () => {
			term.dispose();
			return saved!;
		},
	};
}

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});

describe("plugin picker activation policy", () => {
	it("never uninstalls on normal Space with the picker focused", () => {
		const { term, selected } = make("uninstall");
		try {
			term.press("space");
			expect(selected).toEqual([]);
			term.press("enter");
			expect(selected).toEqual(["alpha:user"]);
		} finally {
			term.dispose();
		}
	});
	it("keeps Space literal in an uninstall filter", () => {
		const { term, props, selected } = make("uninstall");
		try {
			term.type("/alpha ");
			expect(props().query).toBe("alpha ");
			term.press("escape");
			expect(props().query).toBe("alpha ");
			term.press("escape");
			expect(props().query).toBeNull();
			term.press("space");
			expect(selected).toEqual([]);
		} finally {
			term.dispose();
		}
	});
	it("resets a pending g prefix on ignored Space", () => {
		const { term, props, selected } = make("uninstall");
		try {
			term.type("Gg g");
			expect(props().selected).toBe("beta@shop#user");
			term.type("g");
			expect(props().selected).toBe("alpha@shop#user");
			expect(selected).toEqual([]);
		} finally {
			term.dispose();
		}
	});
	it("retains install Space", () => {
		const { term, selected } = make("install");
		try {
			term.press("space");
			expect(selected).toEqual(["alpha:user"]);
		} finally {
			term.dispose();
		}
	});
	it("names native uninstall explicitly and requires confirmation", () => {
		const { term, props, selected, confirm } = make("uninstall");
		try {
			expect(props().actions?.map(a => a.label)).toEqual(["Uninstall", "Close"]);
			expect(selected).toEqual([]);
			const old = props().actions![0]!.id;
			term.press("down");
			confirm(old);
			expect(selected).toEqual([]);
			const current = props().actions![0]!.id;
			confirm(current);
			confirm(current);
			expect(selected).toEqual(["beta:user"]);
		} finally {
			term.dispose();
		}
	});
	it("shows acquisition guidance without acting on empty or stale results", () => {
		const { term, props, source, selected, confirm } = make("uninstall");
		try {
			term.type("/zzzzz");
			term.render();
			expect(term.screen().join("\n")).toContain("Press Esc to clear the search");
			expect(props()).toMatchObject({ items: [], actions: [{ id: "close" }] });
			confirm();
			term.press("enter");
			expect(selected).toEqual([]);
			source.set({ ...catalogue, plugins: [] });
			term.render();
			expect(term.screen().join("\n")).toContain("No plugins installed yet. Use /marketplace install");
			expect(props().empty).toBe("No plugins installed yet. Use /marketplace install to browse and install one.");
		} finally {
			term.dispose();
		}
	});
	it("separates loading, errors and missing marketplaces", () => {
		const { term, props, source } = make("install", undefined, true);
		try {
			expect(props().state).toBe("loading");
			expect(term.screen().join("\n")).toContain("Loading plugins");
			source.set(new Error("catalog cannot be read"));
			term.render();
			expect(props()).toMatchObject({ state: "error", message: "Error: catalog cannot be read" });
			expect(term.screen().join("\n")).toContain("Error: catalog cannot be read");
			source.set({ ...catalogue, plugins: [], marketplaceCount: 0 });
			term.render();
			expect(props().empty).toBe("Unavailable: Add a marketplace first: /marketplace add <source>");
			expect(term.screen().join("\n")).toContain("Unavailable: Add a marketplace first");
		} finally {
			term.dispose();
		}
	});
	function rememberProject() {
		const a = make("uninstall");
		a.source.set(shared);
		a.term.type("/shop");
		a.term.press("enter");
		a.term.press("down");
		expect(a.props().selected).toBe("alpha@shop#project");
		return a.leave();
	}
	it("restores the exact uninstall scope through an unloaded remount", () => {
		const pending = make("uninstall", rememberProject(), true);
		pending.term.press("enter");
		expect(pending.selected).toEqual([]);
		const restored = make("uninstall", pending.leave(), true);
		try {
			restored.source.set(shared);
			expect(restored.props().query).toBe("shop");
			restored.term.press("enter");
			expect(restored.selected).toEqual(["alpha:project"]);
		} finally {
			restored.term.dispose();
		}
	});
	it.each([
		{ ...catalogue, plugins: [alpha] },
		{ ...shared, projectRegistryPath: "/b/plugins.json" },
	])("requires explicit selection after losing the project target %#", source => {
		const restored = make("uninstall", rememberProject(), true);
		try {
			restored.source.set(source);
			expect(restored.props()).toMatchObject({ selected: null, actions: [{ id: "close" }] });
			restored.term.press("escape");
			restored.term.press("enter");
			restored.confirm();
			expect(restored.selected).toEqual([]);
			restored.term.type("j");
			restored.term.press("enter");
			expect(restored.selected).toEqual(["alpha:user"]);
		} finally {
			restored.term.dispose();
		}
	});
});
