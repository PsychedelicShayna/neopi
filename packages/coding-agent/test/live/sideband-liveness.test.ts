/**
 * Live server-event delivery across the call's two channels: the sideband WebSocket and the native
 * peer's `oai-events` data channel. One channel receives, chosen by heartbeat evidence alone. A
 * sideband that stays OPEN but delivers nothing (a half-open TCP connection) must not leave the call
 * deaf, a sideband that answers its heartbeat is never abandoned, and every switch is reported.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStorage, OAuthAccess } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveTranscript } from "@oh-my-pi/pi-coding-agent/neolive/controller";
import {
	buildSessionContextAppend,
	type LiveClientMessage,
	type LiveServerEvent,
} from "@oh-my-pi/pi-coding-agent/neolive/protocol";
import * as neoproxy from "@oh-my-pi/pi-coding-agent/live/neoproxy";
import {
	type LiveDeliveryNotice,
	LiveTransport,
	type LiveTransportOptions,
} from "@oh-my-pi/pi-coding-agent/neolive/transport";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as natives from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "../helpers/fetch-mock";

const ENDPOINT = "http://127.0.0.1:9/v1";
const SOCKET_OPEN = 1;
const SOCKET_CLOSED = 3;

/** Stand-in for the native media peer: the test drives its data channel and output levels. */
class FakePeer {
	static instances: FakePeer[] = [];
	readonly #onEvent: (error: Error | null, payload: string) => void;
	readonly #onLevel: (error: Error | null, levels: { input: number; output: number }) => void;
	/** Client events sent over the data channel. */
	readonly sent: LiveClientMessage[] = [];
	rejectSends = false;

	constructor(
		onEvent: (error: Error | null, payload: string) => void,
		onLevel: (error: Error | null, levels: { input: number; output: number }) => void,
	) {
		this.#onEvent = onEvent;
		this.#onLevel = onLevel;
		FakePeer.instances.push(this);
	}

	async createOffer(): Promise<string> {
		return "v=0 offer";
	}
	async acceptAnswer(): Promise<void> {}
	async waitForOpen(): Promise<void> {}
	playbackQueueStats(): { queuedMs: number; droppedMs: number } {
		return { queuedMs: 0, droppedMs: 0 };
	}
	pushAudio(): boolean {
		return true;
	}
	setMuted(): void {}
	setOutputSuppressed(): void {}
	async close(): Promise<void> {}
	async sendEvent(payload: string): Promise<void> {
		if (this.rejectSends) throw new Error("data channel closed");
		this.sent.push(JSON.parse(payload));
	}

	/** One `oai-events` data-channel payload. */
	emit(event: object): void {
		this.#onEvent(null, JSON.stringify(event));
	}

	/** One speaker output-level window. */
	level(level: number): void {
		this.#onLevel(null, { input: 0, output: level });
	}
}

/**
 * Stand-in for the sideband WebSocket. Once {@link stall}ed it behaves like a half-open TCP
 * connection: it still reports OPEN, but delivers nothing and swallows sends and pings.
 */
class FakeSideband {
	static instances: FakeSideband[] = [];
	/** New connections fail before opening. */
	static refuse = false;
	/** New connections never finish their handshake. */
	static hang = false;
	/** New connections belong to a server that never answers pings. */
	static ignoresPings = false;
	/** New connections leave this many first pings unanswered. */
	static missFirstPings = 0;
	readyState = 0;
	binaryType = "arraybuffer";
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	readonly sent: LiveClientMessage[] = [];
	pings = 0;
	readonly answersPings = !FakeSideband.ignoresPings;
	terminated = false;
	#alive = true;
	#pingsToMiss = FakeSideband.missFirstPings;
	readonly #pongListeners: Array<(event: { data: unknown }) => void> = [];

	constructor() {
		FakeSideband.instances.push(this);
		if (FakeSideband.hang) return;
		queueMicrotask(() => {
			if (this.readyState === SOCKET_CLOSED) return;
			if (FakeSideband.refuse) {
				this.readyState = SOCKET_CLOSED;
				this.onclose?.({ code: 1006, reason: "" });
				return;
			}
			this.readyState = SOCKET_OPEN;
			this.onopen?.();
		});
	}

	addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
		if (type === "pong") this.#pongListeners.push(listener);
	}
	send(data: string): void {
		if (this.#alive) this.sent.push(JSON.parse(data));
	}
	/** A solicited pong echoes the ping's payload (RFC 6455). */
	ping(data = ""): void {
		this.pings += 1;
		if (!this.#alive || !this.answersPings) return;
		if (this.#pingsToMiss > 0) {
			this.#pingsToMiss -= 1;
			return;
		}
		queueMicrotask(() => this.pong(data));
	}
	/** A pong frame; sent on its own, it is unsolicited. */
	pong(data = ""): void {
		for (const listener of this.#pongListeners) listener({ data: Buffer.from(data) });
	}
	close(code = 1000, reason = ""): void {
		if (this.readyState === SOCKET_CLOSED) return;
		this.readyState = SOCKET_CLOSED;
		queueMicrotask(() => this.onclose?.({ code, reason }));
	}
	terminate(): void {
		this.terminated = true;
		this.close(1006);
	}

	/** One server event on this sideband. */
	emit(event: object): void {
		if (this.#alive) this.onmessage?.({ data: JSON.stringify(event) });
	}

	stall(): void {
		this.#alive = false;
	}
}

/** Route the transport's native peer, sideband WebSocket and signaling request to fakes. */
function installFakes(): void {
	vi.spyOn(natives, "LiveWebRtcPeer").mockImplementation(function (
		onEvent: (error: Error | null, payload: string) => void,
		onLevel: (error: Error | null, levels: { input: number; output: number }) => void,
	) {
		return new FakePeer(onEvent, onLevel);
	} as never);
	vi.spyOn(globalThis, "WebSocket").mockImplementation(function () {
		return new FakeSideband();
	} as never);
	Object.assign(globalThis.WebSocket, { CONNECTING: 0, OPEN: SOCKET_OPEN, CLOSING: 2, CLOSED: SOCKET_CLOSED });
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(
			() => new Response("v=0 answer", { status: 201, headers: { Location: "/v1/realtime/calls/rtc_fake" } }),
		),
	);
}

/** Drain the promise chains a delivered event starts (socket opens, delegation dispatch). */
async function settle(rounds = 32): Promise<void> {
	for (let round = 0; round < rounds; round += 1) await Promise.resolve();
}

/** Advance fake time in steps, letting socket callbacks run between them. */
async function elapse(ms: number, step = 500): Promise<void> {
	for (let passed = 0; passed < ms; passed += step) {
		vi.advanceTimersByTime(Math.min(step, ms - passed));
		await settle();
	}
}

/** The voice model speaks for `ms` in ~50 ms output windows; `during` runs once per window. */
async function speak(peer: FakePeer, ms: number, during?: (elapsed: number) => void): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 50) {
		vi.advanceTimersByTime(50);
		peer.level(0.5);
		during?.(elapsed);
		await settle(4);
	}
}

/** Which server the call reaches; the sideband's heartbeat policy depends on it. */
type Route = "codex" | "neoproxy" | "custom";

/** Transport options that route a call: a Codex login, a scoped NeoProxy key, or `live.endpoint`. */
function routeOptions(route: Route): Pick<LiveTransportOptions, "authStorage" | "endpoint" | "modelRegistry"> {
	if (route === "custom") return { authStorage: {} as AuthStorage, endpoint: { baseUrl: ENDPOINT } };
	if (route === "codex") {
		const access = { accessToken: "codex-token" } as OAuthAccess;
		return { authStorage: { oauth: { access: async () => access } } as unknown as AuthStorage, endpoint: undefined };
	}
	vi.spyOn(neoproxy, "resolveNeoProxyLiveEndpoint").mockResolvedValue({
		baseUrl: ENDPOINT,
		apiKey: "proxy-key",
		fetch: (input, init) => globalThis.fetch(input, init),
	});
	return {
		authStorage: { oauth: { access: async () => undefined } } as unknown as AuthStorage,
		endpoint: undefined,
		modelRegistry: { modelsConfigPath: () => "models.yml" },
	};
}

async function connectedTransport(options: { sdpOffer?: string; route?: Route } = {}) {
	installFakes();
	const events: LiveServerEvent[] = [];
	const notices: LiveDeliveryNotice[] = [];
	const transport = new LiveTransport({
		...routeOptions(options.route ?? "codex"),
		sessionId: "live-sideband-test",
		instructions: "Be brief.",
		voice: "marin",
		model: "gpt-realtime",
		sdpOffer: options.sdpOffer,
		callbacks: {
			onEvent: event => events.push(event),
			onOutputLevel() {},
			onDeliveryNotice: notice => notices.push(notice),
		},
	});
	await transport.connect();
	await settle();
	return { transport, events, notices, peer: FakePeer.instances[0], sideband: FakeSideband.instances[0]! };
}

