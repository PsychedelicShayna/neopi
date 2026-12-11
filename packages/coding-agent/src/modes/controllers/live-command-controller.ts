import { t } from "@oh-my-pi/pi-utils/i18n";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, sanitizeText, toError } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../../registry/agent-registry";
import {
	type LivePhase,
	LiveSessionController,
	type LiveSessionControllerOptions,
	type LiveTranscript,
} from "../../live/controller";
import { LiveIngest } from "../../live/ingest";
import { LIVE_INGEST_DEFAULTS, LiveIngestSettingsSource } from "../../live/ingest-settings";
import { stripLiveKeyword } from "../../live/keywords";
import { DEFAULT_LIVE_MODEL } from "../../live/protocol";
import { vocalizer } from "../../tts/vocalizer";
import type { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import type { Component } from "@oh-my-pi/pi-tui";
import { replaceTabs, truncateMiddleToWidth, truncateToWidth } from "@oh-my-pi/pi-tui/render/render-utils";
import { UserMessageComponent } from "@oh-my-pi/pi-tui/chat/user-message";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { chipLabel, chipLabelKind, COMPOSER_TOKEN_REGEX } from "@oh-my-pi/pi-tui/prompt/composer-attachments";
import type { InteractiveModeContext } from "../types";
import { createAssistantMessageComponent } from "@oh-my-pi/pi-tui/prompt/interactive-context-helpers";
import { createLivePersonaFeature } from "../../live/personas";
import { type LiveCallProfile, resolveLiveCallProfile } from "../../live/call-profile";
import type { RpcLiveStartOptions } from "../rpc/rpc-live";

import {
	cfgLiveBackendNotice,
	cfgLiveBlockDelegateKeyword,
	cfgLiveDelegationBargeIn,
	cfgLiveDelegationEnvelope,
	cfgLiveDelegationTiming,
	cfgLiveDelegationDelivery,
	cfgLiveForceDelegateKeyword,
	cfgLiveForceUtteranceKeyword,
	cfgLiveSuppressDelegateKeyword,
	cfgLiveHoldMode,
	cfgLiveQuietFloorMs,
	cfgLiveSubmitKeyword,
	cfgLiveSubmitSilenceMs,
} from "../../live/settings";
import type { ExtensionLiveSession, ExtensionLiveStartOptions } from "../../extensibility/extensions/types";

type LiveSessionFactory = (options: LiveSessionControllerOptions) => LiveSessionController;
/** A started session, or the connect failure `#finish` has already shown and cleaned up. */
type LiveStartOutcome = { session: LiveSessionController } | { error: Error };

/** Where Enter sends composer text during a live call. */
export type LiveInputDestination = "primary" | "voice" | "both";
/** What a submit does during a call: continue to the primary agent, stop because the voice agent
 *  took it, or hold the draft because a voice handoff of its speech is landing right now. */
export type LiveSubmitRoute = "primary" | "voice" | "held";
const DESTINATION_ORDER: readonly LiveInputDestination[] = ["primary", "voice", "both"];

const LIVE_MESSAGE_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Runs extension observers without turning their failures into session failures. */
function notifyRemote(callback: () => void): void {
	try {
		callback();
	} catch (cause) {
		logger.warn("Live session observer threw", { error: toError(cause).message });
	}
}

/** Operator speech for one realtime user turn, as it is being typed into the composer. */
interface ComposerUtterance {
	turn: number;
	/** Separator placed before the utterance so it does not run into the text before the cursor. */
	prefix: string;
	/** Transcript text last shown as the volatile preview, without {@link prefix}. */
	text: string;
}

/** One fixed-height live caption; finalized replies enter the transcript only after the primary turn settles. */
class LiveAssistantCaption implements Component {
	#text = "";

	setText(text: string): void {
		this.#text = replaceTabs(sanitizeText(text)).replace(/\s+/g, " ").trim();
	}

	render(width: number): readonly string[] {
		if (!this.#text || width <= 0) return [];
		const label = t("overlays.live_command_controller.voice");
		const content = truncateMiddleToWidth(this.#text, Math.max(0, width - Bun.stringWidth(label)));
		return [truncateToWidth(`${theme.fg("borderAccent", label)}${theme.fg("muted", content)}`, width)];
	}
}

/**
 * Owns the realtime session lifecycle for `/live`. Speech previews type into the
 * ordinary composer; every sent batch clears that composer and enters its history.
 */
export class LiveCommandController {
	readonly #ctx: InteractiveModeContext;
	readonly #createSession: LiveSessionFactory | undefined;

	#session: LiveSessionController | undefined;
	#call: { session: LiveSessionController; ingest: LiveIngest; detachSettings: () => void } | undefined;
	#protocolNoticeShown = new Set<string>();
	#settling: Promise<void> | undefined;
	#utterance: ComposerUtterance | undefined;
	/** Controller speech turns mapped to the editor's existing edit-aware utterance spans. */
	#committedSpeech = new Map<number, number>();
	/** Set while the controller itself edits the draft, so those edits are not operator activity. */
	#editing = false;
	#phase: LivePhase | undefined;
	#destination: LiveInputDestination = "primary";
	#resumeVocalizer: (() => void) | undefined;
	#assistantTranscriptComponent: AssistantMessageComponent | undefined;
	#model = DEFAULT_LIVE_MODEL;
	#assistantCaption: LiveAssistantCaption | undefined;
	#assistantTranscriptTurn = 0;
	#assistantTranscriptStartedAt = 0;

	#keywordSettingsUnsubscribe: Array<() => void> = [];
	/** Holds the start slot while the call profile loads; stop clears it so that start never opens the call. */
	#starting: object | undefined;

	constructor(ctx: InteractiveModeContext, createSession?: LiveSessionFactory) {
		this.#ctx = ctx;
		this.#createSession = createSession;
	}

	/** Whether a live session is connected, connecting, or closing. */
	get active(): boolean {
		return this.#session !== undefined || this.#settling !== undefined || this.#starting !== undefined;
	}

	/** Start live mode, or stop the currently active (or still starting) session. */
	async handleCommand(): Promise<void> {
		if (this.#session || this.#starting) {
			await this.stop();
			return;
		}
		// A connect failure was already shown; anything else (factory, mounting) propagates.
		await this.#claimAndStart();
	}

	/**
	 * Resolve the call profile while holding the start slot, then start in the same continuation:
	 * `#start` takes `#session` before its first await, so no stop can slip between the two.
	 * Undefined when stop (or another start) took the slot meanwhile; a stopped call never
	 * opens the microphone afterwards.
	 */
	async #claimAndStart(
		explicitVoice?: string,
		remote?: ExtensionLiveStartOptions,
	): Promise<{ voice: string; outcome: LiveStartOutcome } | undefined> {
		const token = {};
		this.#starting = token;
		let profile: LiveCallProfile;
		try {
			profile = await resolveLiveCallProfile(this.#ctx.settings, explicitVoice);
			while (this.#settling) await this.#settling;
		} catch (cause) {
			if (this.#starting === token) this.#starting = undefined;
			throw cause;
		}
		if (this.#starting !== token || this.#session) return undefined;
		this.#starting = undefined;
		return { voice: profile.voice, outcome: await this.#start(profile, remote) };
	}

	/**
	 * Start a live session whose audio runs on a caller-owned WebRTC peer. The visualizer shows
	 * it as it shows `/live`, and `/live` or the stop key ends it.
	 */
	async startRemote(options: ExtensionLiveStartOptions): Promise<ExtensionLiveSession> {
		// Untyped callers: without an offer the controller would open the host microphone instead.
		if (typeof options.sdpOffer !== "string" || !options.sdpOffer.trim()) {
			throw new Error("startLive requires a non-empty sdpOffer");
		}
		if (this.#session || this.#starting) throw new Error("A live session is already active");
		const started = await this.#claimAndStart(options.voice, options);
		if (!started) throw new Error("The live session was stopped before it started");
		const { voice, outcome } = started;
		if ("error" in outcome) throw outcome.error;
		const { session } = outcome;
		const stop = async (): Promise<void> => {
			if (this.#session === session) await this.stop();
			else await session.stop();
		};
		const sdpAnswer = session.sdpAnswer;
		if (sdpAnswer === undefined) {
			await stop();
			throw new Error("The live session stopped before its SDP answer was available");
		}
		return { sdpAnswer, voice, stop };
	}

	/** Mute or unmute the microphone of the active live session. No-op when live mode is off. */
	async toggleMute(): Promise<void> {
		await this.#session?.toggleMute();
	}

	/** Start through RPC without toggling an already active TUI call off. */
	async start(options: RpcLiveStartOptions = {}): Promise<{ voice: string; sdpAnswer?: string }> {
		if (this.active) throw new Error("A live session is already active");
		const started = await this.#claimAndStart(
			options.voice,
			options.sdpOffer ? { sdpOffer: options.sdpOffer } : undefined,
		);
		if (!started) throw new Error("The live session was stopped before it started");
		const { voice, outcome } = started;
		if ("error" in outcome) throw outcome.error;
		return { voice, sdpAnswer: outcome.session.sdpAnswer };
	}

	/** Set or toggle the same microphone controlled by the TUI mute action. */
	setMuted(muted?: boolean): { muted: boolean } {
		const session = this.#session;
		if (!session) throw new Error("No live session is active");
		if (muted === undefined || muted !== session.muted) session.toggleMute();
		return { muted: session.muted };
	}

	/** Composer edits count as operator activity: voice-triggering context waits until they settle. */
	noteComposerActivity(): void {
		if (this.#editing) return;
		this.#session?.noteComposerActivity();
	}

	/** Where Enter sends composer text, or undefined when no call is running. */
	get destination(): LiveInputDestination | undefined {
		return this.#session ? this.#destination : undefined;
	}

	/** Advance primary → voice → both → primary. Returns the new destination, or undefined when no call is running. */
	cycleDestination(): LiveInputDestination | undefined {
		if (!this.#session) return undefined;
		const next = DESTINATION_ORDER[(DESTINATION_ORDER.indexOf(this.#destination) + 1) % DESTINATION_ORDER.length];
		this.#destination = next ?? "primary";
		this.#showPhase(this.#phase);
		return this.#destination;
	}

	/**
	 * Route submitted composer text by the current destination. Submitting is the operator's
	 * own handoff: the draft already carries every spoken utterance not yet handed off, so
	 * the voice agent can no longer relay those turns. `voice` hands the text to the voice
	 * agent only, shows it in the transcript with a mic badge, and returns true (consumed).
	 * `both` and `primary` return false so the ordinary submit reaches the primary; `both`
	 * shares the final prompt through {@link shareSubmit} once input hooks have settled it.
	 * Drafts with images always go to the primary. Returns false untouched when no call is
	 * running.
	 */
	routeSubmit(text: string, options: { hasImages: boolean }): LiveSubmitRoute {
		const session = this.#session;
		if (!session) return "primary";
		if (!session.retireComposerSpeech()) return "held";
		this.#committedSpeech.clear();
		if (this.#destination !== "voice" || options.hasImages) return "primary";
		void session.sendOperatorText(text, "voice").then(delivered => {
			if (!delivered) this.#restoreUndelivered(text);
		});
		const component = new UserMessageComponent(text);
		if (theme.icon.mic) component.setReaction(theme.icon.mic);
		this.#ctx.present(component);
		return "voice";
	}

	/**
	 * The composer's speech is being cleared or sent elsewhere, so no handoff may relay it.
	 * Returns false when a handoff of that speech was accepted at this moment: a submit must then
	 * hold, or the same request would go out twice.
	 */
	discardSpeech(): boolean {
		const retired = this.#session?.retireComposerSpeech() ?? true;
		if (retired) this.#committedSpeech.clear();
		return retired;
	}

	/** A voice-only prompt never reached the voice agent (the call ended first): give it back. */
	#restoreUndelivered(text: string): void {
		const editor = this.#ctx.editor;
		const draft = editor.getText();
		// After what is already there, so several undelivered prompts come back in order.
		editor.setText(draft.trim() ? `${draft}\n${text}` : text);
		this.#ctx.showWarning(t("overlays.live_command_controller.composer_restored"));
		this.#ctx.ui.requestRender();
	}

	/**
	 * A composer submit reserved as `entryId` is heading to the main agent. The voice agent learns
	 * of every operator message when the session consumes it; with the destination `both` that
	 * message's answer is spoken too.
	 */
	shareSubmit(entryId: string): void {
		if (this.#destination === "both") this.#session?.expectOperatorTurn(entryId);
	}

	/** Stop the active live session. */
	async stop(): Promise<void> {
		this.#starting = undefined;
		const session = this.#session;
		if (!session) {
			if (this.#settling) await this.#settling;
			return;
		}
		try {
			await session.stop();
		} catch (cause) {
			this.#finish(session, toError(cause));
		} finally {
			this.#finish(session);
		}
	}

	/** Release UI resources during synchronous InteractiveMode teardown. */
	dispose(): void {
		this.#starting = undefined;
		const session = this.#session;
		if (session) {
			this.#finish(session);
			void session.stop().catch(cause => {
				logger.debug("Live session teardown failed", { error: toError(cause).message });
			});
		} else {
			this.#release();
		}
	}

	async #start(profile: LiveCallProfile, remote?: ExtensionLiveStartOptions): Promise<LiveStartOutcome> {
		if (this.#session) throw new Error("A live session is already active");
		const { voice, codex } = profile;
		this.#model = profile.model;
		this.#assistantTranscriptTurn = 0;
		this.#assistantTranscriptStartedAt = 0;
		this.#destination = "primary";
		this.#showPhase("connecting");
		this.#utterance = undefined;
		this.#committedSpeech.clear();
		this.#ctx.liveTranscriptContainer.clear();
		this.#assistantCaption = undefined;
		this.#resumeVocalizer = vocalizer.suspend();

		const settingsSource = new LiveIngestSettingsSource(
			LIVE_INGEST_DEFAULTS,
			undefined,
			codex !== undefined,
			this.#ctx.settings,
		);
		const ingestRef: { current?: LiveIngest } = {};
		const options: LiveSessionControllerOptions = {
			session: this.#ctx.session,
			codexInstructions: codex?.instructions,
			extractAssistantText: message => this.#ctx.extractAssistantText(message),
			ircRelayTransform: (message, body) => ingestRef.current?.ircRelayTransform(message, body) ?? body,
			ircRelayAllowed: message => {
				const settings = settingsSource.get();
				return message.customType === "irc:relay" ? settings.ircPeers : settings.ircPrimary;
			},
			// The local microphone's dictation owns its words; a caller-owned WebRTC peer has its own audio.
			...(remote?.sdpOffer ? {} : { dictationRecording: () => this.#ctx.composerDictationRecording }),
			delegationDelivery: () => cfgLiveDelegationDelivery.get(this.#ctx.settings),
			liveModeNotice: () => cfgLiveBackendNotice.get(this.#ctx.settings),
			delegationEnvelope: () => cfgLiveDelegationEnvelope.get(this.#ctx.settings),
			delegationTiming: () => cfgLiveDelegationTiming.get(this.#ctx.settings),
			delegationBargeIn: () => cfgLiveDelegationBargeIn.get(this.#ctx.settings),
			delegationKeywords: () => ({
				suppress: cfgLiveSuppressDelegateKeyword.get(this.#ctx.settings),
				force: cfgLiveForceUtteranceKeyword.get(this.#ctx.settings),
			}),
			holdMode: () => cfgLiveHoldMode.get(this.#ctx.settings),
			quietFloorMs: () => cfgLiveQuietFloorMs.get(this.#ctx.settings),
			transcriptKeywords: () => ({
				submit: cfgLiveSubmitKeyword.get(this.#ctx.settings),
				force: cfgLiveForceDelegateKeyword.get(this.#ctx.settings),
				silenceMs: cfgLiveSubmitSilenceMs.get(this.#ctx.settings),
			}),
			composerText: expanded =>
				this.#ctx.editor.chainLocked
					? undefined
					: expanded
						? this.#ctx.editor.getExpandedText()
						: this.#ctx.editor.getText(),
			captureComposerExcludingTurns: turns => {
				const ids = turns.flatMap(turn => {
					const id = this.#committedSpeech.get(turn);
					return id === undefined ? [] : [id];
				});
				const editor = this.#ctx.editor;
				const mediaTokens = [...editor.getText().matchAll(COMPOSER_TOKEN_REGEX)]
					.filter(
						match =>
							match[1] === "Image" || match[1] === "Video" || (!match[1] && chipLabelKind(match[0]) !== "paste"),
					)
					.map(match => match[0]);
				const captured = editor.captureTextWithoutUtterances(ids, mediaTokens);
				const voiceOnlyTurns = turns.filter(turn => {
					const id = this.#committedSpeech.get(turn);
					return id !== undefined && captured.excludedIds.includes(id);
				});
				const force = stripLiveKeyword(captured.text, cfgLiveForceDelegateKeyword.get(this.#ctx.settings), true);
				const routingText = force.matched
					? force.text
					: stripLiveKeyword(captured.text, cfgLiveSubmitKeyword.get(this.#ctx.settings), true).text;
				return {
					receipt: {
						id: captured.receipt,
						turns: [...this.#committedSpeech.keys()].filter(turn => !voiceOnlyTurns.includes(turn)),
					},
					voiceOnlyTurns,
					routingText,
					text: editor.expandText(routingText),
				};
			},
			relayGates: () => {
				const settings = settingsSource.get();
				return {
					reasoning: codex === undefined && settings.relayReasoning,
					progress: codex === undefined && settings.relayProgress,
					finalAnswers: settings.relayFinalAnswers,
				};
			},
			voice,
			model: this.#model,
			blockDelegateKeyword: cfgLiveBlockDelegateKeyword.get(this.#ctx.settings),
			sdpOffer: remote?.sdpOffer,
			callbacks: {
				onPhase: phase => {
					notifyRemote(() => remote?.onPhase?.(phase));
					if (this.#session !== session) return;
					this.#showPhase(phase);
				},
				onLevels: (input, output) => {
					if (this.#session === session && this.#ctx.statusLine.setLiveLevels(input, output)) {
						this.#ctx.ui.requestRender();
					}
				},
				onTranscript: transcript => {
					if (transcript) notifyRemote(() => remote?.onTranscript?.(transcript));
					if (this.#session !== session || !transcript || transcript.role === "user") return;
					this.#presentAssistantTranscript(transcript);
				},
				onUserSpeech: speech => {
					if (this.#session !== session) return;
					if (this.#ctx.editor.chainLocked) {
						// A chain owns the draft and drops writes; speech it never showed must not be
						// handed off either.
						session.retireComposerSpeech();
						this.#utterance = undefined;
						this.#committedSpeech.clear();
						this.#ctx.showStatus(t("overlays.live_command_controller.speech_ignored"));
						return;
					}
					this.#typeUserTranscript(speech);
				},
				onSpeechSent: (text, turns, composerReceipts) => {
					if (this.#session !== session) return;
					this.#editing = true;
					try {
						if (composerReceipts) this.#ctx.editor.removeUtterances(composerReceipts);
						if (turns) {
							const ids = turns.flatMap(turn => {
								const id = this.#committedSpeech.get(turn);
								return id === undefined ? [] : [id];
							});
							this.#ctx.editor.removeUtterances(ids);
							for (const turn of turns) this.#committedSpeech.delete(turn);
						} else {
							const chips = this.#ctx.editor
								.composerChips()
								.map(chip => (chip.kind === "paste" ? chip.text.label : chipLabel(chip.kind, chip.n)));
							this.#ctx.editor.setText(chips.join(" "));
							this.#committedSpeech.clear();
							this.#utterance = undefined;
						}
						this.#ctx.editor.addToHistory(text);
					} finally {
						this.#editing = false;
					}
					session.refreshTurnGate(false);
					this.#ctx.ui.requestRender();
				},
				onDeliveryNotice: notice => {
					if (this.#session !== session) return;
					if (notice.kind === "restored") {
						this.#ctx.showStatus(t("overlays.live_command_controller.delivery_restored"));
						return;
					}
					this.#ctx.showWarning(
						notice.kind === "failed"
							? t("overlays.live_command_controller.delivery_failed")
							: t("overlays.live_command_controller.delivery_gap", {
									time: new Date(notice.since).toLocaleTimeString(),
								}),
					);
				},
				onTerminal: error => {
					this.#finish(session, error);
					notifyRemote(() => remote?.onEnd?.(error));
				},
			},
		};
		let session: LiveSessionController;
		try {
			session = this.#createSession ? this.#createSession(options) : new LiveSessionController(options);
		} catch (cause) {
			this.#release();
			throw cause;
		}
		const ingest = new LiveIngest({
			session: this.#ctx.session,
			registry: AgentRegistry.global(),
			subagentEventBus: this.#ctx.subagentEventBus,
			settings: settingsSource,
			sink: session,
			extractAssistantText: message => this.#ctx.extractAssistantText(message),
			notify: (level, message) =>
				level === "warning" ? this.#ctx.showError(message) : this.#ctx.showStatus(message),
		});
		ingestRef.current = ingest;
		this.#session = session;
		const detachSettings = settingsSource.attach();
		this.#call = { session, ingest, detachSettings };
		for (const setting of [
			cfgLiveForceDelegateKeyword,
			cfgLiveSubmitKeyword,
			cfgLiveSubmitSilenceMs,
			cfgLiveHoldMode,
			cfgLiveQuietFloorMs,
		]) {
			this.#keywordSettingsUnsubscribe.push(
				setting.listen(this.#ctx.settings, () => {
					session.refreshTurnGate();
				}),
			);
		}
		this.#ctx.ui.requestRender();

		try {
			await settingsSource.refresh();
			if (this.#session !== session) return { error: new Error("Live session stopped during startup") };
			if (!codex) await this.#maybeNoticeProtocolLines(session);
			if (this.#session !== session) return { error: new Error("Live session stopped during startup") };
			await session.start();
			if (this.#session === session) ingest.attach();
			else return { error: new Error("Live session stopped during startup") };
		} catch (cause) {
			const error = toError(cause);
			if (this.#session === session) {
				await session.stop();
				this.#finish(session, error);
			}
			return { error };
		}
		return { session };
	}

	async #maybeNoticeProtocolLines(session: LiveSessionController): Promise<void> {
		try {
			const data = await createLivePersonaFeature(undefined, this.#ctx.settings).data();
			const active = data.items.find(item => item.active);
			if (
				this.#session === session &&
				active &&
				!active.builtin &&
				!active.instructions.includes("<client-protocol>") &&
				!this.#protocolNoticeShown.has(active.name)
			) {
				this.#protocolNoticeShown.add(active.name);
				this.#ctx.showStatus(
					t("overlays.live_command_controller.missing_protocol", {
						part1: `${active.name}`,
						part2: `${active.name}`,
					}),
				);
			}
		} catch (error) {
			logger.debug("live persona read failed; skipping protocol notice", { error });
		}
	}

	/**
	 * Type one user transcript update into the composer. Partials replace a volatile preview;
	 * the final transcript commits as one undoable edit. The editor keeps a preview the
	 * operator edited around and continues with only the rest of the utterance, and drops the
	 * rest when the operator deleted it.
	 */
	#typeUserTranscript(transcript: LiveTranscript): void {
		let utterance = this.#utterance;
		if (!utterance || transcript.turn !== utterance.turn) {
			if (utterance) this.#commitUtterance(utterance, utterance.text);
			utterance = { turn: transcript.turn, prefix: this.#separator("before"), text: "" };
			this.#utterance = utterance;
		}
		if (transcript.final && !transcript.text.trim()) {
			// The recognizer withdrew the utterance.
			this.#utterance = undefined;
			this.#ctx.editor.clearVolatileText();
		} else if (transcript.final) {
			this.#utterance = undefined;
			this.#commitUtterance(utterance, transcript.text);
		} else {
			this.#ctx.editor.setVolatileText(`${utterance.prefix}${transcript.text}`);
			utterance.text = transcript.text;
		}
		this.#ctx.ui.requestRender();
	}

	#commitUtterance(utterance: ComposerUtterance, text: string): void {
		const id = this.#ctx.editor.commitVolatileText(`${utterance.prefix}${text}${this.#separator("after")}`);
		if (id !== undefined) this.#committedSpeech.set(utterance.turn, id);
		else this.#committedSpeech.delete(utterance.turn);
	}

	/** A space when the character on that side of the cursor would otherwise touch the speech. */
	#separator(side: "before" | "after"): string {
		const editor = this.#ctx.editor;
		const { line, col } = editor.getCursor();
		const text = editor.getLines()[line] ?? "";
		const neighbour = side === "before" ? (col > 0 ? text[col - 1] : line > 0 ? "\n" : "") : text[col];
		return neighbour && !/\s/.test(neighbour) ? " " : "";
	}

	#presentAssistantTranscript(transcript: LiveTranscript): void {
		if (
			transcript.turn < this.#assistantTranscriptTurn ||
			(transcript.turn === this.#assistantTranscriptTurn && !this.#assistantTranscriptComponent)
		) {
			return;
		}
		if (transcript.turn > this.#assistantTranscriptTurn) {
			this.#finalizeAssistantTranscript();
			this.#assistantTranscriptTurn = transcript.turn;
		}

		let component = this.#assistantTranscriptComponent;
		if (!component) {
			component = createAssistantMessageComponent(this.#ctx);
			component.setTextColorTransform(text => theme.fg("borderAccent", text));
			this.#assistantTranscriptComponent = component;
			this.#assistantTranscriptStartedAt = Date.now();
			this.#assistantCaption = new LiveAssistantCaption();
			this.#ctx.liveTranscriptContainer.clear();
			this.#ctx.liveTranscriptContainer.addChild(this.#assistantCaption);
		}
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: transcript.text }],
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: this.#model,
			usage: { ...LIVE_MESSAGE_USAGE },
			stopReason: "stop",
			timestamp: this.#assistantTranscriptStartedAt,
		};
		component.updateContent(message, { transient: !transcript.final });
		this.#assistantCaption?.setText(transcript.text);
		if (transcript.final) {
			this.#finalizeAssistantTranscript();
			if (!this.#ctx.session.isStreaming) this.#ctx.liveTranscriptContainer.clear();
		} else {
			this.#ctx.ui.requestRender();
		}
	}

	#finalizeAssistantTranscript(): void {
		const component = this.#assistantTranscriptComponent;
		if (!component) return;
		component.markTranscriptBlockFinalized();
		this.#ctx.presentCommandOutput(component, { preview: false });
		this.#assistantTranscriptComponent = undefined;
		this.#assistantTranscriptStartedAt = 0;
	}

	#finish(session: LiveSessionController, error?: Error): void {
		if (this.#session !== session) return;
		const call = this.#call;
		if (call?.session === session) {
			call.ingest.detach();
			call.detachSettings();
			this.#call = undefined;
		}
		// Stop while this session still owns the composer: a handoff accepted
		// during teardown must still save its final text to history.
		const stopping = session.stop();
		this.#session = undefined;
		this.#release();
		if (error) {
			this.#showPhase("error");
			this.#ctx.showError(error.message);
		}
		const settling = stopping.catch(cause => {
			logger.debug("Live session cleanup failed", { error: toError(cause).message });
		});
		this.#settling = settling;
		void settling.finally(() => {
			if (this.#settling === settling) this.#settling = undefined;
		});
	}

	/** Keep any in-flight speech preview as draft text and hand audio output back to TTS. */
	#release(): void {
		for (const unsubscribe of this.#keywordSettingsUnsubscribe) unsubscribe();
		this.#keywordSettingsUnsubscribe = [];
		this.#finalizeAssistantTranscript();
		this.#ctx.liveTranscriptContainer.clear();
		this.#assistantCaption = undefined;
		const utterance = this.#utterance;
		this.#utterance = undefined;
		if (utterance) this.#commitUtterance(utterance, utterance.text);
		this.#committedSpeech.clear();
		this.#showPhase(undefined);
		this.#resumeVocalizer?.();
		this.#resumeVocalizer = undefined;
		this.#ctx.ui.requestRender();
	}

	/** Mirror the call phase and input destination into the status-line mic icon; an error leaves it showing "disconnected". */
	#showPhase(phase: LivePhase | undefined): void {
		this.#phase = phase;
		this.#ctx.statusLine.setLiveStatus(
			phase === undefined
				? null
				: { phase: phase === "error" ? "disconnected" : phase, destination: this.#destination },
		);
		this.#ctx.ui.requestRender();
	}
}
