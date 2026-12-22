/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeAll, expect, it, vi } from "bun:test";
import { Settings, isSettingsInitialized } from "../../../src/config/settings";
import { ExtensionUiController } from "../../../src/modes/controllers/extension-ui-controller";
import { AskDialogModel, AskDialog } from "../../../src/ui/overlays/panels/ask-dialog";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { nativeShell } from "../../helpers/native-shell";
beforeAll(async () => {
	if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
	initTheme();
});
afterEach(() => vi.restoreAllMocks());
const questions = [
	{
		id: "policy",
		question: "How should frames without credits be handled?",
		options: [{ label: "Drop them" }, { label: "Park them" }, { label: "Block" }],
		recommended: 1,
	},
	{ id: "flag", question: "Ship behind a flag?", options: [{ label: "Yes" }, { label: "No" }] },
];
async function host() {
	const ctx = createInteractiveModeContext({
		session: { getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }) },
	});
	const controller = new ExtensionUiController(ctx);
	ctx.shell.transcript.append(() => <text key="why" text="Why this decision" />);
	const peer = await nativeShell(ctx.shell);
	return {
		...peer,
		controller,
		composer: ctx.composer,
		ask: () => controller.showAskDialog(questions),
		review: () => peer.children(peer.node("col", "review")).map(n => n.p.text),
	};
}
async function submit(click: boolean) {
	await using h = await host();
	const pending = h.ask();
	const next = () => (click ? h.click("button", "submit") : h.type("\r"));
	expect(h.node("text", "why").p.text).toBe("Why this decision");
	expect(h.surface().main.at(-1)?.p.role).toBe("omp.ask.card");
	expect(h.surface().layer).toEqual([]);
	expect(h.node("editor").id).toContain("dock/");
	expect(h.node("item", "option:1").p).toMatchObject({ label: [{ t: "Park them" }], value: [{ t: "Recommended" }] });
	expect(h.node("item", "option:1").p.tone).toBeUndefined();
	expect(h.node("button", "submit").p.text).toBe("Next");
	next();
	h.type("\x1b[B");
	next();
	expect(h.review()).toContain("2. Ship behind a flag?: No");
	expect(h.node("button", "submit").p.text).toBe("Submit");
	next();
	const answer = await pending;
	expect(answer).toMatchObject({
		kind: "submit",
		results: [
			{ id: "policy", selectedOptions: ["Park them"] },
			{ id: "flag", selectedOptions: ["No"] },
		],
	});
	return answer;
}
it("keeps Ask inline above the draft and sends identical reviewed answers by click or Enter", async () => {
	expect(await submit(true)).toEqual(await submit(false));
});
it("marks only chosen answers, reopens folded questions and reviews unanswered rows", async () => {
	await using h = await host();
	const pending = h.ask();
	h.click("button", "submit");
	expect(JSON.stringify(h.tree(h.node("col", "q0").id))).toContain("✓");
	h.click("col", "q0");
	expect(h.node("item", "option:1").p.tone).toBe("accent");
	expect(h.node("item", "option:0").p.tone).toBeUndefined();
	h.click("button", "review");
	expect(h.review().slice(-2)).toEqual([
		"1. How should frames without credits be handled?: Park them",
		"2. Ship behind a flag?: unanswered",
	]);
	h.click("button", "open:0");
	h.click("col", "q1");
	h.send({ ev: "activate", sf: h.sf, id: h.node("list", "q1").id, item: "option:0" });
	h.click("button", "submit");
	expect(await pending).toMatchObject({ results: [{ selectedOptions: ["Park them"] }, { selectedOptions: ["Yes"] }] });
});
it("moves past cancelled Other on Next without reopening the editor", async () => {
	await using h = await host();
	const pending = h.ask();
	h.click("button", "submit");
	h.send({ ev: "activate", sf: h.sf, id: h.node("list", "q1").id, item: "other" });
	expect(h.shell.overlays.open()).toBe(true);
	h.type("\x03");
	await Bun.sleep(0);
	expect(h.shell.overlays.open()).toBe(false);
	h.click("button", "submit");
	expect(h.review().slice(-2)).toEqual([
		"1. How should frames without credits be handled?: Park them",
		"2. Ship behind a flag?: unanswered",
	]);
	h.click("button", "cancel");
	expect(await pending).toBeUndefined();
});
it("hands Hide to the composer, ignores stale actions and restores the same pending question", async () => {
	await using h = await host();
	const pending = h.ask();
	h.click("button", "submit");
	const stale = h.node("button", "submit").id;
	const list = h.node("list", "q1").id;
	h.click("button", "hide");
	expect(h.shell.focused()).toBe(h.composer.field);
	h.send({ ev: "action", sf: h.sf, id: stale, act: "submit" });
	h.send({ ev: "activate", sf: h.sf, id: list, item: "option:1" });
	expect(h.shell.focused()).toBe(h.composer.field);
	expect(() => h.node("list", "q1")).toThrow("No list");
	h.type("x");
	expect(h.composer.text()).toBe("x");
	h.click("button", "show");
	expect(h.node("list", "q1").p.selected).toBe(h.node("item", "option:0").id);
	h.composer.setText("");
	h.type("\x1bh");
	expect(h.node("button", "show").p.text).toBe("Show");
	h.type("\r");
	expect(h.node("list", "q1").p.selected).toBe(h.node("item", "option:0").id);
	h.click("button", "submit");
	h.click("button", "submit");
	expect(await pending).toMatchObject({ results: [{ selectedOptions: ["Park them"] }, { selectedOptions: ["Yes"] }] });
});
it("resets a nearly expired timer on Hide and permits Skip but not a late Submit or selection", async () => {
	await using h = await nativeShell();
	const onSubmit = vi.fn(),
		onCancel = vi.fn(),
		claimKeys = vi.fn();
	const model = new AskDialogModel(
		questions,
		{ onSubmit, onCancel, onPrompt: async () => undefined },
		{ timeout: 3000, claimKeys },
	);
	h.shell.dock.slot("ask").set(() => AskDialog({ model }));
	model.tick();
	model.tick();
	h.click("button", "hide");
	model.tick();
	expect(h.node("text", "remaining").p.text).toBe("2s");
	model.action("submit", "actions/submit");
	model.rowEvent("select", "q0", "option:0");
	expect(claimKeys).not.toHaveBeenCalled();
	h.click("button", "cancel");
	expect(onSubmit).not.toHaveBeenCalled();
	expect(onCancel).toHaveBeenCalledTimes(1);
});
it("docks approval details and guards grants for 500 ms, not Details or Deny", async () => {
	await using h = await host();
	let now = 1000;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const prompt = {
		compact: "Allow tool: write\nPath: /sample",
		full: "Allow tool: write\nPath: /sample\nMore information",
		session: "Approve for session",
	};
	const pending = h.controller.showCollabAwareApproval(prompt);
	expect(h.surface().layer).toEqual([]);
	const details = h.node("col", "details");
	expect(details.id).toContain("dock/");
	expect(h.children(details)[0]!.p.text).toBe("Path: /sample");
	h.click("button", "expand");
	expect(JSON.stringify(h.tree(details.id))).toContain("More information");
	now = 1499;
	h.click("button", "approve");
	expect(h.shell.dock.slot("approval").occupied()).toBe(true);
	now = 1500;
	h.click("button", "approve");
	expect(await pending).toBe("once");
	const denied = h.controller.showCollabAwareApproval(prompt);
	h.click("button", "deny");
	expect(await denied).toBe("deny");
});
it("requires fresh confirmation for each question and the review", async () => {
	await using h = await host();
	const pending = h.ask();
	h.type("\r");
	h.type("\x1b[13;1:2u");
	h.type("\x1b[13;1:2u");
	expect(h.node("list", "q1").p.role).toBe("omp.ask.options");
	h.type("\r");
	h.type("\x1b[13;1:2u");
	expect(h.review()).toContain("2. Ship behind a flag?: Yes");
	h.type("\r");
	expect(await pending).toMatchObject({ kind: "submit" });
});
it("does not arm a held Enter and lets fresh Enter deny immediately", async () => {
	await using h = await host();
	let now = 1000;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const prompt = { compact: "Allow tool: write", full: "Allow tool: write" };
	const pending = h.controller.showCollabAwareApproval(prompt);
	now = 1499;
	h.type("\r");
	now = 1500;
	h.type("\x1b[13;1:2u");
	h.type("\x1b[13;5:2u");
	expect(h.shell.dock.slot("approval").occupied()).toBe(true);
	h.type("\r");
	expect(await pending).toBe("once");
	const deny = h.controller.showCollabAwareApproval(prompt);
	h.type("\x1b[B");
	h.type("\r");
	expect(await deny).toBe("deny");
});
