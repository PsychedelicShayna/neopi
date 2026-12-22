import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { afterEach, beforeAll, expect, spyOn, test, vi, beforeEach } from "bun:test";
import * as fs from "node:fs";
import type { TspKind, TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext, NativeChild, NativeNode } from "../src/native/node";
import { AgentHubOverlayComponent, type AgentHubDeps } from "../src/overlays/agent-hub";
import type { AgentRecordLike } from "../src/overlays/agent-hub-types";
import {
	type EventBusLike,
	SessionObserverRegistry,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../src/overlays/session-observer-registry";
import { setModelIdPrefixSource, setShortModelSlugsEnabled } from "../src/render/model-slug";
import { initTheme } from "../src/theme";

const pickerCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};
/** A terminal without the data-first kinds keeps the generic overlay composition. */
const genericCx: DescribeContext = {
	...pickerCx,
	supports: (kind: TspKind) => kind !== "picker" && kind !== "meter",
};

beforeAll(async () => {
	await initTheme(false);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function agent(id: string, lastActivity: number, extra?: Partial<AgentRecordLike>): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity,
		...extra,
	};
}

function createHub(
	agents: AgentRecordLike[],
	focused: string[] = [],
	observers = new SessionObserverRegistry(),
	options: Pick<Partial<AgentHubDeps>, "ui" | "onDone" | "inSession" | "advisorRestart" | "remote"> = {},
): AgentHubOverlayComponent {
	return new AgentHubOverlayComponent({
		observers,
		transcript: { fs, parseEntries: () => [] },
		loadPersisted: async () => {},
		hubKeys: [],
		onDone: () => {},
		requestRender: () => {},
		registry: {
			list: () => agents,
			get: id => agents.find(ref => ref.id === id),
			onChange: () => () => {},
		},
		lifecycle: () => {
			throw new Error("lifecycle is not used by selection");
		},
		irc: { unreadCount: () => 0 },
		activity: { setLive() {}, sync: async () => {}, query: () => [], recent: () => [] },
		focusAgent: async id => {
			focused.push(id);
		},
		...options,
	});
}

function selectedRosterId(hub: AgentHubOverlayComponent): string | null | undefined {
	const pending: NativeChild[] = [hub.describe(genericCx)];
	for (let child = pending.pop(); child; child = pending.pop()) {
		if (!("k" in child)) continue;
		const described: NativeNode = child;
		if (described.k === "list" && described.key === "agents") return described.p?.selected;
		pending.push(...(described.c ?? []));
	}
	return undefined;
}

function pickerProps(hub: AgentHubOverlayComponent): TspPickerProps {
	const root = hub.describe(pickerCx);
	if (root.k !== "picker" || !root.p) throw new Error(`expected a picker root, got ${root.k}`);
	return root.p;
}

test("without the picker kind, a native select on the roster moves the selection Enter opens", () => {
	const focused: string[] = [];
	const hub = createHub([agent("alpha", 3_000), agent("beta", 2_000), agent("gamma", 1_000)], focused);
	try {
		expect(hub.nativeSheet(genericCx)).toBe(false);
		expect(selectedRosterId(hub)).toBe("alpha");

		hub.handleNativeEvent({ type: "select", key: "body/agents", item: "gamma" });
		expect(selectedRosterId(hub)).toBe("gamma");

		hub.handleInput("\r");
		expect(focused).toEqual(["gamma"]);
	} finally {
		hub.dispose();
	}
});

test("picker select and the Open transcript action take Enter's path on the chosen agent", () => {
	const focused: string[] = [];
	const hub = createHub([agent("alpha", 3_000), agent("beta", 2_000), agent("gamma", 1_000)], focused);
	try {
		expect(hub.nativeSheet(pickerCx)).toBe(true);
		expect(pickerProps(hub).selected).toBe("alpha");

		hub.handleNativeEvent({ type: "select", key: "", item: "beta" });
		expect(pickerProps(hub).selected).toBe("beta");

		hub.handleNativeEvent({ type: "action", key: "", act: "open", mods: [] });
		expect(focused).toEqual(["beta"]);
		hub.handleNativeEvent({ type: "activate", key: "", item: "gamma" });
		expect(focused).toEqual(["beta", "gamma"]);
	} finally {
		hub.dispose();
	}
});

