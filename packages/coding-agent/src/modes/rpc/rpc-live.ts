/**
 * GPT live voice sessions for RPC mode: binds a {@link LiveSessionController} to the
 * RPC AgentSession (so delegated work runs with the host's tools) and forwards its
 * callbacks as unsolicited `live_*` frames.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { toError } from "@oh-my-pi/pi-utils";
import { LiveSessionController, type LiveSessionControllerOptions } from "../../live/controller";
import { resolveLiveVoice } from "../../live/settings";
import { type LiveCallProfile, resolveLiveCallProfile } from "../../neolive/call-profile";
import {
	LiveSessionController as NeoLiveSessionController,
	type LiveSessionControllerOptions as NeoLiveSessionControllerOptions,
} from "../../neolive/controller";
import {
	cfgLiveBlockDelegateKeyword,
	cfgLiveDelegationDelivery,
	cfgLiveForceDelegateKeyword,
	cfgLiveForceUtteranceKeyword,
	cfgLiveHoldMode,
	cfgLiveQuietFloorMs,
	cfgLiveSubmitKeyword,
	cfgLiveSubmitSilenceMs,
	cfgLiveSuppressDelegateKeyword,
} from "../../neolive/settings";
import type { AgentSession } from "../../session/agent-session";
import type { RpcLiveFrame } from "./rpc-types";

/** The live engines a call can run on: upstream's `/live` and NeoPi's `/neolive`. */
export const LIVE_ENGINES = ["live", "neolive"] as const;
export type LiveEngine = (typeof LIVE_ENGINES)[number];

/** Minimum spacing between `live_levels` frames. */
export const RPC_LIVE_LEVELS_INTERVAL_MS = 100;

/** The controller surface the RPC bridge drives. */
export type RpcLiveSession = Pick<LiveSessionController, "start" | "stop" | "toggleMute" | "muted" | "sdpAnswer">;

/** Builds the controller for one live session; tests substitute a fake. */
export type RpcLiveSessionFactory = (options: LiveSessionControllerOptions) => RpcLiveSession;

/** Builds the controller for one `/neolive` session. */
export type RpcNeoLiveSessionFactory = (options: NeoLiveSessionControllerOptions) => RpcLiveSession;

/** `live_start` / `live_connect` parameters. */
export interface RpcLiveStartOptions {
	/** Engine that runs the call; `live` when absent. */
	engine?: LiveEngine;
	voice?: string;
	instructions?: string;
	/** Caller-owned WebRTC offer; result carries its SDP answer. */
	sdpOffer?: string;
}

/** A started live session: the voice requested (absent: the account's), plus the SDP answer for an `sdpOffer` session. */
export interface RpcLiveStartResult {
	voice?: string;
	sdpAnswer?: string;
}

/** Commands shared by the session's live owner across stdio, TUI, and control sockets. */
export type RpcLiveControl = Pick<RpcLiveBridge, "start" | "stop" | "setMuted" | "active" | "engine">;

/** Visible assistant text: text blocks only, no thinking or tool calls. Shared with interactive mode. */
export function extractVisibleAssistantText(message: AssistantMessage): string {
	let text = "";
	for (const content of message.content) {
		if (content.type === "text") text += content.text;
	}
	return text.trim();
}

/** Owns at most one live session for an RPC server. */
export class RpcLiveBridge {
	readonly #session: AgentSession;
	readonly #output: (frame: RpcLiveFrame) => void;
	readonly #createSession: RpcLiveSessionFactory;
	readonly #createNeoSession: RpcNeoLiveSessionFactory;
	readonly #levelsIntervalMs: number;

	/** Set from construction until the controller has fully stopped (connecting, active, closing). */
	#controller: RpcLiveSession | undefined;
	/** Holds the slot while a `/neolive` call profile loads; stop clears it, so that start never opens the call. */
	#starting: object | undefined;
	#closing: Promise<void> | undefined;
	#engine: LiveEngine = "live";
	#pendingLevels: { input: number; output: number } | undefined;
	#levelsTimer: NodeJS.Timeout | undefined;
	#lastLevelsAt = Number.NEGATIVE_INFINITY;

	constructor(
		session: AgentSession,
		output: (frame: RpcLiveFrame) => void,
		createSession: RpcLiveSessionFactory = options => new LiveSessionController(options),
		levelsIntervalMs = RPC_LIVE_LEVELS_INTERVAL_MS,
		createNeoSession: RpcNeoLiveSessionFactory = options => new NeoLiveSessionController(options),
	) {
		this.#session = session;
		this.#output = output;
		this.#createSession = createSession;
		this.#createNeoSession = createNeoSession;
		this.#levelsIntervalMs = levelsIntervalMs;
	}

	/** Whether a session is connecting, active, or closing. */
	get active(): boolean {
		return this.#controller !== undefined || this.#starting !== undefined;
	}

	/** The engine of the session that is connecting, active, or closing. */
	get engine(): LiveEngine | undefined {
		return this.active ? this.#engine : undefined;
	}

