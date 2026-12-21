import { afterEach, beforeEach, beforeAll, expect, test, spyOn, vi } from "bun:test";
import { TSP_KINDS, type TspPickerProps } from "@oh-my-pi/pi-wire";
import { nativeShell } from "../../../helpers/native-shell";
import { mountAgentHub } from "../../../helpers/agent-hub";
import { type AgentRecordLike } from "../../../../src/registry/agent-hub-types";
import {
	SessionObserverRegistry,
	type EventBusLike,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "../../../../src/task/session-observer-registry";
import { AgentHub, type AgentHubProps, type AgentHubHandle } from "../../../../src/ui/overlays/pickers/agent-hub";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { setModelIdPrefixSource, setShortModelSlugsEnabled } from "../../../../src/utils/model-slug";
import { initTheme } from "../../../../src/ui/theme/service";
let vim: boolean;
beforeAll(() => initTheme());
beforeEach(() => {
	vim = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(vim);
	vi.restoreAllMocks();
});
function agent(id: string, lastActivity: number, extra: Partial<AgentRecordLike> = {}): AgentRecordLike {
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
type Props = AgentHubProps<AgentRecordLike>;
function props(agents: AgentRecordLike[], extra: Partial<Props> = {}): Props {
	return {
		registry: { list: () => agents, get: id => agents.find(a => a.id === id), onChange: () => () => {} },
		observers: new SessionObserverRegistry(),
		hubKeys: [],
		rows: () => 24,
		onDone() {},
		loadPersisted: async () => {},
		activity: { setLive() {}, sync: async () => {}, query: () => [], recent: () => [] },
		irc: { unreadCount: () => 0 },
		lifecycle: () => {
			throw Error("unexpected lifecycle");
		},
		...extra,
	};
}
async function open(agents: AgentRecordLike[], extra: Partial<Props> = {}, picker = true) {
	const ui = await nativeShell(undefined, {
		kinds: TSP_KINDS.filter(k => picker || (k !== "picker" && k !== "meter")),
	});
	let handle!: AgentHubHandle;
	const focused: string[] = [];
	ui.shell.overlays.show(() =>
		AgentHub({
			...props(agents, {
				focusAgent: async id => {
					focused.push(id);
				},
				...extra,
			}),
			ref: h => {
				handle = h;
			},
		}),
	);
	await handle.persistedReady;
	const root = () => ui.node(picker ? "picker" : "list");
	const shown = () => root().p as unknown as TspPickerProps;
	const action = (act: string, value?: string) => ui.send({ ev: "action", sf: ui.sf, id: root().id, act, value });
	const select = (item: string, activate = false) =>
		ui.send({ ev: activate ? "activate" : "select", sf: ui.sf, id: root().id, item });
	return { ...ui, focused, handle, shown, action, select };
}
const roster = () => [agent("alpha", 3000), agent("beta", 2000), agent("gamma", 1000)];
test("without the picker kind, a native select on the roster moves the selection Enter opens", async () => {
	await using h = await open(roster(), {}, false);
	expect(h.shown().selected).toBe(h.node("item", "alpha").id);
	h.select(h.node("item", "gamma").id);
	expect(h.shown().selected).toBe(h.node("item", "gamma").id);
	h.type("\r");
	expect(h.focused).toEqual(["gamma"]);
});
test("picker select and the Open transcript action take Enter's path on the chosen agent", async () => {
	await using h = await open(roster());
	expect(h.shown().selected).toBe("alpha");
	h.select("beta");
	expect(h.shown().selected).toBe("beta");
	h.action("open");
	expect(h.focused).toEqual(["beta"]);
	h.select("gamma", true);
	expect(h.focused).toEqual(["beta", "gamma"]);
});
test("the roster restarts only the selected live advisor and keeps its transcript read-only", async () => {
	const nested = agent("worker/advisor:critic", 2000, { kind: "advisor", parentId: "worker" }),
		parked = agent("worker/advisor:old", 1000, { kind: "advisor", status: "parked" });
	const agents = [agent("Main/advisor", 3000, { kind: "advisor" }), nested, parked];
	const restarted: string[] = [];
	let ok = true;
	const options: Partial<Props> = {
		advisorRestart: ref => () => {
			restarted.push(ref.id);
			return ok;
		},
	};
	const classic = mountAgentHub(props(agents, options));
	using _classic = { [Symbol.dispose]: classic.dispose };
	classic.handleInput("j");
	classic.handleInput("?");
	expect(classic.text(140)).toContain("Shift+R: restart the selected live local advisor");
	classic.handleInput("\x1b");
	expect(classic.text()).toContain("restart advisor");
	classic.handleInput("r");
	classic.handleInput("x");
	expect(restarted).toEqual([]);
	classic.handleInput("R");
	expect(restarted).toEqual([nested.id]);
	expect(classic.text()).toContain(`Restarted ${nested.id}.`);
	ok = false;
	classic.handleInput("R");
	expect(classic.text()).toContain(`Could not restart ${nested.id} right now.`);
	classic.handleInput("j");
	classic.handleInput("R");
	expect(classic.text()).toContain("Select a live local advisor to restart.");
	expect(restarted).toEqual([nested.id, nested.id]);
	await using h = await open(agents, options);
	h.select(nested.id);
	const action = (id: string) => h.shown().actions!.find(a => a.id === id);
	expect(action("restart-advisor")).toMatchObject({ label: "Restart advisor", keys: ["shift+r"] });
	expect(action("restart-advisor")?.disabled).toBeUndefined();
	for (const id of ["revive", "kill"]) expect(action(id)?.disabled).toBe("Read-only transcript");
	h.action("restart-advisor");
	expect(h.shown().selected).toBe(nested.id);
	h.select(parked.id);
	expect(action("restart-advisor")?.disabled).toBeTruthy();
	h.type("R");
	h.action("restart-advisor");
	expect(restarted).toEqual([nested.id, nested.id, nested.id]);
});
test("a collab guest cannot restart a mirrored advisor even with an injected action and a local match", async () => {
	const restart = vi.fn(() => true);
	const agents = [agent("Main/advisor", 1000, { kind: "advisor" })];
	const options = { advisorRestart: () => restart, remote: { kill() {}, revive() {} } };
	const classic = mountAgentHub(props(agents, options));
	using _classic = { [Symbol.dispose]: classic.dispose };
	classic.handleInput("R");
	await using h = await open(agents, options);
	expect(h.shown().actions?.some(a => a.id === "restart-advisor")).toBe(false);
	h.type("R");
	h.action("restart-advisor");
	expect(restart).not.toHaveBeenCalled();
});
test("the By parent action and the t key both switch the picker to the parent tree", async () => {
	await using h = await open([agent("Lead", 3000), agent("Worker", 2000, { parentId: "Lead" }), agent("Solo", 1000)]);
	expect(h.shown().layout).toBe("rows");
	h.action("view");
	expect(h.shown().layout).toBe("tree");
	expect(h.shown().actions?.find(a => a.id === "view")?.on).toBe(true);
	expect(h.shown().items?.map(a => [a.id, a.depth])).toEqual([
		["Lead", 0],
		["Worker", 1],
		["Solo", 0],
	]);
	h.type("t");
	expect(h.shown().layout).toBe("rows");
});
async function observedWorker(durationMs: number) {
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
	const h = await open([agent("Worker", 1_000_000, { status: "running" }), agent("Idle", 900_000)], { observers });
	return {
		...h,
		now,
		time: () => h.shown().items?.find(a => a.id === "Worker")?.facts?.time,
		emit: (status: string) =>
			listeners.get(TASK_SUBAGENT_LIFECYCLE_CHANNEL)?.({
				id: "Worker",
				agent: "task",
				agentSource: "bundled",
				index: 0,
				status,
			}),
	};
}
test.each([60_000, 0])(
	"a running row's Time (last frame %p ms) is the age at send, not re-based to the frame",
	async duration => {
		await using h = await observedWorker(duration);
		expect(h.time()).toBe(duration);
		h.now.mockReturnValue(1_045_000);
		h.select("Idle");
		expect(h.time()).toBe(duration + 45_000);
	},
);
test("a selection change re-sends no roster rows, so large hubs stay responsive in Tern", async () => {
	await using h = await observedWorker(60000);
	const before = h.shown().items;
	h.now.mockReturnValue(1_000_200);
	h.select("Idle");
	expect(h.shown().selected).toBe("Idle");
	expect(h.shown().items).toEqual(before);
});
test("a follow-up turn does not age the previous turn's snapshot across the idle gap", async () => {
	await using h = await observedWorker(60000);
	h.emit("completed");
	h.now.mockReturnValue(4_600_000);
	h.emit("started");
	h.select("Idle");
	expect(h.time()).toBe(60000);
});
test("hub uses visual-line viewport scrolling without moving its selected agent", () => {
	const h = mountAgentHub(
		props(Array.from({ length: 40 }, (_, i) => agent(`agent-${i}`, 40 - i, { activity: `Task ${i}` }))),
		{ rows: 24 },
	);
	using _h = { [Symbol.dispose]: h.dispose };
	const first = h.lines();
	const row = first.findIndex(l => l.slice(0, 60).includes("agent-0"));
	expect(row).toBeGreaterThan(0);
	h.handleInput("\x05");
	expect(h.handle.navigationSnapshot()).toMatchObject({ selectedAgentId: "agent-0", viewport: 1 });
	expect(h.lines()[row]?.slice(0, 60)).toBe(first[row + 1]?.slice(0, 60));
	h.handleInput("\x19");
	expect(h.lines()).toEqual(first);
	h.handleInput("G");
	expect(h.handle.navigationSnapshot().selectedAgentId).toBe("agent-39");
	h.handleInput("gg");
	expect(h.handle.navigationSnapshot().selectedAgentId).toBe("agent-0");
	expect(h.lines()).toEqual(first);
	h.handleInput("\x04");
	expect(h.handle.navigationSnapshot().selectedAgentId).not.toBe("agent-0");
});
test("hub search is literal and leaves Vim Insert before discarding the query", () => {
	const onDone = vi.fn();
	const h = mountAgentHub(props(roster(), { onDone }));
	using _h = { [Symbol.dispose]: h.dispose };
	h.handleInput("i");
	expect(h.handle.navigationSnapshot().agentFilter.focused).toBe(false);
	h.handleInput("/hjkl/ g");
	h.handleInput("\x1b");
	expect(h.handle.navigationSnapshot().agentFilter).toMatchObject({ value: "hjkl/ g", focused: true });
	h.handleInput("\x1b");
	expect(h.handle.navigationSnapshot().agentFilter).toMatchObject({ value: "", query: "", focused: false });
	expect(onDone).not.toHaveBeenCalled();
	h.handleInput("\x1b");
	expect(onDone).toHaveBeenCalledTimes(1);
});
test("hub pane motion wins over an armed close and unrelated input disarms it", () => {
	const onDone = vi.fn();
	const h = mountAgentHub(props(roster(), { onDone }), { columns: 70 });
	using _h = { [Symbol.dispose]: h.dispose };
	h.render();
	h.handleInput("l");
	h.handle.armCloseTap();
	h.handleInput("h");
	expect(h.handle.navigationSnapshot().narrowDetails).toBe(false);
	expect(onDone).not.toHaveBeenCalled();
	h.handle.armCloseTap();
	h.handleInput("ih");
	expect(onDone).not.toHaveBeenCalled();
	h.handleInput("h");
	expect(onDone).toHaveBeenCalledTimes(1);
});
test("hub history keeps frozen ranks but ranks replacement generations and new agents above them", async () => {
	const alpha = agent("alpha", 3),
		beta = agent("beta", 2, { status: "parked" });
	const agents = [alpha, beta, agent("gamma", 1)];
	const initial = await (async () => {
		await using h = await open(agents);
		h.type("j");
		expect(h.shown().items?.map(i => i.id)).toEqual(["alpha", "gamma", "beta"]);
		return h.handle.navigationSnapshot();
	})();
	alpha.status = "parked";
	alpha.lastActivity = 0;
	beta.status = "running";
	beta.lastActivity = 100;
	agents[2] = agent("gamma", -10);
	agents.push(agent("delta", -20, { status: "parked" }));
	await using r = await open(agents, { initial });
	expect(r.shown().items?.map(i => i.id)).toEqual(["gamma", "delta", "alpha", "beta"]);
	expect(r.shown().selected).toBe("gamma");
});
test("hub scope counts exclude roots and other sessions, and history retains the status filter", async () => {
	const agents = [
		agent("A/root", 7, { kind: "main" }),
		agent("A/operator", 6, { kind: "operator" }),
		agent("A/running", 5, { status: "running" }),
		agent("A/done", 4),
		agent("A/parked", 3, { status: "parked" }),
		agent("B/running", 2, { status: "running" }),
	];
	const inSession = (ref: AgentRecordLike) => ref.id.startsWith("A/");
	const initial = await (async () => {
		await using h = await open(agents, { inSession });
		expect(
			h
				.shown()
				.items?.map(i => i.id)
				.sort(),
		).toEqual(["A/done", "A/parked", "A/running"]);
		expect(h.shown().total).toBe(3);
		expect(h.shown().scopes?.map(s => [s.id, s.count])).toEqual([
			["all", 3],
			["running", 1],
			["done", 1],
			["parked", 1],
		]);
		h.action("scope", "running");
		expect(h.handle.openChat("B/running")).toBe(false);
		const saved = h.handle.navigationSnapshot();
		expect(h.shown().items?.map(i => i.id)).toEqual(["A/running"]);
		h.action("scope", "parked");
		expect(h.shown().items?.map(i => i.id)).toEqual(["A/parked"]);
		return saved;
	})();
	await using r = await open(agents, { initial, inSession });
	expect(r.shown().scope).toBe("running");
	expect(r.shown().items?.map(i => i.id)).toEqual(["A/running"]);
	expect(r.shown().total).toBe(3);
});
test("hub native close respects focused search before closing its root", async () => {
	const onDone = vi.fn();
	await using h = await open(roster(), { onDone });
	h.type("/");
	h.type("alpha");
	h.action("close");
	expect(onDone).not.toHaveBeenCalled();
	expect(h.handle.navigationSnapshot().agentFilter).toMatchObject({ value: "", query: "", focused: false });
	h.action("close");
	expect(onDone).toHaveBeenCalledTimes(1);
});
test("an open hub follows display.shortModelSlugs and a later change of a provider's shared prefix", async () => {
	const prefixes: Record<string, string> = { anthropic: "claude-", "openai-codex": "gpt-" };
	setModelIdPrefixSource(provider => prefixes[provider] ?? "");
	try {
		await using h = await open([
			agent("Fable", 2, { history: { resolvedModel: "anthropic/claude-fable-5-2:high" } }),
			agent("Astra", 1, { history: { resolvedModel: "openai-codex/gpt-6.2-astra" } }),
		]);
		const chips = () => Object.fromEntries(h.shown().items!.map(i => [i.id, i.chips?.map(c => c.text)]));
		expect(chips()).toEqual({ Fable: ["claude-fable-5-2"], Astra: ["gpt-6.2-astra"] });
		setShortModelSlugsEnabled(true);
		expect(chips()).toEqual({ Fable: ["fable-5-2"], Astra: ["6.2-astra"] });
		prefixes.anthropic = "";
		await Bun.sleep(5_100);
		expect(chips()).toEqual({ Fable: ["claude-fable-5-2"], Astra: ["6.2-astra"] });
	} finally {
		setShortModelSlugsEnabled(false);
		setModelIdPrefixSource(undefined);
	}
}, 10_000);
test("with Vim off, h is literal filter text and Escape still dismisses the hub", async () => {
	setMenuSearchVimMode(false);
	const onDone = vi.fn();
	await using h = await open(roster(), { onDone });
	h.type("/");
	h.type("h");
	expect(h.handle.navigationSnapshot().agentFilter.value).toBe("h");
	h.type("\x1b");
	expect(onDone).not.toHaveBeenCalled();
	h.type("\x1b");
	expect(onDone).toHaveBeenCalledTimes(1);
});
test("a replacement registered during abort cannot be released or controlled from a stale row", async () => {
	const pending = Promise.withResolvers<void>();
	const abort = vi.fn(() => pending.promise);
	const release = vi.fn(async () => true);
	const ensureLive = vi.fn(async () => {});
	const agents = [
		agent("worker", 1, {
			status: "running",
			session: {
				model: undefined,
				thinkingLevel: undefined,
				abort,
				getSessionStats: () => ({
					tokens: { input: 0, output: 0, cacheWrite: 0 },
					assistantMessages: 0,
					toolCalls: 0,
					cost: 0,
				}),
			},
		}),
	];
	await using h = await open(agents, { lifecycle: () => ({ release, ensureLive }) });
	h.action("kill");
	expect(abort).toHaveBeenCalledTimes(1);
	agents[0] = agent("worker", 2, { status: "parked" });
	pending.resolve();
	await pending.promise;
	h.action("kill");
	h.action("revive");
	h.action("open");
	expect(release).not.toHaveBeenCalled();
	expect(ensureLive).not.toHaveBeenCalled();
	expect(h.focused).toEqual([]);
});
test("injected kill and revive cannot act on a read-only advisor", async () => {
	const kill = vi.fn(),
		revive = vi.fn();
	await using h = await open([agent("coach", 1, { kind: "advisor", status: "parked" })], { remote: { kill, revive } });
	h.action("kill");
	h.action("revive");
	expect(kill).not.toHaveBeenCalled();
	expect(revive).not.toHaveBeenCalled();
});