test("the roster restarts only the selected live advisor and keeps its transcript read-only", () => {
	const primary = agent("Main/advisor", 3_000, { kind: "advisor" });
	const nested = agent("worker/advisor:critic", 2_000, { kind: "advisor", parentId: "worker" });
	const parked = agent("worker/advisor:old", 1_000, { kind: "advisor", status: "parked" });
	const restarted: string[] = [];
	let restartSucceeds = true;
	const hub = createHub([primary, nested, parked], [], undefined, {
		advisorRestart: ref => () => {
			restarted.push(ref.id);
			return restartSucceeds;
		},
	});
	const restartAction = () => pickerProps(hub).actions?.find(action => action.id === "restart-advisor");
	try {
		expect(hub.nativeSheet(pickerCx)).toBe(true);
		hub.handleNativeEvent({ type: "select", key: "", item: nested.id });
		expect(restartAction()).toMatchObject({ label: "Restart advisor", keys: ["shift+r"] });
		expect(restartAction()?.disabled).toBeUndefined();
		for (const id of ["revive", "kill"]) {
			expect(pickerProps(hub).actions?.find(action => action.id === id)?.disabled).toBe("Read-only transcript");
		}
		hub.handleInput("?");
		expect(hub.render(120).join("\n")).toContain("Shift+R: restart the selected live local advisor");
		hub.handleInput("\x1b");
		expect(hub.render(120).join("\n")).toContain("restart advisor");

		hub.handleInput("r");
		hub.handleInput("x");
		expect(restarted).toEqual([]);
		hub.handleInput("R");
		expect(restarted).toEqual([nested.id]);
		expect(hub.render(120).join("\n")).toContain(`Restarted ${nested.id}.`);
		expect(pickerProps(hub).selected).toBe(nested.id);

		restartSucceeds = false;
		hub.handleNativeEvent({ type: "action", key: "", act: "restart-advisor", mods: [] });
		expect(restarted).toEqual([nested.id, nested.id]);
		expect(hub.render(120).join("\n")).toContain(`Could not restart ${nested.id} right now.`);

		hub.handleNativeEvent({ type: "select", key: "", item: parked.id });
		expect(restartAction()?.disabled).toBeTruthy();
		hub.handleInput("R");
		hub.handleNativeEvent({ type: "action", key: "", act: "restart-advisor", mods: [] });
		expect(restarted).toEqual([nested.id, nested.id]);
		expect(hub.render(120).join("\n")).toContain("Select a live local advisor to restart.");
	} finally {
		hub.dispose();
	}
});

test("a collab guest cannot restart a mirrored advisor even with an injected action and a local match", () => {
	const advisor = agent("Main/advisor", 1_000, { kind: "advisor" });
	const restart = vi.fn(() => true);
	const hub = createHub([advisor], [], undefined, {
		advisorRestart: () => restart,
		remote: { chat: () => {}, kill: () => {}, revive: () => {}, readTranscript: async () => null },
	});
	try {
		expect(hub.nativeSheet(pickerCx)).toBe(true);
		expect(pickerProps(hub).actions?.some(action => action.id === "restart-advisor")).toBe(false);
		hub.handleInput("R");
		hub.handleNativeEvent({ type: "action", key: "", act: "restart-advisor", mods: [] });
		expect(restart).not.toHaveBeenCalled();
	} finally {
		hub.dispose();
	}
});

test("the By parent action and the t key both switch the picker to the parent tree", () => {
	const hub = createHub([agent("Lead", 3_000), agent("Worker", 2_000, { parentId: "Lead" }), agent("Solo", 1_000)]);
	try {
		expect(pickerProps(hub).layout).toBe("rows");

		hub.handleNativeEvent({ type: "action", key: "", act: "view", mods: [] });
		const tree = pickerProps(hub);
		expect(tree.layout).toBe("tree");
		expect(tree.actions?.find(action => action.id === "view")?.on).toBe(true);
		expect(tree.items?.map(item => [item.id, item.depth])).toEqual([
			["Lead", 0],
			["Worker", 1],
			["Solo", 0],
		]);

		hub.handleInput("t");
		expect(pickerProps(hub).layout).toBe("rows");
	} finally {
		hub.dispose();
	}
});

