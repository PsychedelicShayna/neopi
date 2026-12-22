import { nativeShell } from "../../../helpers/native-shell";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { signal, type JSXNode, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { getLocale } from "@oh-my-pi/pi-utils/i18n";
import { setDisplayLocale } from "../../../../src/ui/locale";
import { getKeybindings, setKeybindings, KeybindingsManager } from "../../../../src/config/keybindings/keybindings";
import { APPROVE_ARM_MS } from "../../../../src/modes/view-model/overlays/approval-dialog";
import { ApprovalDialog, type ApprovalDialogOptions } from "../../../../src/ui/overlays/panels/approval-dialog";
import { LoginDialog, LoginDialogState } from "../../../../src/ui/overlays/panels/login-dialog";
import { mountLayer } from "../../../helpers/layer-terminal";
const cleanup: (() => void)[] = [];
beforeEach(() => {
	const previous = getKeybindings(),
		locale = getLocale();
	setKeybindings(KeybindingsManager.inMemory());
	cleanup.push(() => {
		setKeybindings(previous);
		setDisplayLocale(locale);
	});
});
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	vi.useRealTimers();
});
function mount(view: () => JSXNode) {
	const layer = mountLayer(view);
	cleanup.push(layer.dispose);
	const root = layer.term.surface.layer()[0]!;
	const env = corpusEnvironment("dark");
	function nodes(node: UiNode = root): UiNode[] {
		return [node, ...node.children().flatMap(child => nodes(child))];
	}
	const find = (key: string) => nodes().find(n => n.key() === key);
	const get = (key: string) => {
		const node = find(key);
		if (!node) throw Error("missing " + key);
		return node;
	};
	const click = (act: string) => {
		const node = nodes().find(n => (n.props() as { actions?: { click?: string } }).actions?.click === act);
		if (!node) throw Error("missing action " + act);
		const path = pathTo([root], node);
		bubbleEvent(path, { type: "action", key: keypathOf(path), act, mods: [] });
	};
	const choose = (item: string) => {
		const path = pathTo([root], get("choices"));
		bubbleEvent(path, { type: "select", key: keypathOf(path), item });
	};
	const rows = (width = 80) => paintNode(env, root, width).rows;
	return {
		nodes,
		find,
		get,
		click,
		choose,
		rows,
		text: (width = 80) => Bun.stripANSI(rows(width).join("\n")),
		press: layer.press,
		raw: layer.handleInput,
		paste: (text: string) => layer.term.paste(text),
	};
}
function approval(options: ApprovalDialogOptions = {}, prompt = "Allow tool: write\nPath: /sample") {
	const approve = vi.fn(),
		deny = vi.fn();
	let now = 0;
	const panel = mount(() =>
		ApprovalDialog({ prompt, options: { ...options, now: () => now }, onApprove: approve, onDeny: deny }),
	);
	return {
		...panel,
		approve,
		deny,
		advance: (ms = APPROVE_ARM_MS) => {
			now = ms;
		},
		selected: () => (panel.get("choices").props() as { selected: string }).selected,
	};
}
it("keeps the Spanish denial action and the original tool prompt", () => {
	setDisplayLocale("es");
	const d = approval();
	expect(d.text(160)).toContain("Allow tool: write");
	expect(d.text(160)).toContain("aprobar");
	expect(d.text(160)).toContain("rechazar");
	d.click("deny");
	expect(d.deny).toHaveBeenCalledTimes(1);
	expect(d.approve).not.toHaveBeenCalled();
});
it("names the key that denies, and what Enter does on the highlighted choice while drafting", () => {
	const draft = signal(false);
	const d = approval({ draft: { hasDraft: draft, handleInput: vi.fn(), handlePaste: vi.fn() } });
	expect(d.text(160)).toMatch(/Ctrl\+C deny/i);
	expect(d.text(160)).not.toMatch(/Esc\w* deny/i);
	draft.set(true);
	expect(d.text(160)).toContain("deny and send");
	d.press("up", "up");
	expect(d.selected()).toBe("once");
	expect(d.text(160)).not.toContain("deny and send");
});
it("arms keys, native buttons, session and grant rows at 500 ms, never delaying denial", () => {
	expect(APPROVE_ARM_MS).toBe(500);
	for (const method of ["enter", "ctrl+enter", "ctrl+q", "approve", "once", "session", "grant0"]) {
		const d = approval({
			session: { label: "Approve for session" },
			grants: [{ label: "File", alwaysLabel: "Always file" }],
		});
		const attempt = () => {
			if (method === "approve") d.click(method);
			else if (["once", "session", "grant0"].includes(method)) d.choose(method);
			else d.press(method);
		};
		attempt();
		d.advance(499);
		attempt();
		expect(d.approve).not.toHaveBeenCalled();
		expect(d.deny).not.toHaveBeenCalled();
		d.advance();
		attempt();
		expect(d.approve).toHaveBeenCalledTimes(1);
		expect(d.approve).toHaveBeenCalledWith(
			method === "grant0"
				? { kind: "grant", index: 0, remember: false }
				: { kind: method === "session" ? "session" : "once" },
		);
	}
	for (const route of ["key", "button", "choice"]) {
		const d = approval();
		if (route === "key") d.press("ctrl+c");
		else if (route === "button") d.click("deny");
		else d.choose("deny");
		expect(d.deny).toHaveBeenCalledTimes(1);
		expect(d.approve).not.toHaveBeenCalled();
	}
	const d = approval();
	d.advance();
	d.press("up");
	expect(d.text(60)).toMatch(/\S Deny/);
	d.press("enter");
	expect(d.deny).toHaveBeenCalledTimes(1);
	expect(d.approve).not.toHaveBeenCalled();
});
it("orders session and grant choices and remembers only the chosen scope", () => {
	const session = approval({ session: { label: "Approve bash for this session" } });
	const labels = (d: { text(): string }) =>
		d
			.text()
			.split("\n")
			.filter(l => /Approve|Deny|Remember/.test(l))
			.map(l => l.replace(/[│❯>\s]+/g, " ").trim());
	expect(labels(session)).toEqual(["Approve", "Approve bash for this session", "Deny"]);
	session.press("down");
	expect(session.selected()).toBe("session");
	session.advance();
	session.press("enter");
	expect(session.approve).toHaveBeenCalledWith({ kind: "session" });
	const d = approval({
		grants: [
			{ label: "Approve Directory", alwaysLabel: "Always Approve Directory" },
			{ label: "Approve File", alwaysLabel: "Always Approve File" },
		],
	});
	expect(labels(d).slice(1)).toEqual(["Approve Directory", "Approve File", "Approve Once", "Deny"]);
	expect(d.selected()).toBe("once");
	d.advance();
	d.press("up", "up", "up", "enter");
	expect(labels(d).slice(1, 3)).toEqual(["Always Approve Directory", "Always Approve File"]);
	d.press("down", "down", "enter");
	expect(d.approve).toHaveBeenCalledWith({ kind: "grant", index: 1, remember: true });
	expect(d.approve).toHaveBeenCalledTimes(1);
});
// v19.8.6 lets Up and Down reach the choices while a draft is open; approval-dialog-draft-navigation.test.tsx covers it.
it.skip("routes arrows and Enter to a live draft and restores approval when it empties", () => {
	const draft = signal(false),
		keys: string[] = [];
	const d = approval(
		{
			draft: {
				hasDraft: draft,
				handleInput: key => {
					keys.push(key.id);
					draft.set(true);
				},
				handlePaste: vi.fn(),
			},
		},
		"Allow tool: bash\n" + Array.from({ length: 20 }, (_, i) => "Line " + i).join("\n"),
	);
	d.press("enter", "pageDown");
	expect(keys).toEqual([]);
	expect(d.text(60)).not.toContain("Line 0");
	expect(d.text()).toContain("❯ Approve");
	d.press("n", "o", "up", "enter", "escape");
	expect(keys).toEqual(["n", "o", "up", "enter", "escape"]);
	expect(d.selected()).toBe("deny");
	expect(d.text()).toContain("❯ Deny and send message");
	draft.set(false);
	expect(d.text()).toContain("❯ Approve");
	expect(d.deny).not.toHaveBeenCalled();
	d.press("ctrl+c");
	expect(d.deny).toHaveBeenCalledTimes(1);
	expect(d.approve).not.toHaveBeenCalled();
});
it("restarts the denial countdown for keys and native Details, and expires exactly once", () => {
	vi.useFakeTimers();
	const events: string[] = [];
	const d = approval({
		timeout: 1000,
		fullPrompt: "Allow tool: write\nall details",
		onTimeoutStart: () => events.push("start"),
		onTimeoutReset: () => events.push("reset"),
		onTimeout: () => events.push("timeout"),
	});
	expect(events).toEqual(["start"]);
	for (const act of [() => d.press("down"), () => d.press("alt+e"), () => d.click("expand")]) {
		vi.advanceTimersByTime(900);
		act();
	}
	vi.advanceTimersByTime(900);
	expect(d.deny).not.toHaveBeenCalled();
	expect(events).toEqual(["start", "reset", "reset", "reset"]);
	vi.advanceTimersByTime(1100);
	expect(events.at(-1)).toBe("timeout");
	expect(d.deny).toHaveBeenCalledTimes(1);
	expect(d.approve).not.toHaveBeenCalled();
});
it("denies instead of approving when the real timer expires", async () => {
	const expired = Promise.withResolvers<void>();
	const d = approval({ timeout: 1, onTimeout: () => expired.resolve() });
	await expired.promise;
	expect(d.deny).toHaveBeenCalledTimes(1);
	expect(d.approve).not.toHaveBeenCalled();
});
it("caps the scroll area and pages the expanded details without hiding the choices", () => {
	const d = approval({
		fullPrompt:
			"Allow tool: write\n" + Array.from({ length: 60 }, (_, i) => "line " + i + " " + "x".repeat(80)).join("\n"),
	});
	expect(d.get("details-scroll").props().max).toEqual({ lines: 8 });
	d.click("expand");
	expect(d.get("details-scroll").props().max).toEqual({ lines: 8 });
	d.raw("\x1b[6~");
	expect(d.get("details").scroll()).toEqual({ by: "page-down", n: 1 });
	expect(d.text()).toContain("❯ Approve");
	expect(d.text()).toContain("Deny");
});
it("wraps all expanded details even mid-draft and collapses on the advertised button", () => {
	const routed = vi.fn();
	const d = approval(
		{
			fullPrompt:
				"Allow tool: bash\nCommand: echo ok && " + "x".repeat(120) + " && echo trailing-marker\nsecond line",
			draft: { hasDraft: () => true, handleInput: routed, handlePaste: vi.fn() },
		},
		"Allow tool: bash\nCommand: echo ok …",
	);
	const body = () => d.text(60).replace(/[│\s]+/g, "");
	expect(body()).not.toContain("trailing-marker");
	d.press("alt+e");
	expect(routed).not.toHaveBeenCalled();
	expect(body()).toContain("trailing-marker");
	expect(body()).toContain("secondline");
	expect(d.get("details").children()[0]!.props()).not.toHaveProperty("truncate", "end");
	d.click("expand");
	expect(body()).not.toContain("trailing-marker");
	expect(approval().find("expand")).toBeUndefined();
});
it("shows only actual compound command segments as covered or prompted", () => {
	const prompt = "Allow tool: bash\nCommand:\n  ✓ git status (allowed: git status*)\n  ? bun test (requires approval)";
	const d = approval({ fullPrompt: prompt }, prompt);
	expect(
		d
			.get("details")
			.children()
			.map(n => n.props()),
	).toEqual([
		{ text: "Command:", truncate: "end" },
		{
			spans: [
				{ t: "  " },
				{ s: "success", t: "✓" },
				{ t: " " },
				{ s: "dim", t: "git status (allowed: git status*)" },
			],
			truncate: "end",
		},
		{
			spans: [
				{ t: "  " },
				{ s: "warning", t: "?" },
				{ t: " " },
				{ s: "accent strong", t: "bun test" },
				{ s: "warning", t: " (requires approval)" },
			],
			truncate: "end",
		},
	]);
	const rows = d.rows();
	expect(rows.find(l => l.includes("git status"))).toBeDefined();
	expect(rows.find(l => l.includes("bun test"))).toContain("\x1b[1m");
	const literal = "  ✓ echo sample (allowed: echo*)";
	const plain = approval({}, "Allow tool: bash\nCommand: true\n" + literal);
	expect(plain.get("details").children()[1]!.props()).toEqual({ text: literal, truncate: "end" });
});
it("reveals the first prompted segment below the fold in both views", () => {
	const d = approval(
		{},
		[
			"Allow tool: bash",
			"Command:",
			...Array.from({ length: 8 }, (_, i) => `  ✓ git status dir${i} (allowed: git status*)`),
			"  ? bun test (requires approval)",
		].join("\n"),
	);
	expect(d.text()).toContain("? bun test (requires approval)");
	expect(
		d
			.get("details")
			.children()
			.filter(n => n.reveal())
			.map(n => [n.key(), n.reveal()]),
	).toEqual([["9", "nearest"]]);
});
it("keeps the device link, primary Open and Continue actions, paste and cancellation", async () => {
	const done = vi.fn(),
		state = new LoginDialogState("openai-codex", done, vi.fn());
	const d = mount(() => LoginDialog({ state }));
	const url = "https://auth.example.com/authorize?x=1";
	state.showAuth(url, "Enter code: ABCD-1234");
	const button = (act: string) =>
		d
			.nodes()
			.find(n => (n.props() as { actions?: { click?: string } }).actions?.click === act)
			?.props();
	expect(button("copy")).toMatchObject({ href: "ABCD-1234" });
	expect(button("open")).toMatchObject({ href: url, tone: "accent" });
	expect(button("submit")).toBeUndefined();
	const pending = state.showManualInput("Paste the authorization code:");
	expect(button("submit")).toMatchObject({ tone: "accent" });
	expect(button("open")?.tone).toBeUndefined();
	d.paste("code-123");
	d.click("submit");
	expect(await pending).toBe("code-123");
	const cancelled = state.showManualInput("Paste the authorization code:");
	d.click("cancel");
	await expect(cancelled).rejects.toThrow("Login cancelled");
	expect(done).toHaveBeenCalledWith(false, "Login cancelled");
});
it("leaves authorization pending on Escape and cancels on Ctrl+C", async () => {
	const done = vi.fn(),
		state = new LoginDialogState("openai-codex", done, vi.fn());
	const d = mount(() => LoginDialog({ state }));
	const pending = state.showManualInput("Paste the authorization code:");
	d.press("escape");
	expect(done).not.toHaveBeenCalled();
	d.press("ctrl+c");
	await expect(pending).rejects.toThrow("Login cancelled");
	expect(done).toHaveBeenCalledWith(false, "Login cancelled");
});
it("login secrets keep grapheme selection separate from the submitted value", async () => {
	await using ui = await nativeShell();
	const state = new LoginDialogState("openai-codex", vi.fn(), vi.fn());
	ui.shell.overlays.show(() => LoginDialog({ state }));
	const pending = state.showPrompt({ message: "Fixture", secret: true });
	const id = ui.node("input").id;
	ui.send({ ev: "edit", sf: ui.sf, id, len: 0, from: 0, to: 0, text: "a👩‍🎤b", cursor: 6 });
	expect(ui.node("input").p).toMatchObject({ text: "•••", cursor: 2 });
	ui.send({ ev: "edit", sf: ui.sf, id, len: 3, from: 1, to: 2, text: "Z", cursor: 2 });
	ui.click("button", "submit");
	expect(await pending).toBe("aZb");
});
