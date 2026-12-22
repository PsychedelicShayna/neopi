import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type ApiKeyResolver,
	type AssistantMessage,
	clearCustomApis,
	getCustomApi,
	type ImageContent,
	type Message,
	registerCustomApi,
	type ToolChoice,
} from "@oh-my-pi/pi-ai";
import type { Judge, JudgmentRequest, JudgmentResult, Questions } from "@oh-my-pi/pi-ai/judgment";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	fitHopRequest,
	fittingHistoryStart,
	type HopParts,
	truncateToTokens,
} from "@oh-my-pi/pi-coding-agent/moa/budget";
import { streamMixture } from "@oh-my-pi/pi-coding-agent/moa/engine";
import { createSessionMixtureHost, type SessionMixtureHost } from "@oh-my-pi/pi-coding-agent/moa/host";
import { MIXTURE_API, MixtureCatalog, registerMixtureApi } from "@oh-my-pi/pi-coding-agent/moa/provider";
import { discoverRegistrableMixtures, MixtureWorkspace } from "@oh-my-pi/pi-coding-agent/moa/registration";
import { zeroUsage } from "@oh-my-pi/pi-coding-agent/moa/outer-stream";
import { findAnchor } from "@oh-my-pi/pi-coding-agent/moa/request";
import { MIXTURE_RUN_ENTRY_TYPE, type MixtureCheckpoint, type MixtureRun } from "@oh-my-pi/pi-coding-agent/moa/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageBudget from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { MIXTURE_TRACE_MESSAGE_TYPE, type MixtureTraceDetails } from "../src/modes/view-model/overlays/mixture-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	createMoaFixture,
	COURTROOM_TOML,
	createMoaSession,
	DRAFT_THEN_EDIT_TOML,
	FAKE_API,
	FakeMembers,
	type MoaFixture,
} from "./helpers/moa-setup";

let tempDir: TempDir;
let fixture: MoaFixture;
let fixtureReady = false;
let members: FakeMembers;
const sessions: AgentSession[] = [];

beforeEach(async () => {
	tempDir = TempDir.createSync("@moa-engine-");
	members = new FakeMembers();
	registerMixtureApi();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose();
	if (fixtureReady) fixture.authStorage.close();
	fixtureReady = false;
	clearCustomApis();
	tempDir.removeSync();
});

const SETTINGS = { "compaction.enabled": false, "retry.baseDelayMs": 1 };

async function ensureFixture(toml = DRAFT_THEN_EDIT_TOML): Promise<MoaFixture> {
	if (!fixtureReady) {
		fixture = await createMoaFixture(tempDir, toml);
		fixtureReady = true;
	}
	return fixture;
}

function mixtureModel(name = "draft-then-edit") {
	const model = fixture.registry.find("mixture", name);
	if (!model) throw new Error(`mixture/${name} was not registered`);
	return model;
}

async function mixtureSession(
	toml = DRAFT_THEN_EDIT_TOML,
	sessionManager?: SessionManager,
	settings: Settings = Settings.isolated(SETTINGS),
	name = "draft-then-edit",
): Promise<AgentSession> {
	await ensureFixture(toml);
	const session = await createMoaSession(fixture, { sessionManager, settings });
	sessions.push(session);
	await session.setModel(mixtureModel(name));
	return session;
}

const COURTROOM_SETTINGS = {
	...SETTINGS,
	"moa.summary_model": "fake/summary",
	modelRoles: { judge: "fake/jev" },
	"retry.fallbackChains": { judge: [] },
};

function courtroomSession(
	toml = COURTROOM_TOML,
	settings = Settings.isolated(COURTROOM_SETTINGS),
): Promise<AgentSession> {
	return mixtureSession(toml, undefined, settings, "courtroom");
}

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.agent.state.messages.findLast(candidate => candidate.role === "assistant");
	if (message?.role !== "assistant") throw new Error("no assistant message");
	return message;
}

function userText(message: Message | undefined): string {
	if (message?.role !== "user") return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** The operator request a member's envelope carries. */
function envelopeRequest(message: Message | undefined): string {
	return /<request>\n([\s\S]*?)\n<\/request>/.exec(userText(message))?.[1] ?? "";
}

function traceCards(session: AgentSession): MixtureTraceDetails[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry =>
			entry.type === "custom_message" && entry.customType === MIXTURE_TRACE_MESSAGE_TYPE
				? [entry.details as MixtureTraceDetails]
				: [],
		);
}

function checkpoints(session: AgentSession): MixtureCheckpoint[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry =>
			entry.type === "custom" && entry.customType === MIXTURE_RUN_ENTRY_TYPE && "reason" in (entry.data as object)
				? [entry.data as MixtureCheckpoint]
				: [],
		);
}

function events(session: AgentSession): AgentSessionEvent[] {
	const seen: AgentSessionEvent[] = [];
	session.subscribe(event => {
		seen.push(event);
	});
	return seen;
}

function modelUsage(session: AgentSession) {
	return session.sessionManager.getBranch().flatMap(entry => (entry.type === "model_usage" ? [entry] : []));
}

/** Abort while the editor is in flight; the editor reports its aborted usage only once `release` is called. */
async function abortDuringEditor(session: AgentSession, editorCost: number): Promise<() => void> {
	const editorAbort = Promise.withResolvers<void>();
	members.script("editor", { waitForAbort: true, abortedAfter: editorAbort.promise, cost: editorCost });
	const turn = session.sendUserMessage("long task");
	while (members.callsTo("editor").length === 0) await Bun.sleep(5);
	await session.abort();
	await turn.catch(() => {});
	return editorAbort.resolve;
}

