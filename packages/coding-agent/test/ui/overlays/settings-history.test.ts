import { expect, it, vi } from "bun:test";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import type { SettingsHost, SettingsFileScope } from "../../../src/config/settings-defs";
import {
	SettingsWindow,
	type SettingsNavigation,
	type SettingsCallbacks,
} from "../../../src/ui/overlays/settings/settings";
import { mountOverlay } from "../../helpers/overlay-terminal";

function windowFor(callbacks: Partial<SettingsCallbacks> = {}) {
	let scope: SettingsFileScope = "global";
	const write = vi.fn();
	const settings: SettingsHost = {
		entries: [
			{
				path: "mode",
				type: "enum",
				enumValues: ["one", "two"],
				defaultValue: "one",
				ui: { tab: "appearance", label: "Mode", description: "Mode" },
			},
			{
				path: "credential",
				type: "string",
				defaultValue: "",
				credential: true,
				ui: { tab: "appearance", label: "Credential", description: "Secret" },
			},
			{
				path: "task.crossInstance",
				type: "boolean",
				defaultValue: false,
				ui: { tab: "model", label: "Cross instance", description: "IRC" },
			},
		],
		get scope() {
			return scope;
		},
		selectScope(next) {
			scope = next;
		},
		details: id => ({
			global: { value: "user:" + id },
			project: { value: "project:" + id },
			session: { value: "session:" + id },
			effective: { value: "effective:" + id },
			winner: "session",
			shadowed: true,
		}),
		get: id => (id === "mode" ? "one" : id === "credential" ? "private-token" : false),
		set: write,
		unset: write,
		normalizeProviderLimits: () => ({}),
		validateProviderLimits: () => ({}),
	};
	let navigation: SettingsNavigation | undefined;
	let blocked = () => false;
	const mount = () =>
		mountOverlay(
			() =>
				SettingsWindow({
					navigation,
					context: {
						settings,
						availableThemes: [],
						providers: [],
						availableThinkingLevels: [],
						tools: () => [
							{
								name: "irc",
								available: true,
								status: "Enabled",
								description: "Messages",
								setting: "task.crossInstance",
							},
							{
								name: "chronicle_recall",
								available: false,
								status: "Disabled",
								description: "Recall",
								setting: "chronicler.recall.enabled",
							},
						],
					},
					callbacks: {
						onChange: write,
						onCancel() {},
						onHistoryGuard: guard => {
							blocked = guard;
						},
						onLeave: state => {
							navigation = state;
						},
						...callbacks,
					},
				}),
			{ focusKind: "prefs" },
		);
	let term = mount();
	const root = () => term.surface.layer()[0]!;
	return {
		write,
		blocked: () => blocked(),
		press: (id: string) => term.press(id),
		scope: () => scope,
		hover(label: string) {
			term.render();
			const row = term.screen().findIndex(line => line.includes(label));
			expect(row).toBeGreaterThanOrEqual(0);
			term.mouse({ row, col: 15, button: "none", action: "move", mods: [] });
			term.render();
		},
		props: () => root().props() as TspPrefsProps,
		activate: (item: string) => root().handlers.onActivate!(item, { type: "activate", key: "", item }),
		select: (item: string) => root().handlers.onSelect!(item, { type: "select", key: "", item }),
		page: (value: string) =>
			root().handlers.onAction!("page", { type: "action", key: "", act: "page", value, mods: [] }),
		leave() {
			term.dispose();
			return navigation!;
		},
		reopen() {
			term = mount();
		},
	};
}

it("keeps a choice draft across visits without cycling it and never snapshots credential values", () => {
	const visit = vi.fn();
	const view = windowFor({ onVisit: visit });
	try {
		view.activate("mode");
		view.select("mode=two");
		view.press("ctrl+s");
		expect(view.scope()).toBe("global");
		const saved = view.leave();
		expect(saved.choice).toEqual({ kind: "menu", row: "mode", option: "two" });
		view.reopen();
		expect(view.props().editing?.row).toBe("mode");
		expect(visit).toHaveBeenCalledTimes(1);
		view.press("escape");
		view.activate("credential");
		expect(view.blocked()).toBe(true);
		expect(view.write).not.toHaveBeenCalled();
	} finally {
		expect(JSON.stringify(view.leave())).not.toContain("private-token");
	}
});
it("binds pending apply and external edits to the displayed scope and rejects stale changes", async () => {
	const ready = Promise.withResolvers<string>();
	const apply = vi.fn(() => ready.promise);
	const edit = vi.fn(async () => {});
	const close = vi.fn();
	const view = windowFor({ onApply: apply, onOpenConfigFile: edit, onCancel: close });
	try {
		view.press("ctrl+s");
		view.press("f6");
		expect(apply).toHaveBeenCalledWith("project");
		view.press("ctrl+s");
		view.press("escape");
		view.activate("mode");
		expect(view.props().editing).toBeNull();
		expect(view.blocked()).toBe(true);
		expect(close).not.toHaveBeenCalled();
		ready.resolve("Applied");
		await ready.promise;
		expect(view.blocked()).toBe(false);
		view.press("ctrl+s");
		view.press("ctrl+g");
		expect(edit).toHaveBeenCalledWith("session");
		await Promise.resolve();
		expect(view.write).not.toHaveBeenCalled();
	} finally {
		view.leave();
	}
});
it("links routed and unavailable tools without fabricating a second writable setting", () => {
	const view = windowFor();
	try {
		view.page("tools");
		expect(view.props().sections.flatMap(section => section.rows.map(row => row.id))).toEqual([
			"__tool:irc",
			"__tool:chronicle_recall",
		]);
		view.activate("__tool:chronicle_recall");
		expect(view.props().page).toBe("tools");
		view.activate("__tool:irc");
		expect(view.props().page).toBe("model");
		expect(view.props().focus).toBe("task.crossInstance");
		expect(view.write).not.toHaveBeenCalled();
	} finally {
		view.leave();
	}
});

it("inspects the hovered setting without moving the keyboard cursor or exposing credentials", () => {
	const details = vi.fn();
	const view = windowFor({ onDetails: details });
	try {
		view.hover("Credential");
		view.press("f2");
		expect(details).toHaveBeenCalledWith("Credential", expect.stringContaining("effective:credential"));
		expect(JSON.stringify(details.mock.calls)).not.toContain("private-token");
		expect(view.props().focus).toBe("mode");
		expect(view.write).not.toHaveBeenCalled();
	} finally {
		view.leave();
	}
});
