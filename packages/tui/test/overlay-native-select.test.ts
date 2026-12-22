import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { DescribeContext, NativeChild, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { type LogoutAccount, LogoutAccountSelectorComponent } from "@oh-my-pi/pi-tui/overlays/logout-account-selector";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";

const DOWN = "\x1b[B";
const genericCx: DescribeContext = {
	cols: 100,
	reduceMotion: false,
	dark: true,
	supports: kind => kind !== "picker",
	feature: () => true,
};
const pickerCx: DescribeContext = {
	cols: 100,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};
const ENTER = "\n";

const ACCOUNTS: LogoutAccount[] = [
	{ credentialId: 1, provider: "anthropic", label: "work", detail: "oauth", type: "oauth", active: true },
	{ credentialId: 2, provider: "anthropic", label: "personal", detail: "api key", type: "api_key", active: false },
	{ credentialId: 3, provider: "anthropic", label: "ci", detail: "api key", type: "api_key", active: false },
];

function isNode(child: NativeChild): child is NativeNode {
	return "k" in child && typeof child.k === "string";
}

function findList(root: NativeNode): NativeNode {
	const stack: NativeNode[] = [root];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.k === "list") return current;
		for (const child of current.c ?? []) if (isNode(child)) stack.push(child);
	}
	throw new Error("no list node described");
}

function selector(picked: LogoutAccount[], accounts = ACCOUNTS): LogoutAccountSelectorComponent {
	return new LogoutAccountSelectorComponent(
		"Anthropic",
		accounts,
		account => picked.push(account),
		() => {},
	);
}

function pickerProps(component: LogoutAccountSelectorComponent) {
	const sheet = component.describe(pickerCx).c?.[0];
	if (!sheet || !isNode(sheet) || sheet.k !== "picker") throw new Error("no picker described");
	return sheet.p;
}

describe("selector overlay driven natively", () => {
	beforeAll(async () => {
		const dark = await getThemeByName("dark");
		if (!dark) throw new Error("Failed to load dark theme");
		setThemeInstance(dark);
	});

	it.each(["activate", "Enter"] as const)("list selection only highlights until %s", confirmation => {
		const picked: LogoutAccount[] = [];
		const component = selector(picked);
		const list = findList(component.describe(genericCx));
		component.handleNativeEvent({ type: "select", key: list.key!, item: "3" });

		expect(picked).toEqual([]);
		expect(findList(component.describe(genericCx)).p).toMatchObject({ selected: "3" });
		if (confirmation === "activate") component.handleNativeEvent({ type: "activate", key: list.key!, item: "3" });
		else component.handleInput(ENTER);
		expect(picked.map(account => account.credentialId)).toEqual([3]);
	});

	it("keeps its description while nothing changes and moves the selection with the arrow keys", () => {
		const component = selector([]);
		const first = component.describe(genericCx);
		expect(component.describe(genericCx)).toBe(first);
		expect(findList(first).p).toMatchObject({ selected: "1" });

		component.handleInput(DOWN);
		const moved = component.describe(genericCx);
		expect(moved).not.toBe(first);
		expect(findList(moved).p).toMatchObject({ selected: "2" });
	});

	it("as a picker, a row click moves the selection and a second click signs that account out", () => {
		const picked: LogoutAccount[] = [];
		const component = selector(picked);
		expect(pickerProps(component)).toMatchObject({ selected: "1", current: ["1"], size: "md" });
		component.handleNativeEvent({ type: "select", key: "^picker", item: "3" });
		expect(picked).toEqual([]);
		expect(pickerProps(component)?.selected).toBe("3");
		component.handleNativeEvent({ type: "activate", key: "^picker", item: "3" });
		expect(picked.map(account => account.credentialId)).toEqual([3]);
	});

	it("only the Sign Out button for the current credential can confirm, once", () => {
		const picked: LogoutAccount[] = [];
		const component = selector(picked);
		const button = () => {
			const act = pickerProps(component)?.actions?.find(action => action.danger)?.id;
			if (!act) throw new Error("no Sign Out button described");
			return { type: "action", key: "^picker", act, mods: [] } as const;
		};

		const work = button();
		component.handleInput(DOWN); // Work → Personal
		component.handleNativeEvent(work);
		expect(picked).toEqual([]);

		const personal = button();
		component.handleNativeEvent(personal);
		component.handleNativeEvent(personal);
		expect(picked.map(account => account.label)).toEqual(["personal"]);
	});

	it("distinguishes no matches from no accounts and only offers Sign Out with a target", () => {
		const picked: LogoutAccount[] = [];
		const empty = selector([], []);
		const component = selector(picked);
		const signOut = pickerProps(component)?.actions?.find(action => action.danger);
		expect(signOut).toBeDefined();
		const noAccounts = "No stored accounts to log out";
		const noMatches = "No accounts match your search";
		expect(stripVTControlCharacters(empty.render(100).join("\n"))).toContain(noAccounts);
		expect(findList(empty.describe(genericCx)).p).toMatchObject({ empty: noAccounts });
		expect(pickerProps(empty)).toMatchObject({ empty: noAccounts, selected: null, actions: [{ id: "close" }] });

		component.handleInput("/");
		component.handleInput("zzzz");
		expect(stripVTControlCharacters(component.render(100).join("\n"))).toContain(noMatches);
		expect(findList(component.describe(genericCx)).p).toMatchObject({ empty: noMatches, selected: null });
		expect(pickerProps(component)).toMatchObject({ empty: noMatches, selected: null, actions: [{ id: "close" }] });
		component.handleNativeEvent({ type: "action", key: "^picker", act: signOut!.id, mods: [] });
		component.handleNativeEvent({ type: "activate", key: "list", item: "1" });
		expect(picked).toEqual([]);

		component.handleInput("\x1b");
		expect(stripVTControlCharacters(component.render(100).join("\n"))).toContain("work");
		expect(pickerProps(component)?.actions).toContainEqual(expect.objectContaining({ danger: true }));
	});
});