describe("graph control in a session", () => {
	it("routes on the pinned chat judge choice, records decisions, and counts traversals", async () => {
		const session = await courtroomSession();
		members.script("jev", { text: "no" }, { text: "rebut" }, { text: "no" }, { text: "verdict" });
		members.script("other", { text: "Final ruling" });
		await session.sendUserMessage("Is this proposal sound?");
		expect(members.calls.filter(call => call.model.id !== "jev").map(call => call.model.id)).toEqual([
			"writer",
			"editor",
			"writer",
			"editor",
			"other",
		]);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "Final ruling" }]);
		const routes = traceCards(session).filter(card => card.kind === "decision" && card.decision.kind === "route");
		expect(routes).toHaveLength(2);
		expect(routes[0]?.kind === "decision" && routes[0].decision.outcome).toBe("→ rebut (floor inactive)");
		expect(routes[0]?.kind === "decision" && routes[0].decision.judge).toBe("fake/jev");
		const done = checkpoints(session).findLast(entry => entry.reason === "done");
		expect(done?.run.traversals.rebut).toBe(1);
	});

	it("chooses the only eligible edge after the rebuttal traversal bound", async () => {
		const session = await courtroomSession(COURTROOM_TOML.replace("max_traversals = 3", "max_traversals = 1"));
		members.script("jev", { text: "no" }, { text: "rebut" }, { text: "no" });
		await session.sendUserMessage("Debate");
		expect(members.calls.filter(call => call.model.id !== "jev").map(call => call.model.id)).toEqual([
			"writer",
			"editor",
			"writer",
			"editor",
			"other",
		]);
		expect(members.callsTo("jev")).toHaveLength(3);
		expect(
			traceCards(session).filter(card => card.kind === "decision" && card.decision.kind === "route"),
		).toHaveLength(1);
	});

	it("ends on a termination judgment before asking for a route", async () => {
		const session = await courtroomSession();
		members.script("jev", { text: "yes" });
		members.script("editor", { text: "Defense conceded" });
		await session.sendUserMessage("Debate");
		expect(members.callsTo("jev")).toHaveLength(1);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "Defense conceded" }]);
		expect(checkpoints(session).findLast(entry => entry.reason === "done")?.run.endReason).toBe("terminate");
		expect(
			traceCards(session).some(card => card.kind === "decision" && card.decision.outcome.startsWith("yes 1.00")),
		).toBe(true);
	});

	it("renders a verdict member's answer and charges a separate verdict hop", async () => {
		const toml = `
[[mixtures]]
name = "verdict-test"
entry = "a"
[[mixtures.members]]
id = "a"
model = "fake/writer"
system_prompt = "Argue."
tools = false
[[mixtures.members]]
id = "v"
kind = "verdict"
[mixtures.members.question]
type = "choice"
instructions = "Which side won?"
[mixtures.members.question.criteria]
proposal = "the proposal won"
nobody = "no one won"
[[mixtures.edges]]
from = "a"
to = "v"
x = { output = true }
`;
		const session = await mixtureSession(toml, undefined, Settings.isolated(COURTROOM_SETTINGS), "verdict-test");
		members.script("jev", { text: "proposal" });
		await session.sendUserMessage("Debate");
		expect(lastAssistant(session).content).toEqual([
			{ type: "text", text: expect.stringContaining("Answer: proposal") },
		]);
		const done = checkpoints(session).findLast(entry => entry.reason === "done");
		expect(done?.run.lifetime.hops).toBe(2);
		expect(done?.run.endReason).toBe("verdict");
		expect(traceCards(session).some(card => card.kind === "hop" && card.model === "verdict")).toBe(true);
	});

	it("pauses on a failed route judgment instead of silently choosing an edge", async () => {
		const session = await courtroomSession(COURTROOM_TOML.replace('fallback = "verdict"', 'fallback = "pause"'));
		members.script("jev", { text: "no" }, { error: { message: "judge down" } });
		await session.sendUserMessage("Debate");
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("⏸ courtroom paused at defense after 2 hops"),
		});
		expect(checkpoints(session).findLast(entry => entry.reason === "pause")?.run.phase.kind).toBe("decision_pending");
		expect(members.callsTo("writer")).toHaveLength(1);
		expect(members.callsTo("editor")).toHaveLength(1);
		const cards = traceCards(session);
		expect(cards.filter(card => card.kind === "hop")).toHaveLength(2);
		expect(
			cards.some(card => card.kind === "decision" && card.decision.outcome === "fallback → pause (judgment failed)"),
		).toBe(true);
		expect(cards.findLast(card => card.kind === "checkpoint")?.kind).toBe("checkpoint");
	});

	async function nativeCourtroom(
		confidence: number,
		fallback = "verdict",
		options: { deadline?: boolean; limits?: string } = {},
	) {
		const base = options.limits
			? COURTROOM_TOML.replace(/\[mixtures\.limits\][\s\S]*$/, `[mixtures.limits]\n${options.limits}\n`)
			: COURTROOM_TOML;
		const toml = base.replace('fallback = "verdict"', `fallback = "${fallback}"`);
		await ensureFixture(toml);
		await Bun.write(path.join(fixture.agentDir, "MIXTURES.toml"), toml);
		const settings = Settings.isolated(COURTROOM_SETTINGS);
		const manager = SessionManager.inMemory(fixture.cwd);
		const workspace = await MixtureWorkspace.retain("native-judge", {
			cwd: fixture.cwd,
			agentDir: fixture.agentDir,
			registry: fixture.registry,
			settings,
		});
		try {
			const host = createSessionMixtureHost({
				sessionManager: manager,
				modelRegistry: fixture.registry,
				workspace,
				settings,
				stream: streamSimple,
				prepareContext: async context => context,
				emit: () => {},
				notice: () => {},
			});
			const native: Judge = {
				label: "typesafe/jev-latest",
				async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
					const answers = Object.fromEntries(
						Object.entries(request.questions).map(([id, question]) => {
							if (question.type === "noul") return [id, { type: "noul", noul: 0 }];
							if (question.type === "choice") {
								const labels = Object.keys(question.criteria);
								const choice = labels[0]!;
								return [
									id,
									{
										type: "choice",
										choice,
										probabilities: Object.fromEntries(labels.map(label => [label, label === choice ? 1 : 0])),
										confidence,
									},
								];
							}
							return [id, { type: "score", score: 0, probabilities: { "0": 1 }, confidence }];
						}),
					) as JudgmentResult<Q>["answers"];
					return { api: "typesafe", provider: "typesafe", model: "jev-latest", answers, usage: zeroUsage() };
				},
			};
			const override = {
				...host,
				judge: () => ({
					withCandidate: async <T>(
						run: (judge: Judge, kind: "native" | "local" | "online") => Promise<T>,
						judgeOptions?: { signal?: AbortSignal },
					): Promise<T> => {
						if (options.deadline) {
							const signal = judgeOptions?.signal;
							if (!signal) throw new Error("no deadline signal");
							if (!signal.aborted) {
								const aborted = Promise.withResolvers<void>();
								signal.addEventListener("abort", () => aborted.resolve(), { once: true });
								await aborted.promise;
							}
							throw signal.reason;
						}
						return run(native, "native");
					},
				}),
			};
			const result = await streamMixture(
				mixtureModel("courtroom"),
				{ systemPrompt: ["outer"], messages: [{ role: "user", content: "Debate", timestamp: 0 }] },
				undefined,
				override,
			).result();
			const cards = manager
				.getBranch()
				.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === MIXTURE_TRACE_MESSAGE_TYPE
						? [entry.details as MixtureTraceDetails]
						: [],
				);
			return { result, cards };
		} finally {
			workspace.release();
		}
	}

	it("falls back below a native confidence floor, including to pause", async () => {
		const chosen = await nativeCourtroom(0.31);
		expect(members.calls.filter(call => call.model.id !== "jev").map(call => call.model.id)).toEqual([
			"writer",
			"editor",
			"other",
		]);
		expect(
			chosen.cards.some(
				card => card.kind === "decision" && card.decision.outcome === "fallback → verdict (0.31 < 0.60)",
			),
		).toBe(true);
		const paused = await nativeCourtroom(0.31, "pause");
		expect(paused.result.content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("⏸ courtroom paused at defense"),
		});
		expect(
			paused.cards.some(
				card => card.kind === "decision" && card.decision.outcome === "fallback → pause (0.31 < 0.60)",
			),
		).toBe(true);
	});

	it("takes a native judge's selected edge when confidence meets the floor", async () => {
		const result = await nativeCourtroom(0.6);
		expect(
			members.calls
				.filter(call => call.model.id !== "jev")
				.slice(0, 3)
				.map(call => call.model.id),
		).toEqual(["writer", "editor", "writer"]);
		expect(result.cards.some(card => card.kind === "decision" && card.decision.outcome === "→ rebut 0.60")).toBe(
			true,
		);
	});

	it("treats a judgment deadline as a wall-clock limit before recording a decision", async () => {
		const timed = await nativeCourtroom(0.6, "verdict", {
			deadline: true,
			limits: 'wall_clock_minutes = 0.002\non_limit = "stop"',
		});
		expect(timed.result.content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("the 0.002m wall-clock limit was reached"),
		});
		expect(timed.cards.filter(card => card.kind === "decision")).toHaveLength(0);
		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor"]);
	});
});

describe("limits, pause, and resume", () => {
	const limitsToml = (lines: string) =>
		COURTROOM_TOML.replace(/\[mixtures\.limits\][\s\S]*$/, `[mixtures.limits]\n${lines}\n`);

	it("runs a judge-on-limit hop with the prior transcript then ends at the hop limit", async () => {
		const session = await courtroomSession(limitsToml('max_hops = 3\non_limit = "judge"\nlimit_target = "judge"'));
		members.script("jev", { text: "no" }, { text: "rebut" });
		members.script("other", { text: "ruling" });
		await session.sendUserMessage("Debate");
		expect(members.calls.filter(call => call.model.id !== "jev").map(call => call.model.id)).toEqual([
			"writer",
			"editor",
			"writer",
			"other",
		]);
		expect(userText(members.callsTo("other")[0]?.context.messages[0])).toContain("[hop 1 · prosecution ← entry]");
		expect(userText(members.callsTo("other")[0]?.context.messages[0])).toContain("The run reached a limit (hops: 3)");
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "ruling" }]);
		const done = checkpoints(session).findLast(checkpoint => checkpoint.reason === "done");
		expect([done?.run.endReason, done?.run.lifetime.hops]).toEqual(["limit:hops", 4]);
		expect(traceCards(session).some(card => card.kind === "limit" && card.action === "judge")).toBe(true);
	});

	it("stops after the member settlement that crosses the budget before judging", async () => {
		const session = await courtroomSession(limitsToml('budget_usd = 0.015\non_limit = "stop"'));
		members.script("writer", { cost: 0.005 });
		members.script("editor", { text: "rebuttal", cost: 0.02 });
		await session.sendUserMessage("Debate");
		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor"]);
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("the $0.015 budget limit was reached"),
		});
		expect(checkpoints(session).findLast(checkpoint => checkpoint.reason === "done")?.run.endReason).toBe(
			"limit:budget",
		);
	});

	it("checks a terminating judge settlement against the budget before asking for a route", async () => {
		const session = await courtroomSession(limitsToml('budget_usd = 0.04\non_limit = "stop"'));
		members.script("writer", { cost: 0.01 });
		members.script("editor", { cost: 0.01 });
		members.script("jev", { text: "no", cost: 0.05 });
		await session.sendUserMessage("Debate");
		expect(members.callsTo("jev")).toHaveLength(1);
		expect(
			traceCards(session)
				.filter(card => card.kind === "decision")
				.map(card => card.kind === "decision" && card.decision.kind),
		).toEqual(["terminate"]);
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("the $0.04 budget limit was reached"),
		});
	});

	it("resumes a paused hop in a new window without forwarding the next prompt; hard caps persist", async () => {
		const session = await courtroomSession(
			limitsToml('max_hops = 2\non_limit = "pause"'),
			Settings.isolated({ ...COURTROOM_SETTINGS, "moa.hard_max_hops": 3 }),
		);
		const seen = events(session);
		members.script("jev", { text: "no" }, { text: "rebut" });
		await session.sendUserMessage("go");
		expect(members.calls.filter(call => call.model.id !== "jev").map(call => call.model.id)).toEqual([
			"writer",
			"editor",
		]);
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("⏸ courtroom paused at prosecution after 2 hops"),
		});
		expect(checkpoints(session).findLast(checkpoint => checkpoint.reason === "pause")?.run.phase.kind).toBe(
			"hop_ready",
		);
		const before = members.calls.length;
		await session.sendUserMessage("continue please");
		const after = members.calls.slice(before);
		expect(after.map(call => call.model.id)).toEqual(["writer"]);
		expect(userText(after[0]?.context.messages[0])).not.toContain("continue please");
		expect(seen.some(event => event.type === "notice" && event.message.includes("resumed with a fresh window"))).toBe(
			true,
		);
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("the hard cap of 3 hops was reached"),
		});
		const done = checkpoints(session).findLast(checkpoint => checkpoint.reason === "done");
		expect([done?.run.window.hops, done?.run.lifetime.hops]).toEqual([1, 3]);
	});

	it("stops on a hard budget even when the soft policy says pause", async () => {
		const session = await courtroomSession(
			limitsToml('on_limit = "pause"'),
			Settings.isolated({ ...COURTROOM_SETTINGS, "moa.hard_budget_usd": 0.015 }),
		);
		members.script("writer", { cost: 0.02 });
		await session.sendUserMessage("Debate");
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("the hard cap of $0.015 was reached"),
		});
		expect(checkpoints(session).findLast(checkpoint => checkpoint.reason === "done")?.run.endReason).toBe("hard_cap");
		expect(checkpoints(session).some(checkpoint => checkpoint.reason === "pause")).toBe(false);
	});

	it("turns a mid-call wall-clock deadline into a limit with the aborted attempt billed", async () => {
		const session = await courtroomSession(limitsToml('wall_clock_minutes = 0.002\non_limit = "stop"'));
		members.script("writer", { waitForAbort: true, cost: 0.01 });
		await session.sendUserMessage("Debate");
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("the 0.002m wall-clock limit was reached"),
		});
		expect(traceCards(session).some(card => card.kind === "hop" && card.hop === 1 && card.status === "aborted")).toBe(
			true,
		);
		expect(checkpoints(session).findLast(entry => entry.reason === "done")?.run.endReason).toBe("limit:wall_clock");
		expect(lastAssistant(session).usageBreakdown?.find(entry => entry.kind === "member")?.usage.cost.total).toBe(
			0.01,
		);
	});

	it("exempts the wall-clock limit hop from the expired deadline", async () => {
		const session = await courtroomSession(
			limitsToml('wall_clock_minutes = 0.002\non_limit = "judge"\nlimit_target = "judge"'),
		);
		members.script("writer", { waitForAbort: true, cost: 0.01 });
		members.script("other", { text: "ruling" });
		await session.sendUserMessage("Debate");
		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "other"]);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "ruling" }]);
		expect(members.callsTo("other")[0]?.options?.signal?.aborted).toBe(false);
		expect(checkpoints(session).findLast(entry => entry.reason === "done")?.run.endReason).toBe("limit:wall_clock");
	});

	it("finishes a limit hop even when its target has ordinary outgoing edges", async () => {
		const session = await courtroomSession(
			limitsToml('budget_usd = 0.015\non_limit = "judge"\nlimit_target = "prosecution"'),
		);
		members.script("writer", { text: "opening", cost: 0.01 }, { text: "closing statement", cost: 0.01 });
		members.script("editor", { cost: 0.01 });
		await session.sendUserMessage("Debate");
		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor", "writer"]);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "closing statement" }]);
		expect(traceCards(session).filter(card => card.kind === "limit")).toHaveLength(1);
		expect(checkpoints(session).findLast(entry => entry.reason === "done")?.run.endReason).toBe("limit:budget");
	});

	it("appends the limit notice after live partial output when the terminal member times out", async () => {
		const toml = DRAFT_THEN_EDIT_TOML.replace(
			'entry = "writer"',
			'entry = "writer"\nlimits = { wall_clock_minutes = 0.002, on_limit = "stop" }',
		);
		const session = await mixtureSession(toml);
		members.script("editor", { text: "partial answer", waitForAbort: true, cost: 0.01 });
		await session.sendUserMessage("go");
		expect(lastAssistant(session).content[0]).toEqual({
			type: "text",
			text: expect.stringContaining(
				"partial answer\n\n⏹ draft-then-edit stopped after 2 hops: the 0.002m wall-clock limit was reached",
			),
		});
		expect(traceCards(session).some(card => card.kind === "hop" && card.hop === 2 && card.status === "aborted")).toBe(
			true,
		);
	});
});

