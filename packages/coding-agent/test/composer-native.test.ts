import { attachQueueShorthand } from "../src/ui/composer/queue-shorthand";
import { jsx, setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { mountNode } from "../src/ui/shell/views";
import type { NativeNode } from "./helpers/native-shell";
import { WorkingRow } from "../src/ui/dock";
import { key, sendKey } from "./ui/composer/harness";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "bun:test";
import { createRoot, signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getKeybindings, setKeybindings, KeybindingsManager } from "../src/config/keybindings/keybindings";
import { initTheme } from "../src/ui/theme/service";
import { Composer } from "../src/ui/composer";
import { AppFrame } from "../src/modes/interactive/frame";
import { nativeShell } from "./helpers/native-shell";
import { corpusStatusFacts } from "./ui/status/fixture";
import { displayLocale, setDisplayLocale } from "../src/ui/locale";
const initialTheme = currentTheme(),
	initialKeys = getKeybindings(),
	initialLocale = displayLocale();
const cleanups: (() => void)[] = [];
beforeAll(() => {
	initTheme();
	setDisplayLocale("en");
});
afterAll(() => {
	setCurrentTheme(initialTheme);
	setDisplayLocale(initialLocale);
});
afterEach(() => {
	for (const dispose of cleanups.splice(0).reverse()) dispose();
	setKeybindings(initialKeys);
	setDisplayLocale("en");
});
interface Node {
	k: string;
	key?: string;
	p?: Record<string, unknown>;
	c?: Node[];
}
function nodes(n: Node): Node[] {
	return [n, ...(n.c ?? []).flatMap(nodes)];
}
const env = corpusEnvironment("dark");
function setup() {
	const composer = createRoot(dispose => {
		cleanups.push(dispose);
		return new Composer();
	});
	const tree = () => describeTree(composer.node, env) as Node;
	const role = (r: string) => nodes(tree()).find(n => n.p?.role === `omp.composer.${r}`);
	const field = () => nodes(tree()).find(n => n.k === "editor")!.p!;
	const click = (act: string) => bubbleEvent([composer.node], { type: "action", key: "bar", act, mods: [] });
	return { composer, tree, role, field, click };
}
it("distinguishes an excluded shell command, code sigils and ordinary prose", () => {
	const { composer, tree, role, field } = setup();
	composer.setState({ shell: { kind: "bash", excluded: true } });
	composer.setText("!! ls");
	expect(tree().p?.role).toBe("omp.editor.bash");
	expect(nodes(role("mode")!).map(n => n.k)).toEqual(["row", "icon", "text"]);
	expect(role("mode")!.c![0]!.p?.name).toBe("eye-off");
	composer.setState({ shell: { kind: "python", excluded: true } });
	composer.setText("  $$ df.describe()");
	expect(field()).toMatchObject({ lang: "python", decor: [{ from: 0, to: 5, s: "hide" }] });
	composer.setState({ shell: { kind: "python", excluded: false } });
	expect(tree().p?.role).toBe("omp.editor.python");
	expect(nodes(role("mode")!).some(n => n.k === "icon")).toBe(false);
	composer.setState({ shell: { kind: "bash" } });
	composer.setText("!ultrathink ls");
	expect(field()).toMatchObject({ lang: "bash", decor: [{ from: 0, to: 1, s: "hide" }] });
	composer.setState({});
	composer.setText("$ ultrathink");
	expect(tree().p?.role).toBe("omp.editor");
	expect(role("mode")).toBeUndefined();
	expect(field().lang).toBeUndefined();
	expect(field().decor).not.toEqual(expect.arrayContaining([expect.objectContaining({ s: "hide" })]));
});
for (const [binding, title] of [
	[undefined, "Stop  Ctrl+C"],
	["ctrl+g", "Stop  Ctrl+G"],
	[null, "Stop"],
] as const)
	it(`advertises the effective interrupt key: ${title}`, () => {
		setKeybindings(KeybindingsManager.inMemory(binding === undefined ? {} : { "app.interrupt": binding ?? [] }));
		const { composer, tree, role } = setup();
		expect(tree().p?.tone).toBeUndefined();
		expect(role("send")?.p).toMatchObject({ keys: ["enter"], actions: { click: "submit" } });
		composer.setState({ running: true });
		expect(tree().p?.tone).toBe("pending");
		expect(role("send")).toBeUndefined();
		expect(role("stop")?.p).toMatchObject({ tone: "error", title, actions: { click: "interrupt" } });
		setDisplayLocale("es");
		expect(role("stop")?.p?.title).toBe(title.replace("Stop", "Detener"));
	});
it("folds under Ask, switches Stop to Skip & send for a draft and restores it for a command", () => {
	const { composer, tree, role, click } = setup();
	const submit = vi.fn();
	composer.onSubmit = submit;
	composer.setState({ running: true });
	composer.setFaint(true);
	expect(tree().p?.folded).toBe(true);
	expect(role("stop")).toBeDefined();
	composer.setFaint(false);
	expect(tree().p?.folded).toBeUndefined();
	composer.setText("drop them instead");
	composer.setSkipsAsk(true);
	expect(role("mode")?.c?.[0]?.p?.spans).toEqual([{ s: "warning", t: "skips ask" }]);
	expect(role("stop")).toBeUndefined();
	expect(role("skip")?.p).toMatchObject({ text: "Skip & send", actions: { click: "submit" } });
	click("submit");
	expect(submit).toHaveBeenCalledWith("drop them instead");
	composer.setText("/model");
	composer.setSkipsAsk(false);
	expect(role("skip")).toBeUndefined();
	expect(role("stop")).toBeDefined();
});
it("keeps the bootstrap draft editable until send is enabled and submits once", () => {
	const { composer, field, click } = setup();
	const submit = vi.fn();
	composer.setDisableSubmit(true);
	composer.setText("editable draft");
	composer.onSubmit = submit;
	expect(field()).toMatchObject({ text: "editable draft", sendable: false });
	click("submit");
	expect(submit).not.toHaveBeenCalled();
	composer.setDisableSubmit(false);
	expect(field().sendable).toBe(true);
	click("submit");
	expect(submit.mock.calls).toEqual([["editable draft"]]);
	composer.setText("keep me");
	composer.onSubmit = undefined;
	expect(field().sendable).toBe(false);
	click("submit");
	bubbleEvent([composer.node, composer.field], { type: "send", key: "composer", text: "late submission" });
	expect(composer.text()).toBe("keep me");
	composer.onSubmit = submit;
	expect(field().sendable).toBe(true);
	click("submit");
	expect(submit.mock.calls).toEqual([["editable draft"], ["keep me"]]);
});
it("shows only the remaining prediction in place of the placeholder", () => {
	const { composer, field } = setup();
	composer.setNativePlaceholder([{ t: "“Fix login”", s: "em" }]);
	expect(field().placeholder).toEqual([{ t: "“Fix login”", s: "em" }]);
	composer.setPredictions({ choices: () => ["run the tests"], shown: vi.fn(), accepted: vi.fn() });
	expect(field().ghost).toBe("run the tests");
	expect(field().placeholder).toBeUndefined();
	composer.setText("run");
	expect(field().ghost).toBe(" the tests");
	expect(field().placeholder).toBeUndefined();
});
function session() {
	const frame = createRoot(dispose => {
		cleanups.push(dispose);
		return new AppFrame({ version: "test", shape: "box", quiet: true });
	});
	frame.composer.onSubmit = vi.fn();
	const facts = signal(corpusStatusFacts());
	const compact = signal(false),
		rate = signal<number | undefined>(31.8);
	const actions = {
		"status.model": vi.fn(),
		"status.context": vi.fn(),
		"status.git": vi.fn(),
		"status.cost": vi.fn(),
		"status.usage": vi.fn(),
		"status.cache": vi.fn(),
		"status.path": vi.fn(),
		"status.tree": vi.fn(),
		"thinking.cycle": vi.fn(),
		"thinking.set": vi.fn(),
		"dictation.toggle": vi.fn(),
		"session.move": vi.fn(),
	};
	const view = { facts, settings: () => ({ preset: "default" as const, compactThinkingLevel: compact() }) };
	frame.setStatusLine(view, { actions, rate });
	return { frame, facts, compact, rate, actions, view };
}
it("keeps effort, model and rate independent in the negotiated native bar", async () => {
	const { frame, compact, rate, actions, facts } = session();
	await using peer = await nativeShell(frame.shell, {
		kinds: ["row", "text", "icon", "editor", "kbd", "effort", "rate", "meter", "col"],
	});
	const bar = () => peer.children(peer.node("row", "bar"));
	const effort = peer.node("row", "effort");
	expect(peer.children(effort).map(n => n.k)).toEqual(["effort", "text"]);
	expect(bar().findIndex(n => n.p.role === "omp.composer.rate")).toBe(bar().findIndex(n => n.id === effort.id) + 1);
	expect(peer.node("rate", "rate").p).toMatchObject({ value: 31.8, unit: "tok/s" });
	rate.set(32.4);
	expect(peer.node("rate", "rate").p.value).toBe(32.4);
	expect(peer.node("row", "effort").id).toBe(effort.id);
	rate.set(undefined);
	expect(bar().some(n => n.k === "rate")).toBe(false);
	peer.click("row", "effort");
	expect(actions["thinking.cycle"]).toHaveBeenCalledTimes(1);
	peer.click("row", "model");
	expect(actions["status.model"]).toHaveBeenCalledTimes(1);
	for (const level of ["off", "auto", "xhigh"] as const) {
		facts.set({ ...facts(), thinkingLevel: level });
		expect(peer.node("effort", "glyph").p.level).toBe(level);
	}
	compact.set(true);
	expect(bar().some(n => n.p.role === "omp.composer.effort")).toBe(false);
	expect(peer.node("effort", "effort").p).toMatchObject({
		level: "xhigh",
		actions: { click: "thinking.cycle" },
		title: expect.stringMatching(/^Thinking effort: xhigh  \S/),
	});
	peer.click("effort", "effort");
	expect(actions["thinking.cycle"]).toHaveBeenCalledTimes(2);
});
it("keeps a clickable standalone blocks meter when the terminal lacks effort", async () => {
	const { frame, compact, actions, facts } = session();
	compact.set(true);
	await using peer = await nativeShell(frame.shell, {
		kinds: ["row", "text", "icon", "editor", "kbd", "meter", "col"],
	});
	expect(peer.children(peer.node("row", "model"))[0]?.p.name).toBe("model");
	for (const [level, value] of [
		["high", 0.75],
		["off", 0],
		["auto", null],
	] as const) {
		facts.set({ ...facts(), thinkingLevel: level });
		const meter = peer.node("meter", "meter").p;
		expect(meter).toMatchObject({ style: "blocks", steps: 4 });
		// TSP omits nulls on mount and clears a previous value with a null patch.
		expect(meter.value).toBe(value ?? undefined);
		const glyph = nodes(describeTree(frame.composer.node, env) as Node).find(n => n.key === "meter");
		expect(glyph?.p?.value).toBe(value);
	}
	peer.click("row", "effort");
	expect(actions["thinking.cycle"]).toHaveBeenCalledTimes(1);
});
it("places dictation next to Send and holds the draft only during capture and transcription", async () => {
	const { frame, actions } = session();
	await using peer = await nativeShell(frame.shell);
	const bar = () => peer.children(peer.node("row", "bar"));
	expect(bar().some(n => n.p.role === "omp.composer.dictation")).toBe(false);
	for (const state of ["idle", "starting", "recording", "transcribing", "idle"] as const) {
		frame.dictation.set(state);
		const controls = bar();
		const mic = peer.node("row", "dictation");
		const hold = state === "recording" || state === "transcribing";
		expect(controls.at(-2)?.id).toBe(mic.id);
		expect(controls.at(-1)?.p.actions).toEqual(hold ? undefined : { click: "submit" });
		expect(peer.node("editor").p.sendable).toBe(!hold);
		expect(mic.p.actions).toEqual(state === "transcribing" ? undefined : { click: "dictation.toggle" });
		if (state === "starting" || state === "transcribing") {
			expect(mic.p.tone).toBe("pending");
			expect(peer.children(mic)[0]?.k).toBe("spinner");
		} else {
			expect(peer.children(mic)[0]?.p.name).toBe(state === "recording" ? "stop" : "mic");
			if (state === "recording") expect(mic.p.tone).toBe("error");
		}
		if (state === "starting") peer.click("row", "dictation");
	}
	expect(actions["dictation.toggle"]).toHaveBeenCalledTimes(1);
	frame.dictation.set(undefined);
	expect(bar().some(n => n.p.role === "omp.composer.dictation")).toBe(false);
});
for (const prefix of ["->", "=>"])
	it(`keeps ${prefix} on the typing line and dims just the shorthand`, () => {
		const { composer, field } = setup();
		setNativeRenderingForTest(true);
		cleanups.push(
			() => setNativeRenderingForTest(false),
			attachQueueShorthand(composer, () => currentTheme().symbols.symbol("nav.selected")),
		);
		for (const ch of `${prefix} add`) sendKey(composer.node, composer.field, key(ch));
		expect(field()).toMatchObject({ text: `${prefix} add`, cursor: 6, decor: [{ from: 0, to: 2, s: "dim" }] });
	});
it("never requests startup buffering on an ordinary frame", async () => {
	const { frame } = session();
	await using peer = await nativeShell(frame.shell);
	expect(peer.node("editor").p.typeahead).toBeUndefined();
	expect(peer.node("editor").p.sendable).toBe(true);
});
it("counts only the first queued pill and routes Edit through dequeue", async () => {
	const { frame } = session();
	const queue = frame.hud.queue;
	queue.onEdit = vi.fn();
	await using peer = await nativeShell(frame.shell);
	for (const count of [3, 1, 2]) {
		queue.groups.set([
			{ kind: "steering", messages: ["one", "two"].slice(0, count) },
			{ kind: "follow-up", messages: count === 3 ? ["three"] : [] },
		]);
		const pills = peer.children(peer.get(peer.get(peer.node("row", "edit").parent!).parent!));
		expect(pills).toHaveLength(count);
		expect(pills.map(p => peer.children(p).find(n => n.p.role === "omp.queue.count")?.p)).toEqual(
			Array.from({ length: count }, (_, i) =>
				i === 0 && count > 1
					? { text: `${count} queued`, title: `${count} messages queued`, role: "omp.queue.count" }
					: undefined,
			),
		);
		peer.click("row", "edit");
	}
	expect(queue.onEdit).toHaveBeenCalledTimes(3);
});
for (const meter of [true, false])
	it(`draws a retry countdown with a negotiated meter: ${meter}`, async () => {
		const { frame } = session();
		frame.shell.dock.slot("status").set(() =>
			WorkingRow({
				spec: {
					label: "Retrying",
					startedAt: 1000,
					variant: { kind: "retry", attempt: 1, max: 3, delayMs: 4000 },
					interruptKey: "escape",
				},
				now: () => 2000,
			}),
		);
		await using peer = await nativeShell(frame.shell, {
			kinds: ["col", "row", "text", "kbd", "spinner", "editor", "elapsed", "shimmer", ...(meter ? ["meter"] : [])],
		});
		if (meter) expect(peer.node("meter", "countdown").p).toMatchObject({ value: 0.75, style: "ring" });
		else expect(peer.node("spinner", "spinner").p.style).toBe("starburst");
		expect(peer.node("row", "stop").p).toMatchObject({ title: "Cancel  esc", actions: { click: "interrupt" } });
	});
it("keeps the active working row ordered and drops Stop for non-cancellable compaction", async () => {
	const { frame } = session();
	const slot = frame.shell.dock.slot("status");
	slot.set(() => WorkingRow({ spec: { label: "Diagnosing", startedAt: 0, interruptKey: "escape" }, now: () => 10 }));
	await using peer = await nativeShell(frame.shell);
	const working = () => peer.surface().dock.find(n => n.p.role === "omp.working")!;
	expect(peer.children(working()).map(n => n.id.split("/").at(-1))).toEqual([
		"spinner",
		"elapsed",
		"sep",
		"label",
		"fill",
		"stop",
	]);
	slot.set(() =>
		WorkingRow({
			spec: { label: "Compacting context…", startedAt: 0, variant: { kind: "compaction" } },
			now: () => 10,
		}),
	);
	expect(peer.node("progress", "progress").p.value).toBeUndefined();
	const row = frame.shell.surface.dock().find(node => node.key() === undefined && node.props().role === "omp.working");
	expect(
		row
			?.children()
			.find(node => node.kind === "progress")
			?.props(),
	).toMatchObject({ value: null });
	expect(peer.children(working()).some(n => n.p.role === "omp.working.stop")).toBe(false);
});
it("routes ancestor and main clicks while keeping the current worker above the draft", async () => {
	const { frame } = session();
	const focused: string[] = [];
	frame.composer.addActionHandler(act => {
		if (!act.startsWith("focus:")) return false;
		focused.push(act.slice(6));
		return true;
	});
	await using peer = await nativeShell(frame.shell);
	frame.composer.setState({ viewing: ["AckAudit", "Scout"] });
	const header = peer.node("row", "focus");
	const root = peer.children(peer.get(header.parent!));
	expect(root.findIndex(n => n.id === header.id)).toBeLessThan(root.findIndex(n => n.p.role === "omp.composer.line"));
	expect(peer.node("text", "agent").p.text).toBe("Scout");
	const crumb = peer.children(header).find(n => n.p.role === "omp.composer.crumb")!;
	expect(crumb.p).toMatchObject({ text: "AckAudit", actions: { click: "focus:AckAudit" } });
	peer.send({ ev: "action", sf: peer.sf, id: crumb.id, act: "focus:AckAudit" });
	peer.click("row", "exit");
	expect(focused).toEqual(["AckAudit", "Main"]);
	frame.composer.setState({});
	expect(peer.children(peer.get(header.parent!)).some(n => n.p.role === "omp.composer.focus")).toBe(false);
});
it("keeps a deferred shell run at the transcript tail when flushed, outside the dock", async () => {
	const { frame } = session();
	const { shell } = frame;
	const line = (text: string) => () => jsx("text", { text });
	shell.transcript.append(line("answer"));
	const run = mountNode(line("$ git worktree list"), "pending shell");
	frame.pendingShellRuns.push(run);
	await using peer = await nativeShell(shell);
	const visible = () => {
		const { main, dock } = peer.surface();
		function contents(n: NativeNode): string[] {
			return [String(n.p.text ?? ""), ...peer.children(n).flatMap(contents)].filter(Boolean);
		}
		expect(dock.flatMap(contents)).not.toContain("$ git worktree list");
		return main.flatMap(contents);
	};
	expect(visible()).toEqual(["answer", "$ git worktree list"]);
	frame.pendingShellRuns.clear();
	shell.transcript.append(line("$ git worktree list"));
	expect(visible()).toEqual(["answer", "$ git worktree list"]);
});
it("routes microphone clicks away from focus and refuses stale sends until transcription ends", async () => {
	const { frame, actions } = session();
	const editor = frame.composer;
	const submitted: string[] = [];
	editor.onSubmit = text => {
		submitted.push(text);
	};
	editor.setText("existing draft");
	const toggles: string[] = [];
	frame.dictation.set("idle");
	actions["dictation.toggle"].mockImplementation(() => {
		const state = frame.dictation()!;
		toggles.push(state);
		frame.dictation.set(state === "starting" ? "idle" : state === "idle" ? "starting" : "transcribing");
	});
	await using peer = await nativeShell(frame.shell, { features: ["aside", "settle", "send"] });
	const other = new Composer();
	other.addActionHandler(() => {
		throw new Error("microphone reached keyboard focus");
	});
	frame.shell.dock.slot("widgetsBelow").set(() => other.node);
	frame.shell.focus(other.field);
	expect(frame.shell.focused()).toBe(other.field);
	const mic = peer.node("row", "dictation").id;
	const send = peer.node("kbd", "send").id;
	const input = peer.node("editor").id;
	const toggle = () => peer.send({ ev: "action", sf: peer.sf, id: mic, act: "dictation.toggle" });
	const blocked = () => {
		peer.send({ ev: "action", sf: peer.sf, id: send, act: "submit" });
		peer.send({ ev: "send", sf: peer.sf, id: input, text: "must not replace draft" });
		sendKey(editor.node, editor.field, key("\r"));
		expect(submitted).toEqual([]);
		expect(editor.text()).toBe("existing draft");
		expect(peer.get(input).p.sendable).toBe(false);
	};
	toggle();
	expect(frame.dictation()).toBe("starting");
	expect(peer.get(input).p.sendable).toBe(true);
	toggle();
	expect(toggles).toEqual(["idle", "starting"]);
	toggle();
	frame.dictation.set("recording");
	blocked();
	toggle();
	expect(frame.dictation()).toBe("transcribing");
	toggle();
	expect(toggles).toEqual(["idle", "starting", "idle", "recording"]);
	blocked();
	editor.setText("existing draft dictated words submit");
	frame.dictation.set("idle");
	expect(submitted).toEqual([]);
	expect(peer.get(input).p.sendable).toBe(true);
	peer.click("kbd", "send");
	expect(submitted).toEqual(["existing draft dictated words submit"]);
	expect(editor.text()).toBe("");
});
it("shows cached effort without live actions and removes the chip for a non-thinking model", async () => {
	const { frame, view, facts, compact } = session();
	compact.set(true);
	frame.setStatusLine(view, null);
	await using peer = await nativeShell(frame.shell, {
		kinds: ["col", "row", "icon", "editor", "kbd", "meter", "effort", "text"],
	});
	expect(peer.node("effort", "effort").p).toMatchObject({ role: "omp.composer.model.effort", level: "high" });
	expect(peer.node("row", "model").p.actions).toBeUndefined();
	compact.set(false);
	expect(peer.node("effort", "glyph").p.level).toBe("high");
	facts.set({ ...facts(), model: { ...facts().model!, thinking: false } });
	expect(peer.children(peer.node("row", "bar")).some(n => n.p.role === "omp.composer.effort")).toBe(false);
});
it("uses the composer for model, context and cost instead of a second status strip", async () => {
	const { frame, actions } = session();
	await using peer = await nativeShell(frame.shell);
	expect(peer.surface().dock.some(n => n.p.role === "omp.status")).toBe(false);
	const root = peer.get(peer.node("row", "bar").parent!);
	expect(peer.children(root)[0]?.p).toMatchObject({
		role: "omp.composer.context",
		style: "bar",
		actions: { click: "status.context" },
	});
	expect(peer.node("text", "usage").p.actions).toEqual({ click: "status.cost" });
	peer.click("meter", "context");
	peer.click("text", "usage");
	expect(actions["status.context"]).toHaveBeenCalledTimes(1);
	expect(actions["status.cost"]).toHaveBeenCalledTimes(1);
});
