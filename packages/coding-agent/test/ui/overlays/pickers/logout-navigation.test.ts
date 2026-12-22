import { expect, test } from "bun:test";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { LogoutAccountSelector } from "../../../../src/ui/overlays/pickers/logout-account-selector";
import { findKind, mountOverlay } from "../../../helpers/overlay-terminal";

test("sign out rejects stale, hidden and repeated credentials and never acts on highlight", () => {
	const selected: number[] = [];
	const term = mountOverlay(() =>
		LogoutAccountSelector({
			provider: "Example",
			accounts: ["alpha", "beta"].map((label, i) => ({
				credentialId: i + 1,
				label,
				provider: "example",
				detail: "",
				type: "oauth",
				active: i === 0,
			})),
			onSelect: account => selected.push(account.credentialId),
			onCancel() {},
			onOpenConnection() {
				throw new Error("unexpected connection");
			},
		}),
	);
	const root = term.surface.layer()[0]!;
	const path = [root, findKind(root, "picker")!];
	const emit = (act: string) => bubbleEvent(path, { type: "action", key: "picker", act, mods: [] });
	try {
		term.press("down");
		emit("sign-out:1");
		emit("confirm");
		expect(selected).toEqual([]);
		term.type("/beta");
		emit("sign-out:2");
		term.press("enter");
		bubbleEvent(path, { type: "activate", key: "picker", item: "1" });
		expect(selected).toEqual([]);
		emit("sign-out:2");
		emit("sign-out:2");
		expect(selected).toEqual([2]);
	} finally {
		term.dispose();
	}
});
