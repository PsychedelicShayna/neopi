import { expect, test } from "bun:test";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { OAuthSelector, type OAuthNavigation } from "../../../../src/ui/overlays/pickers/oauth-selector";
import { firstOfKind, mountLayer } from "../../../helpers/layer-terminal";

const provider = { id: "local", name: "Local", loginKind: "api-key" as const, available: false, deviceCode: false };

test("logout checks live storage, not login availability or a cached badge", () => {
	let stored = true;
	const picked: string[] = [];
	const layer = mountLayer(() =>
		OAuthSelector({
			mode: "logout",
			providers: [provider],
			disabledProviders: [provider.id],
			auth: { credentials: { has: () => stored }, keys: { source: () => undefined } },
			onSelect: id => picked.push(id),
			onCancel: () => {},
		}),
	);
	try {
		const root = layer.term.surface.layer()[0]!;
		const picker = firstOfKind(root, "picker")!;
		const activate = () => bubbleEvent([root, picker], { type: "activate", key: "", item: provider.id });
		expect(layer.text()).toContain(provider.name);
		stored = false;
		activate();
		expect(picked).toEqual([]);
		stored = true;
		activate();
		expect(picked).toEqual([provider.id]);
	} finally {
		layer.dispose();
	}
});

test("login rejects disabled aliases and unavailable entries; confirming a search does not authenticate", () => {
	const picked: string[] = [];
	const layer = mountLayer(() =>
		OAuthSelector({
			mode: "login",
			providers: [
				provider,
				{ ...provider, id: "alias", name: "Hidden", available: true, storeCredentialsAs: "disabled" },
				{ ...provider, id: "visible", name: "Visible", available: true },
			],
			disabledProviders: ["disabled"],
			auth: { credentials: { has: () => false }, keys: { source: () => undefined } },
			onSelect: id => picked.push(id),
			onCancel: () => {},
		}),
	);
	try {
		expect(layer.text()).not.toContain("Hidden");
		layer.press("enter");
		expect(picked).toEqual([]);
		layer.handleInput("/re:^Visible");
		layer.press("enter");
		expect(picked).toEqual([]);
		layer.press("enter");
		expect(picked).toEqual(["visible"]);
	} finally {
		layer.dispose();
	}
});

test("reopening a filtered login visit preserves its provider identity without authenticating", () => {
	let saved: OAuthNavigation | undefined;
	const picked: string[] = [];
	const open = () =>
		mountLayer(() =>
			OAuthSelector({
				mode: "login",
				initial: saved,
				onLeave: state => {
					saved = state;
				},
				providers: [provider, { ...provider, id: "second", name: "Second", available: true }],
				auth: { credentials: { has: () => false }, keys: { source: () => undefined } },
				onSelect: id => picked.push(id),
				onCancel: () => {},
			}),
		);
	const first = open();
	first.handleInput("/second");
	first.press("enter");
	first.dispose();
	expect(saved?.selected).toBe("second");
	const reopened = open();
	try {
		expect(reopened.text()).toContain("Second");
		expect(reopened.text()).not.toContain("Local");
		expect(picked).toEqual([]);
		reopened.press("enter");
		expect(picked).toEqual(["second"]);
	} finally {
		reopened.dispose();
	}
});