function liveHarness(options: { sdpOffer?: string; route?: Route } = {}) {
	const transcripts: Array<LiveTranscript | undefined> = [];
	const speech: string[] = [];
	const deliveries: string[] = [];
	const notices: LiveDeliveryNotice[] = [];
	const terminal: Array<Error | undefined> = [];
	const artifactDir = mkdtempSync(join(tmpdir(), "live-sideband-"));
	const session = {
		agent: { peekFollowUpQueue: () => [], followUp() {}, clearFollowUpQueue() {} },
		modelRegistry: { authStorage: {} },
		settings: Settings.isolated(),
		sessionId: "live-sideband-test",
		sessionManager: {
			getCwd: () => process.cwd(),
			allocateArtifactPath: async () => ({ id: "t", path: join(artifactDir, "t.live-transcript.log") }),
		},
		subscribe: () => () => {},
		isStreaming: false,
		isBashRunning: false,
		isEvalRunning: false,
		abort: async () => {},
		sendCustomMessageWithReceipt(message: { content: string }) {
			deliveries.push(message.content);
			return { accepted: Promise.resolve(), completed: new Promise<boolean>(() => {}), cancel: () => false };
		},
	} as unknown as AgentSession;
	const controller = new LiveSessionController({
		session,
		callbacks: {
			onPhase() {},
			onLevels() {},
			onTranscript: transcript => transcripts.push(transcript),
			onTerminal: error => terminal.push(error),
			onUserSpeech: ({ text, final }) => {
				if (final) speech.push(text);
			},
			onDeliveryNotice: notice => notices.push(notice),
		},
		extractAssistantText: () => "",
		createTransport: transportOptions =>
			new LiveTransport({ ...transportOptions, ...routeOptions(options.route ?? "codex") }),
		createRecorder: () => ({ stop() {} }),
		sdpOffer: options.sdpOffer,
	});
	return { controller, transcripts, speech, deliveries, notices, terminal };
}

/** Session-level context with no channel: what the voice model speaks. */
function spokenNotices(sent: LiveClientMessage[]): string[] {
	return sent.flatMap(message =>
		message.type === "session.context.append" && message.channel === undefined
			? [message.content.map(part => part.text).join("")]
			: [],
	);
}

const REQUEST = "Run the focused live suites and report back.";
const userDelta = { type: "input_transcript.added", item: { text: REQUEST } };
const userDone = { type: "turn.done", turn: { role: "user", transcript: REQUEST } };
const delegation = {
	type: "delegation.created",
	item: { type: "delegation", target: "client", id: "dlg-stalled", content: [] },
};
const said = (text: string) => ({ type: "output_transcript.added", item: { text } });

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	FakePeer.instances = [];
	FakeSideband.instances = [];
	FakeSideband.refuse = false;
	FakeSideband.hang = false;
	FakeSideband.ignoresPings = false;
	FakeSideband.missFirstPings = 0;
});

describe("live calls whose sideband goes half-open", () => {
	test("the data channel delivers transcripts and delegations once the sideband cannot come back", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			FakeSideband.instances[0]!.stall();
			FakeSideband.refuse = true;
			// Heartbeat at 15 s, unanswered by 25 s; three refused reconnects.
			await elapse(27_000);
			for (const event of [userDelta, userDone, delegation]) peer.emit(event);
			await settle();
			expect(h.speech).toEqual([REQUEST]);
			expect(h.deliveries.join("\n")).toContain(REQUEST);
			expect(h.notices.map(notice => notice.kind)).toEqual(["gap", "failed", "restored"]);
			// The voice model hears about the gap over the data channel, which now carries sends.
			expect(spokenNotices(peer.sent).join("\n")).toContain(
				"ask them to check whether the agent picked it up before you delegate it again",
			);
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	test("reconnects a sideband that misses a heartbeat it answered before, and reports the gap", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const lastFrame = Date.now();
		call.sideband.stall();
		await elapse(24_500);
		expect(FakeSideband.instances).toHaveLength(1);
		await elapse(1_000);
		expect(call.sideband.terminated).toBe(true);
		const replacement = FakeSideband.instances[1]!;
		expect(call.notices).toEqual([{ kind: "gap", since: lastFrame }]);

		replacement.emit(userDelta);
		const reply = buildSessionContextAppend("The suites passed.");
		await call.transport.send(reply);
		expect(call.events).toEqual([userDelta] as LiveServerEvent[]);
		expect(replacement.sent).toEqual([reply]);
		await call.transport.close();
	});

	test("checks the sideband early when the voice model is audible while the sideband is quiet", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		call.sideband.stall();
		await elapse(3_000);
		call.peer!.level(0.5);
		expect(call.sideband.pings).toBe(2);
		await elapse(10_000);
		expect(FakeSideband.instances).toHaveLength(2);
		await call.transport.close();
	});

	test("nothing from the data channel interleaves with a reconnected sideband's events", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		call.sideband.close(1006);
		await settle();
		const replacement = FakeSideband.instances[1]!;
		replacement.emit(delegation);
		for (const event of [userDelta, userDone, delegation]) call.peer!.emit(event);
		expect(call.events).toEqual([delegation] as LiveServerEvent[]);
		expect(call.notices.map(notice => notice.kind)).toEqual(["gap"]);
		await call.transport.close();
	});
});

