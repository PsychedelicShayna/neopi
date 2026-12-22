import { expect, test } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { composerScene } from "../../../src/ui/setup/scenes/composer";
import { glyphScene } from "../../../src/ui/setup/scenes/glyph";
import { themeScene } from "../../../src/ui/setup/scenes/theme";
import { fakeHost, sceneContext } from "./host";
import { findKind } from "./harness";

for (const scene of [composerScene, glyphScene, themeScene]) {
	test(`${scene.id} takes digits literally during search and confirms the filter before saving`, () => {
		createRoot(dispose => {
			const host = fakeHost();
			const view = scene.mount(sceneContext(host, 1));
			try {
				const root = resolveChildren(view.body)()[0]!;
				const press = (raw: string) => bubbleKey([root], decodeKey(raw, { kitty: false, backspaceIsCtrl: false })!);
				const status = () => (findKind(root, "text", "status")?.props() as { text?: string } | undefined)?.text;
				press("/");
				expect(status()).toBe("Search: ");
				press("2");
				expect(status()).toBe("Search: 2");
				press("\x1b");
				expect(status()).toBeUndefined();
				press("/");
				press("2");
				press("\r");
				expect(status()).toBe("2");
				expect(host.events).toEqual([]);
			} finally {
				view.dispose?.();
				dispose();
			}
		});
	});
}
