import { expect, test } from "bun:test";
import type { OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { signInScene } from "../../../src/ui/setup/scenes/sign-in";
import { fakeHost, sceneContext } from "./host";

test("setup copies the complete authorization URL on arrival and again on Alt+C, not the launch shortcut", () => {
	const url = `https://example.com/oauth/authorize?state=${"s".repeat(100)}&code_challenge_method=S256`;
	const pending = Promise.withResolvers<void>();
	const host = fakeHost({
		login: async (_provider, callbacks) => {
			(callbacks as OAuthLoginCallbacks).onAuth({ url, launchUrl: "https://example.com/local" });
			await pending.promise;
		},
	});
	createRoot(dispose => {
		const scene = signInScene.mount(sceneContext(host, 20));
		try {
			const root = resolveChildren(scene.body)()[0]!;
			const focusPath = () => pathTo([root], scene.focusTarget!(root)!);
			bubbleEvent(focusPath(), { type: "activate", key: "picker", item: "anthropic" });
			expect(host.events).toEqual(["login anthropic", `openInBrowser ${url}`, `copyToClipboard ${url}`]);
			bubbleKey(focusPath(), decodeKey("\x1bc", { kitty: false, backspaceIsCtrl: false })!);
			expect(host.events.slice(2)).toEqual([`copyToClipboard ${url}`, `copyToClipboard ${url}`]);
		} finally {
			scene.dispose?.();
			pending.resolve();
			dispose();
		}
	});
});