describe("linear mixture in a session", () => {
	it("answers with the editor's text only, hands on the writer's output without its reasoning, and persists cards above the answer", async () => {
		const session = await mixtureSession();
		const seen = events(session);
		members.script("writer", { text: "DRAFT: the answer is 42", thinking: "SECRET WRITER REASONING", cost: 0.01 });
		members.script("editor", { text: "The answer is 42.", thinking: "editor thoughts", cost: 0.02 });
		await session.sendUserMessage("What is the answer?");

		const outer = lastAssistant(session);
		expect(outer.api).toBe("mixture");
		expect(outer.content).toEqual([{ type: "text", text: "The answer is 42." }]);
		expect(outer.usage.cost.total).toBeCloseTo(0.03, 10);
		expect(outer.usageBreakdown?.map(entry => `${entry.provider}/${entry.model}`)).toEqual([
			"fake/writer",
			"fake/editor",
		]);

		const editorEnvelope = userText(members.callsTo("editor")[0]?.context.messages[0]);
		expect(editorEnvelope).toContain("DRAFT: the answer is 42");
		expect(editorEnvelope).not.toContain("SECRET WRITER REASONING");
		expect(envelopeRequest(members.callsTo("writer")[0]?.context.messages[0])).toBe("What is the answer?");

		const cards = traceCards(session);
		expect(cards.map(card => card.kind === "hop" && [card.memberId, card.visible, card.output])).toEqual([
			["writer", true, "DRAFT: the answer is 42"],
			["editor", false, undefined],
		]);
		expect(cards.at(-1)?.run.usd).toBeCloseTo(0.03, 10);
		// Live: each hop card event arrives before the outer message ends, then the run ends.
		const order = seen.flatMap(event =>
			event.type === "mixture_hop_end"
				? [`hop:${event.details.kind === "hop" ? event.details.memberId : ""}`]
				: event.type === "message_end" && event.message.role === "assistant"
					? ["answer"]
					: event.type === "mixture_run_end"
						? ["run_end"]
						: [],
		);
		expect(order.slice(0, 2)).toEqual(["hop:writer", "hop:editor"]);
		expect(order).toContain("answer");
		// Branch order: cards, then the answer, then the run_end record.
		const kinds = session.sessionManager
			.getBranch()
			.map(entry =>
				entry.type === "custom_message"
					? "card"
					: entry.type === "message" && entry.message.role === "assistant"
						? "answer"
						: entry.type === "custom" && (entry.data as { kind?: string }).kind === "run_end"
							? "run_end"
							: undefined,
			)
			.filter(Boolean);
		expect(kinds).toEqual(["card", "card", "answer", "run_end"]);
		// Cards never reach the LLM context.
		const reloaded = session.sessionManager.buildSessionContext().messages;
		expect(convertToLlm(reloaded).some(message => userText(message).includes("DRAFT"))).toBe(false);
	});

	it("lets a later model replay the mixture turn: the outer assistant message is text only", async () => {
		const session = await mixtureSession();
		await session.sendUserMessage("first");
		await session.setModel(fixture.registry.find("fake", "other")!);
		await session.sendUserMessage("second");
		const replayed = members.callsTo("other")[0]!.context.messages.filter(message => message.role === "assistant");
		expect(replayed).toHaveLength(1);
		expect(replayed[0]!.role === "assistant" && replayed[0]!.content.map(block => block.type)).toEqual(["text"]);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("publishes a card without the output body for show = never, and an edge-level show wins", async () => {
		const hidden = DRAFT_THEN_EDIT_TOML.replace(
			'system_prompt = "Draft a complete answer."',
			'system_prompt = "Draft a complete answer."\nshow = "never"',
		);
		const session = await mixtureSession(hidden);
		members.script("writer", { text: "hidden draft" });
		await session.sendUserMessage("go");
		const writerCard = traceCards(session)[0]!;
		expect(writerCard.kind === "hop" && [writerCard.visible, writerCard.output]).toEqual([false, undefined]);
		expect(userText(members.callsTo("editor")[0]?.context.messages[0])).toContain("hidden draft");

		await Bun.write(
			`${fixture.agentDir}/MIXTURES.toml`,
			hidden.replace("x = { output = true }", 'x = { output = true }\nshow = "always"'),
		);
		const overridden = await createMoaSession(fixture, { settings: Settings.isolated(SETTINGS) });
		sessions.push(overridden);
		MixtureCatalog.for(fixture.registry)
			.scope(fixture.cwd, fixture.agentDir)
			.setRoster(
				await discoverRegistrableMixtures({
					cwd: fixture.cwd,
					agentDir: fixture.agentDir,
					registry: fixture.registry,
					settings: Settings.isolated(),
				}),
			);
		await overridden.setModel(mixtureModel());
		members.script("writer", { text: "shown draft" });
		await overridden.sendUserMessage("go");
		const shown = traceCards(overridden)[0]!;
		expect(shown.kind === "hop" && [shown.visible, shown.output]).toEqual([true, "shown draft"]);
	});

	it("keeps a persisted mixture default selected across a restart and a resume, with no judge candidate", async () => {
		const sessionDir = tempDir.join("sessions");
		const settings = Settings.isolated(SETTINGS);
		const manager = SessionManager.create(tempDir.join("project"), sessionDir);
		await ensureFixture();
		const session = await createMoaSession(fixture, { sessionManager: manager, settings });
		sessions.push(session);
		await session.setModel(mixtureModel(), "default", { persist: true });
		await session.sendUserMessage("remember me");
		const file = manager.getSessionFile()!;
		await session.dispose();
		sessions.splice(0);

		const resumed = await createMoaSession(fixture, {
			sessionManager: await SessionManager.open(file, sessionDir),
			settings,
			model: null,
		});
		sessions.push(resumed);
		expect(resumed.model && `${resumed.model.provider}/${resumed.model.id}`).toBe("mixture/draft-then-edit");
		await resumed.sendUserMessage("still here?");
		expect(lastAssistant(resumed).stopReason).toBe("stop");

		const fresh = await createMoaSession(fixture, { settings, model: null });
		sessions.push(fresh);
		expect(fresh.model && `${fresh.model.provider}/${fresh.model.id}`).toBe("mixture/draft-then-edit");
	});

	it.each([
		{
			limit: "hops",
			toml: 'entry = "writer"\nlimits = { max_hops = 1, on_limit = "stop" }',
			settings: {},
			reason: "the 1-hop limit",
		},
		{
			limit: "hard_cap",
			toml: 'entry = "writer"',
			settings: { "moa.hard_max_hops": 1 },
			reason: "the hard cap of 1 hops",
		},
	])(
		"stops at the $limit limit with the notice and the last member's output",
		async ({ limit, toml, settings, reason }) => {
			const session = await mixtureSession(
				DRAFT_THEN_EDIT_TOML.replace('entry = "writer"', toml),
				undefined,
				Settings.isolated({ ...SETTINGS, ...settings }),
			);
			members.script("writer", { text: "only a draft" });
			await session.sendUserMessage("go");

			const outer = lastAssistant(session);
			expect(outer.stopReason).toBe("stop");
			const answer = outer.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
			expect(answer).toContain(`stopped after 1 hops: ${reason} was reached`);
			expect(answer).toContain("only a draft");
			expect(members.callsTo("editor")).toHaveLength(0);
			expect(traceCards(session).some(card => card.kind === "limit" && card.limit === limit)).toBe(true);
		},
	);

	it("runs in a subagent session sharing the registry, and the subagent's exit leaves the parent's mixture", async () => {
		const parent = await mixtureSession();
		const child = await createMoaSession(fixture, { settings: Settings.isolated(SETTINGS) });
		await child.setModel(mixtureModel());
		members.script("editor", { text: "child answer" });
		await child.sendUserMessage("child task");
		expect(lastAssistant(child).content).toEqual([{ type: "text", text: "child answer" }]);
		await child.dispose();

		expect(fixture.registry.find("mixture", "draft-then-edit")).toBeDefined();
		members.script("editor", { text: "parent answer" });
		await parent.sendUserMessage("parent task");
		expect(lastAssistant(parent).content).toEqual([{ type: "text", text: "parent answer" }]);
	});
});

describe("side paths never run the mixture", () => {
	/** Mixture ids that reached the process-wide dispatcher (the backstop behind the side-stream guard). */
	let dispatched: string[];

	beforeEach(() => {
		dispatched = [];
		const unhosted = getCustomApi(MIXTURE_API)!.streamSimple;
		registerCustomApi(MIXTURE_API, (model, context, options) => {
			dispatched.push(model.id);
			return unhosted(model, context, options);
		});
	});

	it("fails a side request on the mixture loudly", async () => {
		const session = await mixtureSession();
		await expect(session.runEphemeralTurn({ promptText: "quick question" })).rejects.toThrow(
			"mixture models cannot serve side requests",
		);
		expect(dispatched).toEqual([]);
	});

	// The session's default role is the mixture, as after `/model` with persist; `smol`
	// pins the native fallback so no side path can reach a credentialed real model.
	const SIDE_ROLES = { default: "mixture/draft-then-edit", smol: "fake/other" };

	it("auto-compacts a mixture session with a native model", async () => {
		await ensureFixture();
		const session = await createMoaSession(fixture, {
			systemPrompt: ["Test session."],
			toolNames: [],
			settings: Settings.isolated({
				...SETTINGS,
				modelRoles: SIDE_ROLES,
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
				"compaction.thresholdTokens": 40,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
			}),
		});
		sessions.push(session);
		await session.setModel(mixtureModel());
		const seen = events(session);
		const long = "a long answer that fills the context window ".repeat(8);
		members.script("editor", { text: long }, { text: long });
		await session.sendUserMessage("first question");
		await session.sendUserMessage("second question");
		await session.waitForIdle();

		const compacted = seen.filter(event => event.type === "auto_compaction_end" && event.result !== undefined);
		expect(compacted.length).toBeGreaterThan(0);
		expect(session.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
		expect(members.callsTo("other").length).toBeGreaterThan(0);
		expect(dispatched).toEqual([]);
		expect(session.model?.api).toBe("mixture");
	});

	it("titles a mixture session with a native model even when the tiny role points at the mixture", async () => {
		const session = await mixtureSession(
			DRAFT_THEN_EDIT_TOML,
			undefined,
			Settings.isolated({ ...SETTINGS, modelRoles: { ...SIDE_ROLES, tiny: "mixture/draft-then-edit" } }),
		);
		members.script("other", { text: "Retry accounting for mixtures" });
		const title = await session.generateTitle("Explain how retries account for mixture member usage");
		expect(title).toBe("Retry accounting for mixtures");
		expect(members.calls.map(call => call.model.id)).toEqual(["other"]);
		expect(dispatched).toEqual([]);
	});
});

describe("member error, retry, and usage accounting", () => {
	it("retries a first-hop error once, reports each attempt once, and keeps totals through retry cleanup and reload", async () => {
		const sessionDir = tempDir.join("sessions");
		const manager = SessionManager.create(tempDir.join("project"), sessionDir);
		const session = await mixtureSession(DRAFT_THEN_EDIT_TOML, manager);
		const observe = vi.spyOn(fixture.authStorage.usage, "observe");
		members.script("writer", { error: { message: "503 Service Unavailable", status: 503 }, cost: 0.004 });
		members.script("writer", { text: "draft", cost: 0.01 });
		members.script("editor", { text: "final", cost: 0.02 });

		await session.sendUserMessage("question");

		expect(members.callsTo("writer")).toHaveLength(2);
		expect(members.callsTo("editor")).toHaveLength(1);
		const outer = lastAssistant(session);
		expect(outer.content).toEqual([{ type: "text", text: "final" }]);
		// The retried response reports only the settlements after the committed error response.
		expect(outer.usage.cost.total).toBeCloseTo(0.03, 10);
		expect(
			session.agent.state.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);
		expect(session.getSessionStats().cost).toBeCloseTo(0.034, 10);
		// The broker ledger: one observation per billed member attempt, none for the outer messages.
		expect(observe.mock.calls.map(([record]) => [record.model, record.costUsd])).toEqual([
			["writer", 0.004],
			["writer", 0.01],
			["editor", 0.02],
		]);
		const errorEntry = manager
			.getBranch()
			.find(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error",
			);
		expect(
			errorEntry?.type === "message" && errorEntry.message.role === "assistant" && errorEntry.message.errorStatus,
		).toBe(503);

		const file = manager.getSessionFile()!;
		await session.dispose();
		sessions.splice(0);
		const reopened = await createMoaSession(fixture, {
			sessionManager: await SessionManager.open(file, sessionDir),
			settings: Settings.isolated(SETTINGS),
		});
		sessions.push(reopened);
		expect(
			reopened.agent.state.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);
		expect(reopened.getSessionStats().cost).toBeCloseTo(0.034, 10);
	});

	it("keeps premium requests and credits of every member attempt, live and after reload", async () => {
		const sessionDir = tempDir.join("sessions");
		const manager = SessionManager.create(tempDir.join("project"), sessionDir);
		const session = await mixtureSession(DRAFT_THEN_EDIT_TOML, manager);
		members.script("writer", {
			text: "draft",
			meters: { premiumRequests: 1, credits: { cost: 2, committedCost: 2 } },
		});
		members.script("editor", { text: "final", meters: { premiumRequests: 3, credits: { cost: 5, acuCost: 0.5 } } });
		await session.sendUserMessage("question");

		const outer = lastAssistant(session);
		expect(outer.usage.premiumRequests).toBe(4);
		expect(outer.usage.credits).toEqual({ cost: 7, committedCost: 2, acuCost: 0.5 });
		const live = session.getSessionStats();
		expect([live.premiumRequests, live.credits]).toEqual([4, { cost: 7, committedCost: 2, acuCost: 0.5 }]);

		const file = manager.getSessionFile()!;
		await session.dispose();
		sessions.splice(0);
		const reopened = await createMoaSession(fixture, {
			sessionManager: await SessionManager.open(file, sessionDir),
			settings: Settings.isolated(SETTINGS),
		});
		sessions.push(reopened);
		const reloaded = reopened.getSessionStats();
		expect([reloaded.premiumRequests, reloaded.credits]).toEqual([4, { cost: 7, committedCost: 2, acuCost: 0.5 }]);
	});

	it("leaves a meter absent when no member attempt reports it", async () => {
		const session = await mixtureSession();
		await session.sendUserMessage("question");
		const usage = lastAssistant(session).usage;
		expect(["premiumRequests", "credits", "server", "cttl", "orchestration"].filter(key => key in usage)).toEqual([]);
	});
});

describe("conversation reset", () => {
	it("runs both members again for the same prompt after /clear, and counts only the fresh attempts", async () => {
		const session = await mixtureSession();
		const observe = vi.spyOn(fixture.authStorage.usage, "observe");
		members.script("writer", { text: "draft one", cost: 0.01 }, { text: "draft two", cost: 0.03 });
		members.script("editor", { text: "answer one", cost: 0.02 }, { text: "answer two", cost: 0.04 });
		await session.sendUserMessage("Q");
		const before = lastAssistant(session);

		expect(await session.resetSessionContext()).toBeDefined();
		await session.sendUserMessage("Q");

		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor", "writer", "editor"]);
		const after = lastAssistant(session);
		expect(after.content).toEqual([{ type: "text", text: "answer two" }]);
		expect(after.responseId).not.toBe(before.responseId);
		expect(after.usage.cost.total).toBeCloseTo(0.07, 10);
		expect(session.getSessionStats().cost).toBeCloseTo(0.07, 10);
		expect(observe.mock.calls.slice(2).map(([record]) => [record.model, record.costUsd])).toEqual([
			["writer", 0.03],
			["editor", 0.04],
		]);
	});

	it("runs both members again for the same prompt after branching back to it", async () => {
		const session = await mixtureSession();
		members.script("editor", { text: "answer one" }, { text: "answer two" });
		await session.sendUserMessage("Q");
		const prompt = session.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user")!;
		expect((await session.branch(prompt.id)).cancelled).toBe(false);
		await session.sendUserMessage("Q");
		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor", "writer", "editor"]);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "answer two" }]);
	});
});

describe("session recovery continuations", () => {
	it("retries the whole request in a new run after an empty-stop drop, and no member sees the reminder", async () => {
		const session = await mixtureSession();
		members.script("writer", { text: "draft one", cost: 0.01 }, { text: "draft two", cost: 0.03 });
		members.script("editor", { text: "", cost: 0.02 }, { text: "final", cost: 0.04 });
		await session.sendUserMessage("Q");
		await session.waitForIdle();

		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor", "writer", "editor"]);
		expect(envelopeRequest(members.callsTo("writer")[1]?.context.messages[0])).toBe("Q");
		expect(members.calls.every(call => call.context.messages.every(message => message.role !== "developer"))).toBe(
			true,
		);
		expect(JSON.stringify(members.calls.map(call => call.context))).not.toContain(
			"Stopped without actionable output",
		);
		const outer = lastAssistant(session);
		expect([outer.stopReason, outer.content]).toEqual(["stop", [{ type: "text", text: "final" }]]);
		const runIds = new Set(checkpoints(session).map(checkpoint => checkpoint.run.id));
		expect(runIds.size).toBe(2);
	});
});

describe("caller abort", () => {
	it("checkpoints the run, says the next message starts a new run, and starts one", async () => {
		const session = await mixtureSession();
		const seen = events(session);
		members.script("writer", { waitForAbort: true, cost: 0.003 });
		const turn = session.sendUserMessage("long task");
		while (members.callsTo("writer").length === 0) await Bun.sleep(5);
		await session.abort();
		await turn.catch(() => {});

		expect(lastAssistant(session).stopReason).toBe("aborted");
		const abort = checkpoints(session).findLast(checkpoint => checkpoint.reason === "abort")!;
		expect(abort.run.status).toBe("checkpoint");
		expect(abort.run.phase).toEqual({ kind: "hop_ready", memberId: "writer" });
		expect(traceCards(session).some(card => card.kind === "checkpoint" && card.reason === "abort")).toBe(true);
		const notice = seen.find(event => event.type === "notice" && event.source === "mixture");
		expect(notice?.type === "notice" && notice.message).toContain("your next message starts a new run");

		await session.sendUserMessage("different task");
		expect(envelopeRequest(members.callsTo("writer")[1]?.context.messages[0])).toBe("different task");
		expect(lastAssistant(session).stopReason).toBe("stop");
		const runIds = new Set(checkpoints(session).map(checkpoint => checkpoint.run.id));
		expect(runIds.size).toBe(2);
	});

	it("persists the engine's identified abort with the writer's usage, and journals the editor's late usage once", async () => {
		const sessionDir = tempDir.join("sessions");
		const manager = SessionManager.create(tempDir.join("project"), sessionDir);
		const session = await mixtureSession(DRAFT_THEN_EDIT_TOML, manager);
		const observe = vi.spyOn(fixture.authStorage.usage, "observe");
		members.script("writer", { text: "draft", cost: 0.01 }, { text: "draft two", cost: 0.03 });
		const release = await abortDuringEditor(session, 0.02);

		// The loop has persisted the abort; the editor's aborted terminal has not arrived.
		const branch = manager.getBranch();
		const abortIndex = branch.findIndex(
			entry =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted",
		);
		const abortEntry = branch[abortIndex];
		if (abortEntry?.type !== "message" || abortEntry.message.role !== "assistant")
			throw new Error("no aborted entry");
		const aborted = abortEntry.message;
		expect(aborted.responseId).toStartWith("moa:");
		expect(aborted.usage.cost.total).toBeCloseTo(0.01, 10);
		expect(aborted.usageBreakdown?.map(entry => [entry.model, entry.usage.cost.total])).toEqual([["writer", 0.01]]);
		const checkpointIndex = branch.findIndex(
			entry =>
				entry.type === "custom" &&
				entry.customType === MIXTURE_RUN_ENTRY_TYPE &&
				(entry.data as MixtureCheckpoint).reason === "abort",
		);
		expect(checkpointIndex).toBeGreaterThanOrEqual(0);
		expect(checkpointIndex).toBeLessThan(abortIndex);
		const checkpointEntry = branch[checkpointIndex];
		expect(checkpointEntry?.type === "custom" && (checkpointEntry.data as MixtureCheckpoint).outerResponseId).toBe(
			aborted.responseId,
		);
		expect(session.getSessionStats().cost).toBeCloseTo(0.01, 10);
		const entriesBefore = manager.getEntries().filter(entry => entry.type !== "model_usage").length;

		release();
		while (observe.mock.calls.length < 2) await Bun.sleep(5);
		await Bun.sleep(10);
		expect(
			modelUsage(session).map(entry => [
				entry.purpose,
				entry.api,
				entry.model,
				entry.stopReason,
				entry.usage.cost.total,
			]),
		).toEqual([["moa", FAKE_API, "editor", "aborted", 0.02]]);
		// Finalization was the request's end: no second response, checkpoint or card.
		expect(manager.getEntries().filter(entry => entry.type !== "model_usage")).toHaveLength(entriesBefore);
		expect(session.getSessionStats().cost).toBeCloseTo(0.03, 10);
		// The late attempt was routed like any other: it counts beside the committed one.
		expect(session.getSessionStats().routedModels).toEqual({ "fake/writer": 1, "fake/editor": 1 });

		members.script("editor", { text: "answer two", cost: 0.04 });
		await session.sendUserMessage("different task");
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "answer two" }]);
		expect(session.getSessionStats().cost).toBeCloseTo(0.1, 10);
		expect(session.getSessionStats().routedModels).toEqual({ "fake/writer": 2, "fake/editor": 2 });
		expect(observe.mock.calls.map(([record]) => [record.model, record.costUsd])).toEqual([
			["writer", 0.01],
			["editor", 0.02],
			["writer", 0.03],
			["editor", 0.04],
		]);

		const file = manager.getSessionFile()!;
		await session.dispose();
		sessions.splice(0);
		const reopened = await createMoaSession(fixture, {
			sessionManager: await SessionManager.open(file, sessionDir),
			settings: Settings.isolated(SETTINGS),
		});
		sessions.push(reopened);
		expect(modelUsage(reopened)).toHaveLength(1);
		expect(reopened.getSessionStats().cost).toBeCloseTo(0.1, 10);
		expect(reopened.getSessionStats().routedModels).toEqual({ "fake/writer": 2, "fake/editor": 2 });
	});

	it("writes no usage entry into the replacement conversation when /clear runs before the late usage", async () => {
		const session = await mixtureSession();
		const observe = vi.spyOn(fixture.authStorage.usage, "observe");
		members.script("writer", { text: "draft", cost: 0.01 });
		const release = await abortDuringEditor(session, 0.02);

		expect(await session.resetSessionContext()).toBeDefined();
		release();
		while (observe.mock.calls.length < 2) await Bun.sleep(5);
		await Bun.sleep(10);

		expect(observe.mock.calls.map(([record]) => [record.model, record.costUsd])).toEqual([
			["writer", 0.01],
			["editor", 0.02],
		]);
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toEqual([]);
		expect(session.getSessionStats().cost).toBe(0);
	});

	it("resumes the checkpointed editor on retry, reporting only the new attempt: the abort was committed and the late usage stays out", async () => {
		const session = await mixtureSession();
		members.script("writer", { text: "draft", cost: 0.01 });
		const release = await abortDuringEditor(session, 0.02);
		release();
		while (modelUsage(session).length === 0) await Bun.sleep(5);

		members.script("editor", { text: "final", cost: 0.04 });
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();

		expect(members.calls.map(call => call.model.id)).toEqual(["writer", "editor", "editor"]);
		const outer = lastAssistant(session);
		expect(outer.content).toEqual([{ type: "text", text: "final" }]);
		expect(outer.usage.cost.total).toBeCloseTo(0.04, 10);
		expect(session.getSessionStats().cost).toBeCloseTo(0.07, 10);
	});
});

