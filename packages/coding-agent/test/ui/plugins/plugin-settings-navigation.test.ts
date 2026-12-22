import { expect, it, beforeEach, afterEach } from "bun:test";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { createPluginSettings, type PluginSettings } from "../../../src/ui/overlays/plugins/settings";
import type {
	InstalledPlugin,
	InstalledPluginSummary,
	PluginSettingsHost,
} from "../../../src/modes/view-model/overlays/plugin-settings";

const plugin: InstalledPlugin = {
	name: "hjkl",
	version: "1",
	enabled: true,
	enabledFeatures: null,
	manifest: { settings: { token: { type: "string", secret: true } } },
};

function pluginHost(installed: InstalledPlugin[], marketplace: InstalledPluginSummary[] = []): PluginSettingsHost {
	return {
		manager: {
			list: async () => installed,
			getPlugin: async name => installed.find(plugin => plugin.name === name),
			getPluginSettings: async () => ({}),
			setEnabled: async () => {},
			getEnabledFeatures: async () => null,
			setEnabledFeatures: async () => {},
			setPluginSetting: async () => {},
		},
		createMarketplaceManager: async () => ({
			listInstalledPlugins: async () => marketplace,
			setPluginEnabled: async () => {},
		}),
		parsePluginId: id => ({ name: id.split("@")[0]! }),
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

const press = (page: PluginSettings, raw: string) => page.key(decodeKey(raw, { kitty: true, backspaceIsCtrl: false })!);
async function ready(page: PluginSettings, id: string) {
	for (let turn = 0; turn < 30; turn++) {
		if (page.prefs().sections.some(section => section.rows.some(row => row.id === id))) return;
		await Promise.resolve();
	}
	throw new Error("Plugin row did not load: " + id);
}
const callbacks = { onClose() {}, onPluginChanged() {} };

it("routes literal plugin search before configure shortcuts and restores it", async () => {
	const host = pluginHost([plugin]);
	const page = createPluginSettings(host, callbacks);
	await ready(page, "npm:hjkl");
	for (const key of "/hjkl") press(page, key);
	expect(page.prefs().query).toBe("hjkl");
	press(page, "\r");
	expect(page.prefs().focus).toBe("npm:hjkl");
	const initial = page.navigationSnapshot();
	page.dispose();
	const restored = createPluginSettings(host, { ...callbacks, initial });
	await ready(restored, "npm:hjkl");
	expect(restored.navigationSnapshot()).toEqual(initial);
	press(restored, "l");
	await ready(restored, "config:token");
	expect(restored.navigationSnapshot().detail).toBe("npm:hjkl");
	restored.dispose();
});

it("restores a delayed detail silently and backs out one layer at a time", async () => {
	const host = pluginHost([plugin]);
	const listed = Promise.withResolvers<InstalledPlugin[]>();
	host.manager.list = () => listed.promise;
	const visits: string[] = [];
	let closed = false;
	const page = createPluginSettings(host, {
		...callbacks,
		initial: { detail: "npm:hjkl", search: { value: "", query: "", focused: false, cursor: 0 } },
		onVisit: id => visits.push(id),
		onClose: () => {
			closed = true;
		},
	});
	listed.resolve([plugin]);
	await ready(page, "config:token");
	expect(page.navigationSnapshot().detail).toBe("npm:hjkl");
	expect(visits).toEqual([]);
	press(page, "\x1b");
	await ready(page, "npm:hjkl");
	expect(closed).toBe(false);
	press(page, "\x1b");
	expect(closed).toBe(true);
	page.dispose();
});

it("clears a gg prefix on horizontal and context actions", async () => {
	for (const key of ["h", "\t"]) {
		const page = createPluginSettings(
			pluginHost(["alpha", "beta", "charlie"].map(name => ({ ...plugin, name }))),
			callbacks,
		);
		await ready(page, "npm:alpha");
		for (const raw of ["G", "g", key, "g"]) press(page, raw);
		expect(page.prefs().focus).toBe("npm:charlie");
		press(page, "g");
		expect(page.prefs().focus).toBe("npm:alpha");
		page.dispose();
	}
});

for (const transaction of [
	"npm-enabled",
	"npm-feature",
	"npm-config",
	"marketplace-enabled",
	"marketplace-config",
] as const) {
	it(`blocks history through the complete ${transaction} write and onPluginChanged callback`, async () => {
		const configured: InstalledPlugin = {
			...plugin,
			manifest: {
				features: { sample: { default: false } },
				settings: { flag: { type: "boolean", default: false } },
			},
		};
		const marketplace: InstalledPluginSummary = {
			id: "hjkl@tests",
			scope: "user",
			entries: [{ installPath: "/plugins/hjkl", version: "1", installedAt: "", lastUpdated: "", enabled: true }],
		};
		const host = pluginHost([configured], [marketplace]);
		const write = Promise.withResolvers<void>();
		const writeStarted = Promise.withResolvers<void>();
		const changed = Promise.withResolvers<void>();
		const changedStarted = Promise.withResolvers<void>();
		const startWrite = () => {
			writeStarted.resolve();
			return write.promise;
		};
		host.manager.setEnabled = startWrite;
		host.manager.setEnabledFeatures = startWrite;
		host.manager.setPluginSetting = startWrite;
		host.createMarketplaceManager = async () => ({
			listInstalledPlugins: async () => [marketplace],
			setPluginEnabled: startWrite,
		});
		const pending: number[] = [];
		const released = Promise.withResolvers<void>();
		const panel = createPluginSettings(host, {
			onClose: () => {},
			onPluginChanged: () => {
				changedStarted.resolve();
				return changed.promise;
			},
			onPendingWrite: delta => {
				pending.push(delta);
				if (delta === -1) released.resolve();
			},
		});
		expect(panel.blocksMenuHistory).toBe(false); // registry reads are not writes
		await ready(panel, "npm:hjkl");
		panel.event({
			type: "activate",
			key: "",
			item: transaction.startsWith("npm") ? "npm:hjkl" : "mkt:user:hjkl@tests",
		});
		expect(panel.blocksMenuHistory).toBe(false); // detail configuration reads are not writes
		await ready(panel, "config:flag");
		const item = transaction.endsWith("enabled")
			? "__enabled__"
			: transaction === "npm-feature"
				? "feature:sample"
				: "config:flag";
		panel.event({ type: "change", key: "", item, value: !transaction.endsWith("enabled") });
		expect(panel.blocksMenuHistory).toBe(true);
		expect(pending).toEqual([1]);
		await writeStarted.promise;
		write.resolve();
		await changedStarted.promise;
		expect(panel.blocksMenuHistory).toBe(true);
		expect(pending).toEqual([1]);
		changed.resolve();
		await released.promise;
		expect(panel.blocksMenuHistory).toBe(false);
		expect(pending).toEqual([1, -1]);
		panel.dispose();
	});
}

for (const kind of ["npm", "marketplace"] as const) {
	it(`retains the ${kind} detail's saved parent query when restoring through a fresh registry load`, async () => {
		const marketplace: InstalledPluginSummary = {
			id: "hjkl@tests",
			scope: "user",
			entries: [{ installPath: "/plugins/hjkl", version: "1", installedAt: "", lastUpdated: "" }],
		};
		const host = pluginHost([plugin], [marketplace]);
		const page = createPluginSettings(host, callbacks);
		await ready(page, "npm:hjkl");
		for (const key of ["/", "h", "j", "\r"]) press(page, key);
		page.event({ type: "activate", key: "", item: kind === "npm" ? "npm:hjkl" : "mkt:user:hjkl@tests" });
		await ready(page, "config:token");
		const initial = page.navigationSnapshot();
		page.dispose();
		const visits: string[] = [];
		const restored = createPluginSettings(host, { ...callbacks, initial, onVisit: id => visits.push(id) });
		await ready(restored, "config:token");
		expect(restored.navigationSnapshot()).toEqual(initial);
		expect(visits).toEqual([]);
		press(restored, "h");
		await ready(restored, "npm:hjkl");
		expect(restored.prefs()).toMatchObject({ query: "hj", cursor: 2 });
		expect(visits).toEqual([""]);
		restored.dispose();
	});
}