describe("events in flight when a direct Codex call switches channels", () => {
	test("a delayed copy of an accepted request can reappear in the next handoff (accepted risk)", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const sideband = FakeSideband.instances[0]!;
			for (const event of [userDelta, userDone, delegation]) sideband.emit(event);
			await settle();
			expect(h.deliveries).toHaveLength(1);
			FakeSideband.refuse = true;
			sideband.close(1006);
			await elapse(2_000);
			// The data channel's copies were still in flight; with no cut point, they arrive after the switch.
			const peer = FakePeer.instances[0]!;
			for (const event of [userDelta, userDone, delegation]) peer.emit(event);
			await settle();
			// The delegation carries an id, so it is never dispatched twice.
			expect(h.deliveries).toHaveLength(1);
			expect(h.notices.map(notice => notice.kind)).toEqual(["gap", "failed", "restored"]);

			// Accepted risk: the copied operator turn has no identity, so the next handoff carries it again.
			const next = "Now open the pull request.";
			peer.emit({ type: "input_transcript.added", item: { text: next } });
			peer.emit({ type: "turn.done", turn: { role: "user", transcript: next } });
			peer.emit({ ...delegation, item: { ...delegation.item, id: "dlg-next" } });
			await settle();
			expect(h.deliveries).toHaveLength(2);
			expect(h.deliveries[1]).toContain(next);
			expect(h.deliveries[1]).toContain(REQUEST);
		} finally {
			await h.controller.stop();
		}
	});
});

describe("live sideband heartbeat", () => {
	test("a heartbeat-answering sideband stays the receiver whatever the data channel carries", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport();
		const peer = call.peer!;
		const yes = said(" yes");
		call.sideband.emit(yes);
		await elapse(500);
		peer.emit(yes);
		peer.emit(userDelta);
		// Audible output, delayed data copies and a minute of heartbeats.
		for (let second = 0; second < 60; second += 1) {
			peer.level(0.5);
			peer.emit(said(`data ${second}`));
			await elapse(1_000);
		}
		call.sideband.emit(userDone);
		expect(call.events).toEqual([yes, userDone] as LiveServerEvent[]);
		expect(call.notices).toEqual([]);
		expect(FakeSideband.instances).toHaveLength(1);
		const reply = buildSessionContextAppend("ok");
		await call.transport.send(reply);
		expect(call.sideband.sent.at(-1)).toEqual(reply);
		expect(peer.sent).toEqual([]);
		await call.transport.close();
	});

	test("direct Codex keeps a sideband that has never answered a heartbeat", async () => {
		vi.useFakeTimers();
		FakeSideband.ignoresPings = true;
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport();
		await elapse(60_000, 5_000);
		call.peer!.emit(said("data"));
		call.sideband.emit(userDelta);
		const reply = buildSessionContextAppend("ok");
		await call.transport.send(reply);
		expect(call.sideband.terminated).toBe(false);
		expect(call.events).toEqual([userDelta] as LiveServerEvent[]);
		expect(call.sideband.sent).toEqual([reply]);
		expect(call.notices).toEqual([]);
		expect(info.mock.calls.filter(([message]) => message.includes("liveness unavailable"))).toEqual([
			[
				"Live sideband heartbeat unanswered; liveness unavailable on this route",
				{ route: "codex", note: "provisional: a later answer is logged and enables recovery on direct Codex" },
			],
		]);
		await call.transport.close();
	});

	test("a caller-owned call keeps a sideband that never answers pings, since nothing else can carry it", async () => {
		vi.useFakeTimers();
		FakeSideband.ignoresPings = true;
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		await elapse(60_000, 5_000);
		call.sideband.emit(userDelta);
		expect(call.sideband.terminated).toBe(false);
		expect(call.events).toEqual([userDelta] as LiveServerEvent[]);
		await call.transport.close();
	});

	test("reports an error when a caller-owned call's sideband is lost and cannot reconnect", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport({ sdpOffer: "v=0 offer" });
		FakeSideband.refuse = true;
		call.sideband.close(1006);
		const outcome = call.transport.send(buildSessionContextAppend("unheard")).then(
			() => undefined,
			(error: Error) => error.message,
		);
		await elapse(2_000);
		expect(await outcome).toContain("not connected");
		const failure = call.events.at(-1);
		expect(failure?.type).toBe("error");
		expect(failure?.type === "error" && failure.message).toContain("could not reconnect");
		await call.transport.close();
	});
});