describe("tool dialect under PI_DIALECT", () => {
	let previous: string | undefined;
	beforeEach(() => {
		previous = Bun.env.PI_DIALECT;
		Bun.env.PI_DIALECT = "glm";
	});
	afterEach(() => {
		if (previous === undefined) delete Bun.env.PI_DIALECT;
		else Bun.env.PI_DIALECT = previous;
	});

	it("keeps a mixture on the native dialect, so the persisted abort is still identified", async () => {
		const session = await mixtureSession();
		members.script("writer", { text: "draft", cost: 0.01 });
		const release = await abortDuringEditor(session, 0.02);
		release();
		const aborted = lastAssistant(session);
		expect(aborted.stopReason).toBe("aborted");
		expect(aborted.responseId).toStartWith("moa:");
		expect(aborted.usage.cost.total).toBeCloseTo(0.01, 10);
	});

	it("still gives a non-mixture model the environment's owned dialect", async () => {
		await ensureFixture();
		const session = await createMoaSession(fixture, { settings: Settings.isolated(SETTINGS) });
		sessions.push(session);
		await session.sendUserMessage("question");
		const call = members.callsTo("other")[0];
		expect(call?.context.tools).toBeUndefined();
		expect((call?.context.systemPrompt ?? []).join("\n")).toContain("<tool_call>");
	});
});

