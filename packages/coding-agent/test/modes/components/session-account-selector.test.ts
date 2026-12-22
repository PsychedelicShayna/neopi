import { afterAll, describe, expect, it } from "bun:test";
import { toSessionPinAccounts } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/session-pin";
import { SessionAccountSelector } from "../../../src/ui/overlays/pickers/session-account-selector";
import { mountOverlay } from "../../helpers/overlay-terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const accounts = toSessionPinAccounts([
	{ position: 0, credentialId: 11, email: "first@example.com", active: false },
	{ position: 1, credentialId: 12, email: "second@example.com", active: true },
]);

describe("session account selector", () => {
	it("handles navigation, selection, Escape, and Ctrl+C while focused", () => {
		const selected: number[] = [];
		let cancellations = 0;
		const open = () =>
			mountOverlay(() =>
				SessionAccountSelector({
					provider: "Anthropic",
					accounts,
					onSelect: account => selected.push(account.credentialId),
					onCancel: () => cancellations++,
				}),
			);

		const picker = open();
		picker.press("up");
		picker.press("enter");
		picker.dispose();
		expect(selected).toEqual([11]);

		const escape = open();
		escape.press("escape");
		escape.dispose();
		const ctrlC = open();
		ctrlC.press("ctrl+c");
		ctrlC.dispose();
		expect(cancellations).toBe(2);
	});

	it("restores a filtered credential by id and never substitutes the active account after removal", () => {
		let navigation: Parameters<typeof SessionAccountSelector>[0]["navigation"];
		const picks: number[] = [];
		const open = (rows = accounts) =>
			mountOverlay(() =>
				SessionAccountSelector({
					provider: "Anthropic",
					accounts: rows,
					navigation,
					onLeave: state => {
						navigation = state;
					},
					onSelect: account => picks.push(account.credentialId),
					onCancel() {},
				}),
			);
		let term = open();
		try {
			term.type("/first");
			term.press("enter");
			term.dispose();
			expect(navigation?.selected).toBe("11");
			expect(picks).toEqual([]);
			term = open([...accounts].reverse());
			term.press("enter");
			term.dispose();
			expect(picks).toEqual([11]);
			term = open(accounts.slice(1));
			term.press("enter");
			expect(picks).toEqual([11]);
		} finally {
			term.dispose();
		}
	});
});