describe("canary logs", () => {
	test("logs an answered first heartbeat once per call, with the route and round trip", async () => {
		vi.useFakeTimers();
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport();
		await elapse(45_000);
		const heartbeats = info.mock.calls.filter(([message]) => message.startsWith("Live sideband heartbeat"));
		expect(heartbeats).toEqual([["Live sideband heartbeat answered", { route: "codex", rttMs: 0 }]]);
		await call.transport.close();
	});

	test("marks a NeoProxy heartbeat as covering one hop", async () => {
		vi.useFakeTimers();
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport({ route: "neoproxy" });
		expect(info).toHaveBeenCalledWith("Live sideband heartbeat answered", {
			route: "neoproxy",
			rttMs: 0,
			scope: "one hop: NeoPi to NeoProxy, not NeoProxy to Codex",
		});
		await call.transport.close();
	});

	test("logs a reconnect and a failover with their reasons", async () => {
		vi.useFakeTimers();
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport();
		call.sideband.close(1006);
		await settle();
		expect(info).toHaveBeenCalledWith("Live sideband lost; reconnecting", {
			route: "codex",
			reason: "closed (1006)",
		});
		expect(info).toHaveBeenCalledWith("Live sideband reconnected", { route: "codex", reason: "closed (1006)" });
		FakeSideband.refuse = true;
		FakeSideband.instances[1]!.close(1011);
		await elapse(2_000);
		expect(info).toHaveBeenCalledWith(
			"Live events and sends now use the data channel",
			expect.objectContaining({ route: "codex", reason: expect.stringContaining("could not reconnect") }),
		);
		await call.transport.close();
	});
});

describe("heartbeat correlation", () => {
	test("a later answered heartbeat is logged after a first timeout, and enables Codex recovery", async () => {
		vi.useFakeTimers();
		FakeSideband.missFirstPings = 1;
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport();
		await elapse(16_000);
		const heartbeats = info.mock.calls.filter(([message]) => message.startsWith("Live sideband heartbeat"));
		expect(heartbeats.map(([message]) => message)).toEqual([
			"Live sideband heartbeat unanswered; liveness unavailable on this route",
			"Live sideband heartbeat answered",
		]);
		expect(heartbeats[1]![1]).toEqual(expect.objectContaining({ note: "an earlier heartbeat timed out" }));
		call.sideband.stall();
		await elapse(25_000);
		expect(call.sideband.terminated).toBe(true);
		expect(FakeSideband.instances).toHaveLength(2);
		await call.transport.close();
	});

	test("an unsolicited pong never opts a call into recovery", async () => {
		vi.useFakeTimers();
		FakeSideband.ignoresPings = true;
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport();
		call.sideband.pong();
		call.sideband.pong("npi-heartbeat-999");
		call.sideband.stall();
		await elapse(60_000, 5_000);
		expect(call.sideband.terminated).toBe(false);
		expect(FakeSideband.instances).toHaveLength(1);
		expect(info.mock.calls.some(([message]) => message === "Live sideband heartbeat answered")).toBe(false);
		await call.transport.close();
	});
});

describe("server errors on the data channel", () => {
	for (const route of ["codex", "neoproxy", "custom"] as const) {
		test(`surfaces a data-only error while the ${route} sideband is open`, async () => {
			const call = await connectedTransport({ route });
			call.peer!.emit({ type: "error", error: { message: "quota exhausted" } });
			expect(call.events).toEqual([{ type: "error", message: "quota exhausted" }] as LiveServerEvent[]);
			expect(call.sideband.readyState).toBe(SOCKET_OPEN);
			await call.transport.close();
		});
	}
});