describe("model allow-list", () => {
	it("refuses a run whose member this session's enabledModels excludes, and never calls it", async () => {
		// Registered by an unrestricted session; the restricted session shares the registry's roster.
		await mixtureSession();
		const restricted = await createMoaSession(fixture, {
			settings: Settings.isolated({
				...SETTINGS,
				enabledModels: ["fake/writer", "fake/other", "mixture/draft-then-edit"],
			}),
		});
		sessions.push(restricted);
		await restricted.setModel(mixtureModel());
		await restricted.sendUserMessage("question");
		await restricted.waitForIdle();

		expect(members.calls.map(call => call.model.id)).toEqual([]);
		const outer = lastAssistant(restricted);
		expect(outer.stopReason).toBe("error");
		expect(outer.errorMessage).toContain("member.model.excluded");
		expect(outer.errorMessage).toContain("fake/editor");
	});
});

describe("provider context for members", () => {
	it("delivers more than five operator images to an entry member whose provider allows them", async () => {
		const vision = DRAFT_THEN_EDIT_TOML.replace('model = "fake/writer"', 'model = "openrouter/vision"');
		await ensureFixture(vision);
		fixture.registry.registerProvider("openrouter", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "moa-fake",
			models: [
				{
					id: "vision",
					name: "vision",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 4_000,
				},
			],
		});
		const session = await mixtureSession(vision);
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
		const images: ImageContent[] = Array.from({ length: 7 }, () => ({
			type: "image",
			data: png,
			mimeType: "image/png",
		}));
		await session.prompt("describe these", { images });
		const delivered = members
			.callsTo("vision")[0]!
			.context.messages.flatMap(message =>
				typeof message.content === "string" ? [] : message.content.filter(block => block.type === "image"),
			);
		expect(delivered).toHaveLength(7);
	});

	it("rejects an entry image that exceeds the member's remaining context without calling it", async () => {
		const definition = DRAFT_THEN_EDIT_TOML.replace('model = "fake/writer"', 'model = "vision/tight"');
		await ensureFixture(definition);
		fixture.registry.registerProvider("vision", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "moa-fake",
			models: [
				{
					id: "tight",
					name: "tight",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_300,
					maxTokens: 100,
				},
			],
		});
		const session = await mixtureSession(definition);
		const image: ImageContent = {
			type: "image",
			// Image billing is dimension-based; a 1×1 PNG now fits this window.
			data: Buffer.from(encodeRawPng(new Uint8Array(1024 * 1024 * 3), 1024, 1024, 3)).toString("base64"),
			mimeType: "image/png",
		};
		await session.prompt("describe", { images: [image] });
		expect(lastAssistant(session).errorMessage).toContain("hop.context_exceeded");
		expect(members.callsTo("tight")).toHaveLength(0);
	});

	it("fits only the entry images that the member provider will retain", async () => {
		const definition = DRAFT_THEN_EDIT_TOML.replace('model = "fake/writer"', 'model = "vision/limited"');
		await ensureFixture(definition);
		fixture.registry.registerProvider("vision", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "moa-fake",
			models: [
				{
					id: "limited",
					name: "limited",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 7_000,
					maxTokens: 100,
				},
			],
		});
		const session = await mixtureSession(definition);
		const image: ImageContent = {
			type: "image",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await session.prompt("describe", { images: Array.from({ length: 7 }, () => image) });
		expect(lastAssistant(session).stopReason).toBe("stop");
		const sent = members.callsTo("limited")[0]?.context.messages[0];
		expect(
			sent?.role === "user" && Array.isArray(sent.content)
				? sent.content.filter(block => block.type === "image").length
				: 0,
		).toBe(5);
	});

	it("fits the omission text rather than charging an unreadable entry image", async () => {
		const definition = DRAFT_THEN_EDIT_TOML.replace('model = "fake/writer"', 'model = "vision/tight"');
		await ensureFixture(definition);
		fixture.registry.registerProvider("vision", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "moa-fake",
			models: [
				{
					id: "tight",
					name: "tight",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_300,
					maxTokens: 100,
				},
			],
		});
		const session = await mixtureSession(definition);
		await session.prompt("describe", { images: [{ type: "image", data: "not a png", mimeType: "image/png" }] });
		expect(lastAssistant(session).stopReason).toBe("stop");
		const content = members.callsTo("tight")[0]?.context.messages[0]?.content;
		expect(content).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "text", text: expect.stringContaining("[image omitted:") }),
			]),
		);
	});

	it("gives every member call the session's per-request provider options, as a native model gets them", async () => {
		const settings = Settings.isolated({
			...SETTINGS,
			"providers.kimiApiFormat": "anthropic",
			"providers.openaiWebsockets": "off",
			"thinkingBudgets.medium": 12_345,
		});
		const session = await mixtureSession(DRAFT_THEN_EDIT_TOML, undefined, settings);
		await session.sendUserMessage("question");
		await session.setModel(fixture.registry.find("fake", "other")!);
		await session.sendUserMessage("follow-up");

		const observed = (modelId: string) => {
			const options = members.callsTo(modelId)[0]?.options;
			return [options?.kimiApiFormat, options?.preferWebsockets, options?.thinkingBudgets?.medium];
		};
		expect(members.callsTo("other")[0]?.options).toMatchObject({
			kimiApiFormat: "anthropic",
			thinkingBudgets: { medium: 12_345 },
		});
		expect(observed("writer")).toEqual(observed("other"));
		expect(observed("editor")).toEqual(observed("other"));
	});
});

