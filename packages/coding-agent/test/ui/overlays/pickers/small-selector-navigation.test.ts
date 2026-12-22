import { afterEach, beforeEach, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { displayLocale, setDisplayLocale } from "../../../../src/ui/locale";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { ThemeSelector } from "../../../../src/ui/overlays/pickers/theme-selector";
import { ThinkingSelector } from "../../../../src/ui/overlays/pickers/thinking-selector";
import { ShowImagesSelector } from "../../../../src/ui/overlays/pickers/show-images-selector";
import { QueueModeSelector } from "../../../../src/ui/overlays/pickers/queue-mode-selector";
import { SessionAccountSelector } from "../../../../src/ui/overlays/pickers/session-account-selector";
import type { SheetNavigation } from "../../../../src/ui/overlays/pickers/select-sheet";
import { findKind, mountOverlay } from "../../../helpers/overlay-terminal";

function visit(
	build: (props: { navigation?: SheetNavigation; onLeave(state: SheetNavigation): void; onCancel(): void }) => JSXNode,
) {
	let saved: SheetNavigation | undefined;
	const mount = () =>
		mountOverlay(() =>
			build({
				navigation: saved,
				onLeave: state => {
					saved = state;
				},
				onCancel() {},
			}),
		);
	let term = mount();
	return {
		get term() {
			return term;
		},
		picker: () => findKind(term.surface.layer()[0]!, "picker")!.props() as TspPickerProps,
		reopen() {
			term.dispose();
			term = mount();
			return saved;
		},
	};
}

it("restores the theme and literal query without applying it", () => {
	const applied: string[] = [],
		previews: string[] = [];
	const v = visit(props =>
		ThemeSelector({
			...props,
			current: "dark",
			themes: ["dark", "light", "hjkl"],
			onSelect: id => applied.push(id),
			onPreview: id => previews.push(id),
		}),
	);
	try {
		v.term.type("G/hjkl");
		v.term.press("enter");
		const snapshot = v.reopen();
		expect(previews.at(-1)).toBe("dark");
		expect(v.picker().selected).toBe("hjkl");
		expect(v.picker().query).toBe("hjkl");
		expect(v.reopen()).toEqual(snapshot);
		expect(applied).toEqual([]);
	} finally {
		v.term.dispose();
	}
});

const effort = { current: ThinkingLevel.Low, levels: [ThinkingLevel.Off, ThinkingLevel.Low, ThinkingLevel.High] };
it("round-trips small settings pickers and keeps slash search explicit", () => {
	const onSelect = () => {
		throw new Error("navigation must not apply");
	};
	for (const build of [
		props => ThinkingSelector({ ...props, ...effort, onSelect }),
		props => ShowImagesSelector({ ...props, current: true, onSelect }),
		props => QueueModeSelector({ ...props, current: "all", onSelect }),
	] satisfies Parameters<typeof visit>[0][]) {
		const v = visit(build);
		try {
			v.term.type("gg");
			const first = v.picker().items[0]!.id;
			const state = v.reopen();
			expect(v.picker().selected).toBe(first);
			expect(v.reopen()).toEqual(state);
			v.term.type("i");
			expect(v.picker().query).toBeNull();
			v.term.type("/j");
			expect(v.picker().query).toBe("j");
		} finally {
			v.term.dispose();
		}
	}
});

it("restores the account pin selection without pinning an account", () => {
	const picked: number[] = [];
	const accounts = [1, 2].map(credentialId => ({
		position: credentialId - 1,
		credentialId,
		active: credentialId === 1,
		label: `account ${credentialId}`,
	}));
	const v = visit(props =>
		SessionAccountSelector({
			...props,
			provider: "Test",
			accounts,
			onSelect: account => picked.push(account.credentialId),
		}),
	);
	try {
		v.term.type("G");
		const state = v.reopen();
		expect(v.picker().selected).toBe("2");
		expect(v.reopen()).toEqual(state);
		expect(picked).toEqual([]);
	} finally {
		v.term.dispose();
	}
});

it("relabels mounted effort choices without changing the committed effort", () => {
	const before = displayLocale();
	const picked: string[] = [];
	const v = visit(props => ThinkingSelector({ ...props, ...effort, onSelect: id => picked.push(id) }));
	try {
		const title = v.picker().title;
		const label = v.picker().items[1]!.label;
		setDisplayLocale(before === "es" ? "en" : "es");
		expect(v.picker().title).not.toBe(title);
		expect(v.picker().items[1]!.label).not.toBe(label);
		v.term.press("enter");
		expect(picked).toEqual([ThinkingLevel.Low]);
	} finally {
		v.term.dispose();
		setDisplayLocale(before);
	}
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