describe("routes without a verified fallback", () => {
	test("an idle custom endpoint that never answers pings keeps its sideband-only events flowing", async () => {
		vi.useFakeTimers();
		FakeSideband.ignoresPings = true;
		const call = await connectedTransport({ route: "custom" });
		await elapse(60_000, 5_000);
		for (const event of [userDelta, userDone, delegation]) call.sideband.emit(event);
		const reply = buildSessionContextAppend("ok");
		await call.transport.send(reply);
		expect(call.sideband.terminated).toBe(false);
		expect(call.events).toEqual([userDelta, userDone, delegation] as LiveServerEvent[]);
		expect(call.sideband.sent.at(-1)).toEqual(reply);
		expect(call.peer!.sent).toEqual([]);
		await call.transport.close();
	});

	test("a custom endpoint's missed heartbeat is logged, not acted on", async () => {
		vi.useFakeTimers();
		const info = vi.spyOn(logger, "info");
		const call = await connectedTransport({ route: "custom" });
		call.sideband.stall();
		await elapse(60_000, 5_000);
		expect(call.sideband.terminated).toBe(false);
		expect(FakeSideband.instances).toHaveLength(1);
		expect(info).toHaveBeenCalledWith("Live sideband missed a heartbeat; not acted on for this route", {
			route: "custom",
		});
		await call.transport.close();
	});

	test("a proxied call never terminates its sideband on a missed ping", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport({ route: "neoproxy" });
		call.sideband.stall();
		await elapse(60_000, 5_000);
		call.peer!.emit(userDelta);
		expect(call.sideband.terminated).toBe(false);
		expect(FakeSideband.instances).toHaveLength(1);
		expect(call.notices).toEqual([]);
		expect(call.events).toEqual([]);
		await call.transport.close();
	});

	test("a proxied call whose sideband closes ends as before, without reconnecting", async () => {
		vi.useFakeTimers();
		const call = await connectedTransport({ route: "neoproxy" });
		call.sideband.close(1006);
		await settle();
		expect(FakeSideband.instances).toHaveLength(1);
		const failure = call.events.at(-1);
		expect(failure?.type === "error" && failure.message).toContain("sideband closed (1006)");
		await call.transport.close();
	});
});

describe("stopping a live call while its sideband reconnects", () => {
	test("stops during a reconnection handshake", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness({ sdpOffer: "v=0 offer" });
		await h.controller.start();
		await settle();
		FakeSideband.hang = true;
		FakeSideband.instances[0]!.close(1006);
		await settle();
		const handshake = FakeSideband.instances[1]!;
		let stopped = false;
		void h.controller.stop().then(() => {
			stopped = true;
		});
		await settle(128);
		expect(stopped).toBe(true);
		expect(handshake.readyState).toBe(SOCKET_CLOSED);
		expect(h.terminal).toEqual([undefined]);
	});

	test("stops during reconnection backoff", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness({ sdpOffer: "v=0 offer" });
		await h.controller.start();
		await settle();
		FakeSideband.refuse = true;
		FakeSideband.instances[0]!.close(1006);
		await settle();
		expect(FakeSideband.instances).toHaveLength(2);
		let stopped = false;
		void h.controller.stop().then(() => {
			stopped = true;
		});
		await settle(128);
		expect(stopped).toBe(true);
		await elapse(10_000);
		expect(FakeSideband.instances).toHaveLength(2);
		expect(h.terminal).toEqual([undefined]);
	});
});

describe("live calls on a healthy sideband", () => {
	test("natural pauses in a response with only a final transcript raise no warning", async () => {
		vi.useFakeTimers();
		installFakes();
		const h = liveHarness();
		try {
			await h.controller.start();
			await settle();
			const peer = FakePeer.instances[0]!;
			const sideband = FakeSideband.instances[0]!;
			for (let phrase = 0; phrase < 6; phrase += 1) {
				await speak(peer, 2_500);
				await elapse(800);
			}
			sideband.emit({ type: "turn.done", turn: { role: "assistant", transcript: "A long answer." } });
			expect(h.notices).toEqual([]);
			expect(FakeSideband.instances).toHaveLength(1);
			expect(spokenNotices(sideband.sent)).toEqual([]);
			expect(h.terminal).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});
});