describe("engine contract through a session host", () => {
	let host: SessionMixtureHost;
	let manager: SessionManager;

	beforeEach(async () => {
		await ensureFixture();
		manager = SessionManager.inMemory(fixture.cwd);
		const workspace = await MixtureWorkspace.retain("engine", {
			cwd: fixture.cwd,
			agentDir: fixture.agentDir,
			registry: fixture.registry,
			settings: Settings.isolated(),
		});
		host = createSessionMixtureHost({
			sessionManager: manager,
			modelRegistry: fixture.registry,
			workspace,
			settings: Settings.isolated(),
			stream: streamSimple,
			prepareContext: async context => context,
			emit: () => {},
			notice: () => {},
		});
	});

	function user(text: string): Message {
		return { role: "user", content: text, timestamp: 0 };
	}

	function stripped(message: AssistantMessage): AssistantMessage {
		return { ...message, responseId: undefined };
	}

	function currentRun(): MixtureRun {
		const run = host.runs.runs()[0];
		if (!run) throw new Error("no mixture run");
		return run;
	}

	async function call(messages: Message[], toolChoice?: ToolChoice): Promise<AssistantMessage> {
		return streamMixture(mixtureModel(), { systemPrompt: ["outer"], messages }, { toolChoice }, host).result();
	}

	it("keeps the live run at hop_ready after aborting during entry-image preparation", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = imageBudget.dropUnreadableContextImages;
		vi.spyOn(imageBudget, "dropUnreadableContextImages").mockImplementation(async (context, model) => {
			reached.resolve();
			await release.promise;
			return original(context, model);
		});
		const controller = new AbortController();
		streamMixture(
			mixtureModel(),
			{
				systemPrompt: ["outer"],
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "describe" },
							{
								type: "image",
								data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
								mimeType: "image/png",
							},
						],
						timestamp: 0,
					},
				],
			},
			{ signal: controller.signal },
			host,
		);
		await reached.promise;
		controller.abort();
		release.resolve();
		await Bun.sleep(20);
		expect(currentRun().status).toBe("checkpoint");
		expect(currentRun().phase).toEqual({ kind: "hop_ready", memberId: "writer" });
		expect(currentRun().hops).toHaveLength(0);
	});

	it("fits omission text instead of images stripped by the member transport", async () => {
		const resolve = host.resolveRun.bind(host);
		vi.spyOn(host, "resolveRun").mockImplementation(name => {
			const resolved = resolve(name);
			if (typeof resolved === "string") return resolved;
			const writer = resolved.members.writer;
			if (writer?.kind !== "model") throw new Error("writer model missing");
			return {
				...resolved,
				members: {
					...resolved.members,
					writer: {
						...writer,
						model: buildModel({
							...writer.model,
							api: "openai-completions",
							compat: { stripImageInput: true },
							contextWindow: 1_300,
							maxTokens: 100,
						}),
					},
				},
			};
		});
		host.stream = (model, context, options) => streamSimple({ ...model, api: FAKE_API }, context, options);
		const image: ImageContent = {
			type: "image",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		const result = await call([{ role: "user", content: [{ type: "text", text: "describe" }, image], timestamp: 0 }]);
		expect(result.stopReason).toBe("stop");
		const sent = members.callsTo("writer")[0]?.context.messages[0];
		expect(userText(sent)).toContain("image omitted");
		expect(
			sent?.role === "user" && Array.isArray(sent.content)
				? sent.content.some(block => block.type === "image")
				: false,
		).toBe(false);
	});

	it.each<[ToolChoice, string]>([
		["required", "toolchoice.unsatisfiable"],
		["any", "toolchoice.unsatisfiable"],
		[{ type: "function", name: "yield" }, "toolchoice.unsatisfiable"],
		[{ type: "function", function: { name: "yield" } }, "toolchoice.unsatisfiable"],
		[{ type: "computer" }, "toolchoice.unsupported"],
	])("ends a tools-off graph with toolChoice %j as %s before any member runs", async (toolChoice, code) => {
		const result = await call([user("go")], toolChoice);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage?.startsWith(code)).toBe(true);
		expect(members.calls).toHaveLength(0);
	});

	it.each<ToolChoice | undefined>([undefined, "auto", "none"])(
		"runs a tools-off graph with toolChoice %j",
		async toolChoice => {
			const result = await call([user("go")], toolChoice);
			expect(result.stopReason).toBe("stop");
			expect(members.calls.map(entry => entry.model.id)).toEqual(["writer", "editor"]);
		},
	);

	it("detects a member's credential switch across its calls, per member, until the conversation resets", async () => {
		let credentialId = 1;
		const rotating: ApiKeyResolver = async () => ({ apiKey: "fake-key", credentialId });
		vi.spyOn(fixture.registry, "resolver").mockReturnValue(rotating);
		const writer = fixture.registry.find("fake", "writer")!;
		const switched: string[] = [];
		const resolve = async (sessionId: string) => {
			const key = host.resolver(writer, sessionId, () => switched.push(sessionId));
			if (typeof key === "function") await key({ lastChance: false, error: undefined });
		};
		await resolve("conv:mix::writer");
		credentialId = 2;
		// A retried call of the same member lands on another credential: that is a switch.
		await resolve("conv:mix::writer");
		// Another member's first call, and a repeat on the same credential, are not.
		await resolve("conv:mix::editor");
		await resolve("conv:mix::writer");
		expect(switched).toEqual(["conv:mix::writer"]);

		host.resetConversation();
		credentialId = 3;
		await resolve("conv:mix::writer");
		expect(switched).toEqual(["conv:mix::writer"]);
	});

	const REQUIRED_CHOICES: ToolChoice[] = ["required", "any", { type: "function", name: "yield" }];

	it.each(REQUIRED_CHOICES)(
		"rejects toolChoice %j on a repeat of a completed request, then still replays for auto",
		async toolChoice => {
			const first = await call([user("Q")], "auto");
			for (const committed of [false, true]) {
				if (committed) host.commitPersisted(first);
				const forced = await call([user("Q")], toolChoice);
				expect(forced.stopReason).toBe("error");
				expect(forced.errorMessage?.startsWith("toolchoice.unsatisfiable")).toBe(true);
			}
			const replay = await call([user("Q")], "auto");
			expect(replay.responseId).toBe(first.responseId);
			expect(members.calls).toHaveLength(2);
		},
	);

	it.each(REQUIRED_CHOICES)(
		"rejects toolChoice %j on a retry of a failed request before any member reruns",
		async toolChoice => {
			members.script("editor", { error: { message: "overloaded", status: 529 } });
			const failed = await call([user("Q")], "auto");
			expect(failed.stopReason).toBe("error");
			const forced = await call([user("Q")], toolChoice);
			expect(forced.errorMessage?.startsWith("toolchoice.unsatisfiable")).toBe(true);
			expect(members.calls).toHaveLength(2);
		},
	);

	it("reports usage from the committed watermark: a response issued before commit reports from the same start", async () => {
		const first = await call([user("one")]);
		expect(first.usage.cost.total).toBeCloseTo(0.02, 10);
		// Not committed: a repeat replays the same response and range without regenerating.
		const replay = await call([user("one")]);
		expect(replay.responseId).toBe(first.responseId);
		expect(replay.usage.cost.total).toBeCloseTo(0.02, 10);
		expect(members.calls).toHaveLength(2);
		host.commitPersisted(first);
		const second = await call([user("one"), first, user("two")]);
		expect(second.usage.cost.total).toBeCloseTo(0.02, 10);
		expect(second.usage.contextTokens).toBeGreaterThan(0);
	});

	it("ends a failed hop with the member's status, and an identical request re-runs only the failed member", async () => {
		const settled: string[] = [];
		host.onSettlement = (_run, settlement) => {
			settled.push(`${settlement.model}:${settlement.usage.cost.total}`);
		};
		members.script("writer", { text: "draft", cost: 0.01 });
		members.script("editor", { error: { message: "overloaded", status: 529 }, cost: 0.004 });
		const failed = await call([user("q")]);
		expect(failed.stopReason).toBe("error");
		expect(failed.errorStatus).toBe(529);
		expect(failed.errorMessage).toBe("overloaded");
		expect(failed.content).toEqual([]);

		// Uncommitted, so the retry's response reports from the same watermark as the failed one.
		members.script("editor", { text: "edited", cost: 0.02 });
		const retried = await call([user("q")]);
		expect(retried.stopReason).toBe("stop");
		expect(retried.content).toEqual([{ type: "text", text: "edited" }]);
		expect(members.callsTo("writer")).toHaveLength(1);
		expect(members.callsTo("editor")).toHaveLength(2);
		expect(retried.usage.cost.total).toBeCloseTo(0.034, 10);
		expect(retried.usageBreakdown?.map(entry => `${entry.provider}/${entry.model}`)).toEqual([
			"fake/writer",
			"fake/editor",
			"fake/editor",
		]);
		expect(settled).toEqual(["writer:0.01", "editor:0.004", "editor:0.02"]);
	});

	it("anchors successive operator prompts by responseId, the committed cursor, the newest text, or not at all", async () => {
		const writerRequest = () => envelopeRequest(members.callsTo("writer").at(-1)?.context.messages[0]);
		const r1 = await call([user("one")]);
		host.commitPersisted(r1);

		const byId = [user("one"), r1, user("two")];
		expect(findAnchor(currentRun(), byId)).toEqual({ index: 1, kind: "responseId" });
		const r2 = await call(byId);
		host.commitPersisted(r2);
		expect(writerRequest()).toBe("two");

		// Response ids stripped by the wire: the committed cursor still matches the prefix.
		const byCursor = [user("one"), stripped(r1), user("two"), stripped(r2), user("three")];
		expect(findAnchor(currentRun(), byCursor)).toEqual({ index: 2, kind: "cursor" });
		const r3 = await call(byCursor);
		host.commitPersisted(r3);
		expect(writerRequest()).toBe("three");

		// History rewritten before the cursor: the newest response's text anchors.
		const byText = [
			user("one, edited"),
			stripped(r1),
			user("two"),
			stripped(r2),
			user("three"),
			stripped(r3),
			user("four"),
		];
		expect(findAnchor(currentRun(), byText)).toEqual({ index: 5, kind: "text" });
		const r4 = await call(byText);
		host.commitPersisted(r4);
		expect(writerRequest()).toBe("four");

		// Nothing matches: the whole list is the tail, and its user messages fold into the prompt.
		const unanchored = [user("unrelated"), user("five")];
		expect(findAnchor(currentRun(), unanchored)).toEqual({ index: -1, kind: "none" });
		const r5 = await call(unanchored);
		host.commitPersisted(r5);
		expect(writerRequest()).toBe("unrelated\n\nfive");

		// An assistant message the run never produced does not restart the prompt: every
		// operator message in an unanchored tail folds in order.
		const foreign: AssistantMessage = { ...stripped(r4), content: [{ type: "text", text: "from elsewhere" }] };
		const withAssistant = [user("six"), foreign, user("seven")];
		expect(findAnchor(currentRun(), withAssistant)).toEqual({ index: -1, kind: "none" });
		await call(withAssistant);
		expect(writerRequest()).toBe("six\n\nseven");
	});

	it("gives a follow-up run the operator-facing conversation before its prompt", async () => {
		const first = await call([user("one")]);
		host.commitPersisted(first);
		await call([user("one"), first, user("two")]);
		const envelope = userText(members.callsTo("writer")[1]?.context.messages[0]);
		expect(envelopeRequest(members.callsTo("writer")[1]?.context.messages[0])).toBe("two");
		expect(envelope).toContain("User: one");
		expect(envelope).toContain("Assistant: editor reply");
	});
});