/** An observer registry fed by a fake bus, with one running `Worker` progress frame of `durationMs` at t=1_000_000. */
function observedWorker(durationMs: number) {
	const listeners = new Map<string, (data: unknown) => void>();
	const bus: EventBusLike = {
		on(channel, listener) {
			listeners.set(channel, listener);
			return () => listeners.delete(channel);
		},
	};
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(bus, bus);
	const now = spyOn(Date, "now").mockReturnValue(1_000_000);
	listeners.get(TASK_SUBAGENT_PROGRESS_CHANNEL)?.({
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task: "work",
		progress: {
			id: "Worker",
			index: 0,
			status: "running",
			tokens: 10,
			requests: 1,
			toolCount: 1,
			cost: 0,
			durationMs,
		},
	});
	const hub = createHub([agent("Worker", 1_000_000, { status: "running" }), agent("Idle", 900_000)], [], observers);
	return { hub, now, emit: (channel: string, data: unknown) => listeners.get(channel)?.(data) };
}

// 0 ms is a first frame emitted in the spawn's start millisecond; it must still clock rather than freeze as text.
test.each([60_000, 0])(
	"a running row's Time (last frame %p ms) is the age at send, not re-based to the frame",
	durationMs => {
		const { hub, now } = observedWorker(durationMs);
		try {
			expect(pickerProps(hub).items?.find(item => item.id === "Worker")?.facts?.time).toBe(durationMs);
			// A long tool call emits no progress; an unrelated repaint (here a selection change) re-sends
			// the row and must keep the terminal clock moving forward instead of rewinding it.
			now.mockReturnValue(1_045_000);
			hub.handleNativeEvent({ type: "select", key: "", item: "Idle" });
			expect(pickerProps(hub).items?.find(item => item.id === "Worker")?.facts?.time).toBe(durationMs + 45_000);
		} finally {
			hub.dispose();
		}
	},
);

test("a selection change re-sends no roster rows, so large hubs stay responsive in Tern", () => {
	const { hub, now } = observedWorker(60_000);
	try {
		const before = pickerProps(hub).items;
		now.mockReturnValue(1_000_200);
		hub.handleNativeEvent({ type: "select", key: "", item: "Idle" });
		const after = pickerProps(hub);
		expect(after.selected).toBe("Idle");
		// The reconciler sends `items` whenever it differs; the running clock keeps ticking terminal-side.
		expect(after.items).toEqual(before);
	} finally {
		hub.dispose();
	}
});

test("a follow-up turn does not age the previous turn's snapshot across the idle gap", () => {
	const { hub, now, emit } = observedWorker(60_000);
	const lifecycle = { id: "Worker", agent: "task", agentSource: "bundled", index: 0 };
	try {
		emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, status: "completed" });
		// Parked for an hour, then revived for another turn before its first progress frame.
		now.mockReturnValue(4_600_000);
		emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, status: "started" });
		hub.handleNativeEvent({ type: "select", key: "", item: "Idle" });
		expect(pickerProps(hub).items?.find(item => item.id === "Worker")?.facts?.time).toBe(60_000);
	} finally {
		hub.dispose();
	}
});

test("hub uses visual-line viewport scrolling without moving its selected agent", () => {
	const agents = Array.from({ length: 40 }, (_, index) =>
		agent(`agent-${index}`, 40 - index, { activity: `Task ${index}` }),
	);
	const hub = createHub(agents);
	try {
		hub.render(120);
		const first = hub.navigationSnapshot();
		hub.handleInput("\x05");
		hub.render(120);
		expect(hub.navigationSnapshot()).toMatchObject({
			selectedAgentId: first.selectedAgentId,
			rosterViewport: { item: 0, lineOffset: 1 },
		});
		hub.handleInput("\x19");
		hub.render(120);
		expect(hub.navigationSnapshot().rosterViewport).toEqual(first.rosterViewport);
		hub.handleInput("G");
		hub.render(120);
		expect(hub.navigationSnapshot().selectedAgentId).toBe("agent-39");
		hub.handleInput("g");
		hub.handleInput("g");
		hub.render(120);
		expect(hub.navigationSnapshot()).toMatchObject({
			selectedAgentId: "agent-0",
			rosterViewport: { item: 0, lineOffset: 0 },
		});
		hub.handleInput("\x04");
		expect(hub.navigationSnapshot().selectedAgentId).not.toBe("agent-0");
	} finally {
		hub.dispose();
	}
});

