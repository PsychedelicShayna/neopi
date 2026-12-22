import { expect, it, vi } from "bun:test";
import { TSP_KINDS } from "@oh-my-pi/pi-wire";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { PlanReview, planReviewSheet } from "../../../../src/ui/overlays/panels/plan-review";
import { PlanReviewModel } from "../../../../src/ui/overlays/panels/plan-review-model";
import { showSheet } from "../../../../src/ui/overlays/sheet";
import { nativeShell } from "../../../helpers/native-shell";
const plan = "# Plan\n\n## Alpha\n\nfirst\n\n## Beta\n\nsecond\n\n## Gamma\n\nthird\n";
const choices = [
	{ id: "execute", label: "Approve and execute", detail: "Start fresh with just the plan" },
	{ id: "compact", label: "Approve and compact context" },
	{ id: "keep", label: "Approve and keep context", meta: "~378k / 1m", disabled: "Context is too full" },
];
async function open(omit: string[] = [], initialIndex = 0, source = plan) {
	const peer = await nativeShell(undefined, { kinds: TSP_KINDS.filter(k => !omit.includes(k)) });
	const onPick = vi.fn(),
		onChange = vi.fn(),
		onCancel = vi.fn(),
		onSave = vi.fn(),
		onPlanEdited = vi.fn(),
		onFeedbackChange = vi.fn();
	const model = new PlanReviewModel(
		source,
		{
			options: choices,
			promptTitle: "Choose how to proceed",
			initialIndex,
			refine: { id: "refine", label: "Refine plan" },
			slider: {
				index: 0,
				segments: [
					{ label: "default", detail: "Sonnet" },
					{ label: "slow", detail: "Opus" },
				],
				onChange,
			},
		},
		{ onPick, onCancel, onSave, onPlanEdited, onFeedbackChange },
		{ theme: currentTheme, size: () => peer.shell.size() },
	);
	showSheet(peer.shell, planReviewSheet(model), () => PlanReview({ model }));
	const action = (key: string, act: string) =>
		peer.send({ ev: "action", sf: peer.sf, id: peer.node("menu", key).id, act });
	return { ...peer, action, onPick, onChange, onCancel, onSave, onPlanEdited, onFeedbackChange };
}
it("exposes the plan title, editable body, decision menu and tier on the negotiated sheet", async () => {
	await using p = await open();
	expect(p.node("overlay").p.head).toBe("Plan");
	expect(p.node("doc", "doc").p).toMatchObject({
		role: "omp.plan.doc",
		text: plan.slice(7),
		edit: true,
		comment: true,
		comments: [],
	});
	expect(p.node("list", "toc")).toBeDefined();
	expect(() => p.node("list", "options")).toThrow("No list");
	const dock = p.node("row", "dock");
	expect(dock.p).toMatchObject({ role: "omp.plan.dock", gap: "sm", align: "center" });
	expect(p.children(dock).map(n => (n.k === "spacer" ? n.k : n.id.split("/").at(-1)))).toEqual([
		"approve",
		"model",
		"spacer",
		"save",
		"cancel",
	]);
	expect(p.node("buttons", "approve").p).toMatchObject({ variant: "split", role: "omp.plan.approve" });
	expect(p.node("button", "main").p).toMatchObject({
		text: "Approve",
		variant: "primary",
		keys: ["enter"],
		actions: { click: "approve" },
	});
	expect(p.node("menu", "more").p).toMatchObject({
		trigger: "primary",
		icon: "chev",
		title: "Approve options",
		align: "start",
		items: [
			choices[0],
			choices[1],
			{ id: "keep", label: choices[2]!.label, detail: choices[2]!.meta, disabled: choices[2]!.disabled },
		],
	});
	expect(p.node("menu", "model").p).toMatchObject({
		role: "omp.plan.model",
		text: "Sonnet",
		caret: true,
		items: [
			{ id: "tier:0", label: "default", detail: "Sonnet", radio: "tier", checked: true },
			{ id: "tier:1", label: "slow", detail: "Opus", radio: "tier", checked: false },
		],
	});
	p.action("model", "tier:1");
	expect(p.onChange).toHaveBeenCalledWith(1);
	p.action("more", "keep");
	expect(p.onPick).not.toHaveBeenCalled();
	p.action("more", "compact");
	expect(p.onPick).toHaveBeenCalledWith("compact");
});
it("makes Enter run the advertised main action, not the hidden seeded option", async () => {
	await using p = await open([], 1);
	expect(p.node("button", "main").p.actions).toEqual({ click: "approve" });
	p.type("\x1b[C");
	p.type("\x1b[D");
	p.type("\r");
	expect(p.onChange.mock.calls).toEqual([[1], [0]]);
	expect(p.onPick.mock.calls).toEqual([["execute"]]);
});
it("ignores an Enter still held from before the review opened", async () => {
	await using p = await open();
	p.type("\x1b[13;1:2u");
	p.type("\x1b[13;1:3u");
	expect(p.onPick).not.toHaveBeenCalled();
	p.type("\x1b[13;1:1u");
	expect(p.onPick.mock.calls).toEqual([["execute"]]);
});
it("cancels review on Escape", async () => {
	await using p = await open();
	p.type("\x1b[27u");
	expect(p.onCancel).toHaveBeenCalledTimes(1);
	expect(p.onPick).not.toHaveBeenCalled();
});
it("saves the complete plan without closing the sheet", async () => {
	await using p = await open();
	p.click("button", "save");
	expect(p.onSave).toHaveBeenCalledWith(plan);
	expect(p.onPick).not.toHaveBeenCalled();
	expect(p.onCancel).not.toHaveBeenCalled();
	p.click("button", "main");
	expect(p.onPick).toHaveBeenCalledWith("execute");
});
it("round-trips native comments, Contents, feedback edits, removal and Refine", async () => {
	await using p = await open();
	const at = plan.slice(7).indexOf("second");
	const doc = () => p.node("doc", "doc");
	const annotate = (note: string) => p.send({ ev: "comment", sf: p.sf, id: doc().id, quote: "second", at, note });
	annotate("too vague");
	expect(p.onFeedbackChange).toHaveBeenLastCalledWith(
		'Refinement feedback on the plan:\n\n## Beta\n> "second"\n- too vague\n',
	);
	expect(doc().p.comments).toEqual([{ id: "c1", quote: "second", at, note: "too vague" }]);
	expect(() => p.node("list", "toc")).toThrow("No list");
	expect(p.node("button", "main").p).toMatchObject({ text: "Refine", actions: { click: "refine" } });
	p.send({ ev: "comment", sf: p.sf, id: doc().id, comment: "c1", note: "name the API" });
	expect(p.onFeedbackChange.mock.lastCall?.[0]).toContain("- name the API");
	p.send({ ev: "uncomment", sf: p.sf, id: doc().id, comment: "c1" });
	expect(p.onFeedbackChange).toHaveBeenLastCalledWith("");
	expect(p.node("button", "main").p.text).toBe("Approve");
	annotate("again");
	p.click("button", "main");
	expect(p.onPick).toHaveBeenCalledWith("refine");
});
it("keeps a comment anchored after a document edit and reports the complete plan", async () => {
	await using p = await open();
	const doc = () => p.node("doc", "doc");
	const text = plan.slice(7);
	p.send({ ev: "comment", sf: p.sf, id: doc().id, quote: "third", at: text.indexOf("third"), note: "split it" });
	const edited = text.replace("first", "first, then a much longer opening step");
	p.send({ ev: "change", sf: p.sf, id: doc().id, text: edited });
	expect(p.onPlanEdited).toHaveBeenCalledWith("# Plan\n" + edited);
	expect(doc().p).toMatchObject({
		text: edited,
		comments: [{ id: "c1", quote: "third", at: edited.indexOf("third"), note: "split it" }],
	});
	expect(p.onFeedbackChange.mock.lastCall?.[0]).toContain('## Gamma\n> "third"\n- split it');
});
for (const omit of [["doc", "buttons", "menu"], ["menu"], ["buttons"]])
	it("navigates legacy options and steps tiers without " + omit.join(", "), async () => {
		await using p = await open(omit);
		expect(() => p.node("row", "dock")).toThrow("No row");
		const list = p.node("list", "options");
		expect(p.children(list).map(n => n.p.label)).toEqual([
			choices[0]!.label,
			choices[1]!.label,
			"Approve and keep context (~378k / 1m)",
			"Save",
		]);
		expect(p.children(list)[2]!.p.disabled).toBe(true);
		if (omit.includes("doc")) expect(p.node("md", "s1").p.text).toContain("first");
		else expect(p.node("doc", "doc").p.edit).toBe(true);
		for (const code of ["C", "C", "D", "1;2C", "1;2D", "B", "A"]) p.type("\x1b[" + code);
		p.type("\r");
		expect(p.onPick).not.toHaveBeenCalled();
		p.type("\r");
		expect(p.onChange.mock.calls).toEqual([[1], [0]]);
		expect(p.onPick).toHaveBeenCalledWith("compact");
	});

it("keeps the prompt and a clickable Cancel without a split dock", async () => {
	await using p = await open(["menu"]);
	expect(p.node("text", "prompt").p.text).toBe("Choose how to proceed");
	p.click("button", "cancel");
	expect(p.onCancel).toHaveBeenCalledTimes(1);
	expect(p.onPick).not.toHaveBeenCalled();
});

it("uses the heading as the sheet title without consuming the introduction", async () => {
	const body = "\nintro\n\n## Alpha\n\na\n\n## Beta\n\nb\n";
	await using p = await open([], 0, "# Ship credits\n" + body);
	expect(p.node("overlay").p.head).toBe("Ship credits");
	expect(p.node("doc", "doc").p).toEqual({
		role: "omp.plan.doc",
		text: body,
		edit: true,
		comment: true,
		comments: [],
	});
});