describe("hop fitting", () => {
	const SYSTEM = ["Tighten the draft."];
	// Varied words: a repeated phrase would trip the member stream's loop detector.
	const LONG = Array.from({ length: 3_000 }, (_, index) => `word${index}`).join(" ");
	const PARTS: HopParts = { output: LONG, input: LONG, reasoning: LONG, conversation: LONG };
	const RESERVE = 100;

	it("keeps the longest fitting suffix while counting each exchange at most once", () => {
		const messages = Array.from({ length: 800 }, (_, index) => ({
			role: "user" as const,
			content: `turn ${index}`,
			timestamp: 0,
		}));
		let counted = 0;
		const tokenizer = {
			countMessage: () => {
				counted++;
				return 1;
			},
		};
		expect(fittingHistoryStart(messages, 120, tokenizer)).toBe(680);
		expect(counted).toBe(122);
		counted = 0;
		expect(fittingHistoryStart(messages, Infinity, tokenizer)).toBe(0);
		expect(counted).toBe(0);
	});

	function assemble(parts: HopParts): string {
		return [
			"You are the editor.",
			parts.output ? `<output>\n${parts.output}\n</output>` : "",
			parts.input ? `<input>\n${parts.input}\n</input>` : "",
			parts.reasoning ? `<reasoning>\n${parts.reasoning}\n</reasoning>` : "",
			parts.conversation ? `<conversation>\n${parts.conversation}\n</conversation>` : "",
		].join("\n");
	}

	async function target(extra: number) {
		await ensureFixture();
		const base = fixture.registry.find("fake", "editor")!;
		const tokenizer = new Tokenizer(base);
		const fixed = tokenizer.countTokens([...SYSTEM, assemble({})]);
		return { model: { ...base, contextWindow: RESERVE + fixed + extra }, tokenizer, fixed };
	}

	it.each([0, 3, 12, 40])(
		"never assembles more than the window allows with %i tokens left after the frame",
		async extra => {
			const { model, tokenizer, fixed } = await target(extra);
			const fitted = fitHopRequest({
				target: model,
				maxTokens: RESERVE,
				systemPrompt: SYSTEM,
				assemble,
				parts: PARTS,
				hopMessages: [],
				partBudgetTokens: 4_000,
			});
			if (!fitted.ok) throw new Error(`expected a fit, needed ${fitted.neededTokens}`);
			expect(tokenizer.countTokens([...SYSTEM, fitted.envelope])).toBeLessThanOrEqual(fixed + extra);
			expect(fitted.envelope).toBe(assemble(fitted.parts));
		},
	);

	it("refuses the hop, reporting the frame's need, when the frame alone does not fit", async () => {
		const { model, fixed } = await target(-1);
		const fitted = fitHopRequest({
			target: model,
			maxTokens: RESERVE,
			systemPrompt: SYSTEM,
			assemble,
			parts: PARTS,
			hopMessages: [],
			partBudgetTokens: 4_000,
		});
		expect(fitted).toEqual({ ok: false, neededTokens: fixed, availableTokens: fixed - 1 });
	});

	it.each([0, 1, 5, 9, 50])("truncates within a budget of %i tokens, omitting what cannot fit", async budget => {
		const tokenizer = new Tokenizer((await target(0)).model);
		const truncated = truncateToTokens(LONG, budget, tokenizer);
		expect(tokenizer.countTokens(truncated)).toBeLessThanOrEqual(budget);
		if (truncated) expect(truncated).toContain("[… truncated");
	});

	it.each(["🛸", "e\u0301", "👩🏽‍🚀", "🇩🇪"])("keeps whole graphemes when truncating %s", grapheme => {
		const tokenizer = new Tokenizer();
		const text = `HEAD ${grapheme.repeat(10_000)} TAIL`;
		for (const budget of [127, 8000]) {
			const truncated = truncateToTokens(text, budget, tokenizer);
			expect(truncated.isWellFormed()).toBe(true);
			expect(tokenizer.countTokens(truncated)).toBeLessThanOrEqual(budget);
			if (tokenizer.countTokens(text) <= budget) {
				expect(truncated).toBe(text);
				continue;
			}
			const [head, marker, tail] = truncated.split("\n");
			expect(head).toStartWith("HEAD ");
			expect(tail).toEndWith(" TAIL");
			expect(marker).toContain("truncated");
			const headBody = head!.slice(5);
			const tailBody = tail!.slice(0, -5);
			expect(headBody).toBe(grapheme.repeat(Math.floor(headBody.length / grapheme.length)));
			expect(tailBody).toBe(grapheme.repeat(Math.floor(tailBody.length / grapheme.length)));
		}
	});

	it("hands a tight editor a request that fits its window, with the draft truncated", async () => {
		const tight = DRAFT_THEN_EDIT_TOML.replace('model = "fake/editor"', 'model = "tight/editor"');
		await ensureFixture(tight);
		fixture.registry.registerProvider("tight", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "moa-fake",
			models: [
				{
					id: "editor",
					name: "editor",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 700,
					maxTokens: 100,
				},
			],
		});
		const session = await mixtureSession(tight);
		members.script("writer", { text: LONG });
		await session.sendUserMessage("go");
		const call = members.calls.find(entry => entry.model.provider === "tight")!;
		const tokenizer = new Tokenizer(call.model);
		const sent = tokenizer.countTokens([...(call.context.systemPrompt ?? []), userText(call.context.messages[0])]);
		expect(sent).toBeLessThanOrEqual(600);
		expect(userText(call.context.messages[0])).toContain("[… truncated");
		expect(lastAssistant(session).stopReason).toBe("stop");
	});
});