test("hub search is literal and leaves Vim Insert before discarding the query", () => {
	const onDone = vi.fn();
	const hub = createHub([agent("alpha", 1)], [], undefined, { onDone });
	try {
		hub.handleInput("i");
		expect(hub.navigationSnapshot().agentFilter.focused).toBe(false);
		hub.handleInput("/");
		for (const key of "hjkl/ g") hub.handleInput(key);
		expect(hub.navigationSnapshot().agentFilter).toMatchObject({ value: "hjkl/ g", focused: true });
		hub.handleInput("\x1b");
		expect(hub.navigationSnapshot().agentFilter).toMatchObject({ value: "hjkl/ g", focused: true });
		expect(onDone).not.toHaveBeenCalled();
		hub.handleInput("\x1b");
		expect(hub.navigationSnapshot().agentFilter).toMatchObject({ value: "", query: "", focused: false });
		expect(onDone).not.toHaveBeenCalled();
		hub.handleInput("\x1b");
		expect(onDone).toHaveBeenCalledTimes(1);
	} finally {
		hub.dispose();
	}
});

test("hub pane motion wins over an armed close and unrelated input disarms it", () => {
	const onDone = vi.fn();
	const hub = createHub([agent("alpha", 1)], [], undefined, { onDone });
	try {
		hub.render(120);
		hub.handleInput("l");
		hub.armCloseTap();
		hub.handleInput("h");
		expect(hub.navigationSnapshot().narrowDetailsOpen).toBe(false);
		expect(onDone).not.toHaveBeenCalled();
		hub.armCloseTap();
		hub.handleInput("i");
		hub.handleInput("h");
		expect(onDone).not.toHaveBeenCalled();
		hub.handleInput("h");
		expect(onDone).toHaveBeenCalledTimes(1);
	} finally {
		hub.dispose();
	}
});

test("deep links open in-scope transcripts and Activity returns to the hub", () => {
	const hub = createHub([agent("alpha", 2), agent("elsewhere", 1)], [], undefined, {
		inSession: ref => ref.id === "alpha",
	});
	try {
		hub.showSection("activity");
		expect(hub.openChat("missing")).toBe(false);
		expect(hub.openChat("elsewhere")).toBe(false);
		expect(hub.openChat("alpha")).toBe(true);
		expect(hub.navigationSnapshot().transcript?.agentId).toBe("alpha");
		hub.showSection("activity");
		expect(hub.navigationSnapshot().transcript).toBeUndefined();
		expect(hub.navigationSnapshot().section).toBe("activity");
	} finally {
		hub.dispose();
	}
});

test("hub transcript stays in the same overlay and restores its unsent editor draft silently", () => {
	const agents = [agent("alpha", 2), agent("beta", 1)];
	const showOverlay = vi.fn();
	const setFocus = vi.fn();
	const options = {
		ui: { terminal: { rows: 24 }, showOverlay, setFocus } as unknown as NonNullable<AgentHubDeps["ui"]>,
	};
	const hub = createHub(agents, [], undefined, options);
	const restored = createHub(agents, [], undefined, options);
	const visits: Array<[string, unknown]> = [];
	hub.onNavigationVisit = (page, previous) => visits.push([page, previous]);
	const restoredVisit = vi.fn();
	restored.onNavigationVisit = restoredVisit;
	try {
		hub.handleInput("j");
		const root = hub.navigationSnapshot();
		hub.openChat("beta");
		expect(showOverlay).not.toHaveBeenCalled();
		expect(setFocus).not.toHaveBeenCalled();
		expect(visits).toEqual([["transcript:beta", root]]);
		expect(hub.nativeSheet(pickerCx)).toBe(false);
		hub.handleInput("\t");
		for (const key of "hjkl / draft") hub.handleInput(key);
		const nested = hub.navigationSnapshot();
		expect(nested.transcript?.state).toMatchObject({ focus: "editor", editor: { text: "hjkl / draft" } });
		hub.handleInput("\x1b");
		expect(visits).toHaveLength(1);
		hub.handleInput("h");
		expect(visits.map(([page]) => page)).toEqual(["transcript:beta", ""]);
		expect(hub.navigationSnapshot().selectedAgentId).toBe("beta");
		expect(hub.nativeSheet(pickerCx)).toBe(true);
		restored.restoreNavigation(nested);
		expect(restored.navigationSnapshot().transcript).toEqual(nested.transcript);
		expect(restoredVisit).not.toHaveBeenCalled();
		expect(showOverlay).not.toHaveBeenCalled();
		expect(setFocus).not.toHaveBeenCalled();
	} finally {
		hub.dispose();
		restored.dispose();
	}
});