	/** Connects a live session and resolves once it is recording (or, with `sdpOffer`, once the call is signaled). */
	async start(options: RpcLiveStartOptions = {}): Promise<RpcLiveStartResult> {
		if (this.active) throw new Error("A live session is already active");
		this.#engine = options.engine ?? "live";
		const neoProfile = options.engine === "neolive" ? await this.#claimNeoProfile(options) : undefined;
		const voice = neoProfile ? neoProfile.voice : resolveLiveVoice(this.#session.settings, options.voice);
		let terminated = false;
		const common = {
			session: this.#session,
			extractAssistantText: extractVisibleAssistantText,
			sdpOffer: options.sdpOffer,
			callbacks: {
				onPhase: phase => this.#output({ type: "live_phase", phase }),
				onLevels: (input, output) => {
					if (!terminated) this.#queueLevels(input, output);
				},
				onTranscript: transcript => {
					if (!transcript) return;
					this.#output({
						type: "live_transcript",
						role: transcript.role,
						turn: transcript.turn,
						text: transcript.text,
						final: transcript.final,
					});
				},
				onTerminal: error => {
					if (terminated) return;
					terminated = true;
					this.#flushLevels();
					this.#output(error ? { type: "live_end", error: error.message } : { type: "live_end" });
					this.#retire(controller);
				},
			},
		} satisfies Partial<LiveSessionControllerOptions & NeoLiveSessionControllerOptions>;
		const controller = neoProfile
			? this.#createNeoSession({ ...common, ...this.#neoSessionOptions(neoProfile) })
			: this.#createSession({ ...common, voice, instructions: options.instructions });
		this.#controller = controller;
		try {
			await controller.start();
		} catch (cause) {
			await this.#retire(controller);
			throw toError(cause);
		}
		if (options.sdpOffer === undefined) return { voice };
		const sdpAnswer = controller.sdpAnswer;
		if (sdpAnswer === undefined) {
			await this.#retire(controller);
			throw new Error("The live session stopped before its SDP answer was available");
		}
		return { voice, sdpAnswer };
	}

	/** Loads the `/neolive` call profile while holding the slot; throws when a stop took it back meanwhile. */
	async #claimNeoProfile(options: RpcLiveStartOptions): Promise<LiveCallProfile> {
		if (options.instructions !== undefined)
			throw new Error("The neolive engine takes its instructions from the live persona, not from the caller");
		const token = {};
		this.#starting = token;
		let profile: LiveCallProfile;
		try {
			profile = await resolveLiveCallProfile(this.#session.settings, options.voice);
		} catch (cause) {
			if (this.#starting === token) this.#starting = undefined;
			throw cause;
		}
		if (this.#starting !== token) throw new Error("The live session was stopped before it started");
		this.#starting = undefined;
		return profile;
	}

	#neoSessionOptions(profile: LiveCallProfile) {
		const { settings } = this.#session;
		return {
			voice: profile.voice,
			model: profile.model,
			codexInstructions: profile.codex?.instructions,
			blockDelegateKeyword: cfgLiveBlockDelegateKeyword.get(settings),
			delegationDelivery: () => cfgLiveDelegationDelivery.get(settings),
			delegationKeywords: () => ({
				suppress: cfgLiveSuppressDelegateKeyword.get(settings),
				force: cfgLiveForceUtteranceKeyword.get(settings),
			}),
			holdMode: () => cfgLiveHoldMode.get(settings),
			quietFloorMs: () => cfgLiveQuietFloorMs.get(settings),
			transcriptKeywords: () => ({
				submit: cfgLiveSubmitKeyword.get(settings),
				force: cfgLiveForceDelegateKeyword.get(settings),
				silenceMs: cfgLiveSubmitSilenceMs.get(settings),
			}),
		} satisfies Partial<NeoLiveSessionControllerOptions>;
	}

	/** Stops the active session; resolves once it has stopped. No-op without one. */
	async stop(): Promise<void> {
		this.#starting = undefined;
		const controller = this.#controller;
		if (!controller) return;
		await this.#retire(controller);
	}

	/** Sets (or toggles when omitted) microphone mute. */
	setMuted(muted?: boolean): { muted: boolean } {
		const controller = this.#controller;
		if (!controller || this.#closing) throw new Error("No live session is active");
		if (muted === undefined || muted !== controller.muted) controller.toggleMute();
		return { muted: controller.muted };
	}

	/** Stops `controller` and releases the slot once it has fully stopped. Idempotent. */
	#retire(controller: RpcLiveSession): Promise<void> {
		if (this.#controller !== controller) return Promise.resolve();
		this.#closing ??= controller.stop().finally(() => {
			if (this.#controller !== controller) return;
			this.#controller = undefined;
			this.#closing = undefined;
			// Levels never follow `live_end`.
			clearTimeout(this.#levelsTimer);
			this.#levelsTimer = undefined;
			this.#pendingLevels = undefined;
		});
		return this.#closing;
	}

	#queueLevels(input: number, output: number): void {
		this.#pendingLevels = { input, output };
		if (this.#levelsTimer) return;
		const wait = this.#lastLevelsAt + this.#levelsIntervalMs - Date.now();
		if (wait <= 0) {
			this.#flushLevels();
			return;
		}
		this.#levelsTimer = setTimeout(() => {
			this.#levelsTimer = undefined;
			this.#flushLevels();
		}, wait);
	}

	#flushLevels(): void {
		if (this.#levelsTimer) {
			clearTimeout(this.#levelsTimer);
			this.#levelsTimer = undefined;
		}
		const levels = this.#pendingLevels;
		if (!levels) return;
		this.#pendingLevels = undefined;
		this.#lastLevelsAt = Date.now();
		this.#output({ type: "live_levels", input: levels.input, output: levels.output });
	}
}