/** Two agents on the same model and prompt, then a plain model: only identity can keep them apart. */
const AGENTS_TOML = `
[[mixtures]]
name = "remembering"
entry = "memory"

[[mixtures.members]]
id = "memory"
kind = "agent"
model = "fake/writer"
system_prompt = "Keep track."
tools = false

[[mixtures.members]]
id = "scribe"
kind = "agent"
model = "fake/writer"
system_prompt = "Keep track."
tools = false

[[mixtures.members]]
id = "plain"
model = "fake/editor"
system_prompt = "Answer."
tools = false

[[mixtures.edges]]
from = "memory"
to = "scribe"
x = { output = true }

[[mixtures.edges]]
from = "scribe"
to = "plain"
x = { output = true }
`;

describe("agent members", () => {
	/** What a member was sent, as `role: text` per message. */
	function sent(call: { context: { messages: Message[] } }): string[] {
		return call.context.messages.map(message =>
			message.role === "assistant"
				? `assistant: ${message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("")}`
				: `${message.role}: ${envelopeRequest(message) || userText(message)}`,
		);
	}

	it("sends each agent its own earlier exchanges on the next turn, and a model none", async () => {
		const session = await mixtureSession(AGENTS_TOML, undefined, undefined, "remembering");
		members.script("writer", { text: "memory one" }, { text: "scribe one" });
		await session.sendUserMessage("first");
		members.script("writer", { text: "memory two" }, { text: "scribe two" });
		await session.sendUserMessage("second");

		const [memoryFirst, scribeFirst, memorySecond, scribeSecond] = members.callsTo("writer");
		expect(sent(memoryFirst!)).toEqual(["user: first"]);
		expect(sent(scribeFirst!)).toEqual(["user: first"]);
		expect(sent(memorySecond!)).toEqual(["user: first", "assistant: memory one", "user: second"]);
		expect(sent(scribeSecond!)).toEqual(["user: first", "assistant: scribe one", "user: second"]);
		// The handoff is the only thing of memory's that scribe ever holds: its retained request names memory's output.
		expect(userText(scribeSecond!.context.messages[0])).toContain("memory one");
		expect(userText(memorySecond!.context.messages[0])).not.toContain("scribe one");
		// Its own history replaces the operator-facing one after the first turn.
		expect(userText(memorySecond!.context.messages[2])).not.toContain("<conversation>");
		for (const call of members.callsTo("editor")) expect(call.context.messages).toHaveLength(1);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "editor reply" }]);
	});

	it("forgets a failed attempt and the whole context when the conversation is cleared", async () => {
		const session = await mixtureSession(AGENTS_TOML, undefined, undefined, "remembering");
		members.script("writer", { error: { message: "503 Service Unavailable", status: 503 } });
		members.script("writer", { text: "memory one" }, { text: "scribe one" });
		await session.sendUserMessage("first");
		// The retry of the failed entry hop starts as empty as the attempt it repeats.
		expect(members.callsTo("writer").map(call => call.context.messages.length)).toEqual([1, 1, 1]);
		expect([...session.mixtureAgentContexts("remembering")!].map(([id, held]) => [id, held.messages.length])).toEqual(
			[
				["memory", 2],
				["scribe", 2],
			],
		);

		expect(await session.resetSessionContext()).toBeDefined();
		expect(session.mixtureAgentContexts("remembering")).toBeUndefined();
		await session.sendUserMessage("again");
		expect(sent(members.callsTo("writer")[3]!)).toEqual(["user: again"]);
	});

	it("lets go of its oldest exchanges instead of failing when they no longer fit the model", async () => {
		const tight = AGENTS_TOML.replace('model = "fake/writer"', 'model = "tight/memory"');
		await ensureFixture(tight);
		fixture.registry.registerProvider("tight", {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "k",
			api: "moa-fake",
			models: [
				{
					id: "memory",
					name: "memory",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 700,
					maxTokens: 100,
				},
			],
		});
		const session = await mixtureSession(tight, undefined, undefined, "remembering");
		const long = Array.from({ length: 260 }, (_, index) => `item${index}`).join(" ");
		members.script("memory", { text: long }, { text: long });
		await session.sendUserMessage("one");
		await session.sendUserMessage("two");
		const held = session.mixtureAgentContexts("remembering")!.get("memory")!;
		const before = structuredClone(held);
		// Even discarding all history cannot accommodate this request. Fitting it must
		// leave the last successful exchange available for a later, smaller turn.
		await session.sendUserMessage(Array.from({ length: 2000 }, (_, i) => `token${i}`).join(" "));
		expect(lastAssistant(session).stopReason).toBe("error");
		expect(held).toEqual(before);
		members.script("memory", { error: { message: "provider refused request", status: 400 } });
		await session.sendUserMessage("provider failure");
		const rejected = members.callsTo("memory")[2]!;
		expect(rejected.context.messages.length).toBeLessThan(before.messages.length + 1);
		expect(lastAssistant(session).stopReason).toBe("error");
		expect(held).toEqual(before);
		members.script("memory", { text: "third" });
		await session.sendUserMessage("three");

		const third = members.callsTo("memory")[3]!;
		expect(sent(third).at(-1)).toBe("user: three");
		expect(third.context.messages.length).toBeLessThan(5);
		expect(session.mixtureAgentContexts("remembering")!.get("memory")!.dropped).toBeGreaterThan(0);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});
});
