import { expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { ResetUsageAccount } from "../../../../src/modes/view-model/overlays/reset-usage-selector";
import { ResetUsageSelector, type ResetNavigation } from "../../../../src/ui/overlays/pickers/reset-usage-selector";
import { findKind, mountOverlay } from "../../../helpers/overlay-terminal";

const account = (id: number): ResetUsageAccount => ({
	label: id === 1 ? "Alpha" : "Beta",
	provider: "anthropic",
	providerLabel: "Claude",
	availableCount: 1,
	redeemableCount: 1,
	target: { credentialId: id, provider: "anthropic", creditId: "credit" },
	active: false,
});

it("never transfers an armed reset to a refreshed row, a filtered row or a history visit", () => {
	const accounts = signal<readonly ResetUsageAccount[] | Error | undefined>(undefined);
	const spent: number[] = [];
	let initial: ResetNavigation | undefined;
	const mount = () =>
		mountOverlay(() =>
			ResetUsageSelector({
				accounts,
				initial,
				onLeave: value => {
					initial = value;
				},
				onSelect: value => spent.push(value.target.credentialId),
				onCancel() {},
			}),
		);
	let term = mount();
	const props = () => findKind(term.surface.layer()[0]!, "picker")!.props() as TspPickerProps;
	try {
		expect(props().state).toBe("loading");
		term.press("enter");
		accounts.set([account(1), account(2)]);
		term.press("enter");
		expect(props().confirm?.text).toContain("Alpha");
		accounts.set([account(1), account(2)]);
		expect(props().confirm).toBeNull();
		term.press("enter");
		term.type("/Beta");
		term.press("enter");
		expect(props().confirm).toBeNull();
		term.press("enter");
		expect(props().confirm?.text).toContain("Beta");
		term.dispose();
		term = mount();
		expect(props().confirm).toBeNull();
		term.press("enter");
		expect(spent).toEqual([]);
		term.press("enter");
		term.press("enter");
		expect(spent).toEqual([2]);
	} finally {
		term.dispose();
	}
});

it("refuses unavailable credits and stale native activations", () => {
	const spent: number[] = [];
	const term = mountOverlay(() =>
		ResetUsageSelector({
			accounts: [{ ...account(1), error: "offline" }, account(2)],
			onSelect: value => spent.push(value.target.credentialId),
			onCancel() {},
		}),
	);
	try {
		const root = term.surface.layer()[0]!;
		const picker = findKind(root, "picker")!;
		const activate = (id: number) =>
			bubbleEvent([root, picker], { type: "activate", key: "picker", item: "anthropic:" + id + ":credit" });
		activate(1);
		activate(1);
		expect((picker.props() as TspPickerProps).confirm).toBeNull();
		term.type("/Alpha");
		term.press("enter");
		activate(2);
		activate(2);
		expect(spent).toEqual([]);
		term.press("escape");
		activate(2);
		const props = () => picker.props() as TspPickerProps;
		const spend = props().confirm!.act;
		const send = (act: string) => bubbleEvent([root, picker], { type: "action", key: "picker", act, mods: [] });
		send("cancel");
		send(spend);
		expect(props().confirm).toBeNull();
		const review = props().actions![0]!.id;
		send(review);
		send(review);
		expect(spent).toEqual([]);
		send(props().confirm!.act);
		expect(spent).toEqual([2]);
	} finally {
		term.dispose();
	}
});