test("hub history keeps frozen ranks but ranks replacement generations and new agents above them", () => {
	const alpha = agent("alpha", 3);
	const beta = agent("beta", 2, { status: "parked" });
	const agents = [alpha, beta, agent("gamma", 1)];
	const hub = createHub(agents);
	let restored: AgentHubOverlayComponent | undefined;
	try {
		hub.handleInput("j");
		expect(pickerProps(hub).items?.map(item => item.id)).toEqual(["alpha", "gamma", "beta"]);
		const saved = hub.navigationSnapshot();
		alpha.status = "parked";
		alpha.lastActivity = 0;
		beta.status = "running";
		beta.lastActivity = 100;
		agents[2] = agent("gamma", -10);
		agents.push(agent("delta", -20, { status: "parked" }));
		restored = createHub(agents);
		restored.restoreNavigation(saved);
		expect(pickerProps(restored).items?.map(item => item.id)).toEqual(["gamma", "delta", "alpha", "beta"]);
		expect(pickerProps(restored).selected).toBe("gamma");
	} finally {
		hub.dispose();
		restored?.dispose();
	}
});

test("hub scope counts exclude roots and other sessions, and history retains the status filter", () => {
	const hub = createHub(
		[
			agent("A/root", 7, { kind: "main", status: "running" }),
			agent("A/operator", 6, { kind: "operator", status: "running" }),
			agent("A/running", 5, { status: "running" }),
			agent("A/done", 4),
			agent("A/parked", 3, { status: "parked" }),
			agent("B/running", 2, { status: "running" }),
		],
		[],
		undefined,
		{ inSession: ref => ref.id.startsWith("A/") },
	);
	try {
		const all = pickerProps(hub);
		expect(all.items?.map(item => item.id).sort()).toEqual(["A/done", "A/parked", "A/running"]);
		expect(all.total).toBe(3);
		expect(all.scopes?.map(scope => ({ id: scope.id, count: scope.count }))).toEqual([
			{ id: "all", count: 3 },
			{ id: "running", count: 1 },
			{ id: "done", count: 1 },
			{ id: "parked", count: 1 },
		]);
		hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "running", mods: [] });
		const running = hub.navigationSnapshot();
		expect(pickerProps(hub).items?.map(item => item.id)).toEqual(["A/running"]);
		hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "parked", mods: [] });
		expect(pickerProps(hub).items?.map(item => item.id)).toEqual(["A/parked"]);
		hub.restoreNavigation(running);
		expect(pickerProps(hub).scope).toBe("running");
		expect(pickerProps(hub).items?.map(item => item.id)).toEqual(["A/running"]);
		expect(pickerProps(hub).total).toBe(3);
	} finally {
		hub.dispose();
	}
});

test("hub native close respects focused search before closing its root", () => {
	const onDone = vi.fn();
	const hub = createHub([agent("alpha", 1)], [], undefined, { onDone });
	try {
		hub.handleInput("/");
		hub.handleInput("alpha");
		hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(onDone).not.toHaveBeenCalled();
		expect(hub.navigationSnapshot().agentFilter).toMatchObject({ value: "", query: "", focused: false });
		hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(onDone).toHaveBeenCalledTimes(1);
	} finally {
		hub.dispose();
	}
});

test("an open hub follows display.shortModelSlugs and a later change of a provider's shared prefix", () => {
	const prefixes: Record<string, string> = { anthropic: "claude-", "openai-codex": "gpt-" };
	setModelIdPrefixSource(provider => prefixes[provider] ?? "");
	const hub = createHub([
		agent("Fable", 2_000, { history: { resolvedModel: "anthropic/claude-fable-5-2:high" } }),
		agent("Astra", 1_000, { history: { resolvedModel: "openai-codex/gpt-6.2-astra" } }),
	]);
	const chips = () =>
		Object.fromEntries((pickerProps(hub).items ?? []).map(item => [item.id, item.chips?.map(chip => chip.text)]));
	try {
		expect(chips()).toEqual({ Fable: ["claude-fable-5-2"], Astra: ["gpt-6.2-astra"] });
		setShortModelSlugsEnabled(true);
		expect(chips()).toEqual({ Fable: ["fable-5-2"], Astra: ["6.2-astra"] });
		// The provider gained a chat model outside the shared prefix; no agent or observer event fires.
		prefixes.anthropic = "";
		expect(chips()).toEqual({ Fable: ["claude-fable-5-2"], Astra: ["6.2-astra"] });
	} finally {
		hub.dispose();
		setShortModelSlugsEnabled(false);
		setModelIdPrefixSource(undefined);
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
