/**
 * Settings only `/neolive` reads. The `live.*` ids both engines use are registered once, in
 * `live/settings.ts`, so one configuration serves both.
 */
import { register, type ScopeLike } from "../config/registry";
import { cfgLiveVoice } from "../live/settings";
import { DEFAULT_LIVE_VOICE } from "./voices";

export {
	cfgLiveApiKey,
	cfgLiveEndpoint,
	cfgLiveModel,
	cfgLiveModelCatalogPath,
	cfgLivePersona,
	cfgLivePersonaDefinitions,
	cfgLiveVoice,
} from "../live/settings";

export const cfgLiveDelegationDelivery = register({
	id: "live.delegationDelivery",
	type: "enum",
	values: ["steer", "followUp", "interrupt"],
	default: "steer",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Handoff Delivery",
		description:
			"While the main agent works, steer without cancelling, wait for it to yield, or interrupt and restart. If it’s idle, the handoff can start a new turn.",
		options: [
			{ value: "steer", label: "Steer without cancelling (default)" },
			{ value: "followUp", label: "Queue as follow-up" },
			{ value: "interrupt", label: "Interrupt and restart" },
		],
	},
});

export const cfgLiveSuppressDelegateKeyword = register({
	id: "live.suppressDelegateKeyword",
	type: "string",
	default: "Iris",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Direct-Address Keyword",
		description:
			"Begin with this phrase to skip automatic handoff. The main agent can still get transcript text or a direct send. Case and punctuation do not matter; blank disables.",
	},
});

export const cfgLiveForceUtteranceKeyword = register({
	id: "live.forceUtteranceKeyword",
	type: "string",
	default: "relay",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Force-Utterance Keyword",
		description:
			"Say this anywhere to delegate once speech is final. Direct address and block phrases take priority. Hold and quiet still apply. Leave blank to disable it.",
	},
});

export const cfgLiveHoldMode = register({
	id: "live.holdMode",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Hold Mode",
		description:
			"Hold automatic replies and handoffs until submission. This does not mute the mic, block direct sends to the main agent, or cut off a reply already authorized.",
	},
});

export const cfgLiveQuietFloorMs = register({
	id: "live.quietFloorMs",
	type: "number",
	default: 0,
	validate: value => {
		if (typeof value === "number" && value < 0) throw new Error("Live quiet floor must not be negative");
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Quiet Floor (ms)",
		description:
			"Wait this many ms after speech or edits before automatic replies or handoff delivery. Authorized replies can play, and Interrupt and restart may abort sooner. 0 removes this delay.",
		options: [
			{ value: "0", label: "Disabled (default)" },
			{ value: "2000", label: "2000 ms" },
			{ value: "5000", label: "5000 ms" },
			{ value: "10000", label: "10000 ms" },
		],
	},
});
export const cfgLiveForceDelegateKeyword = register({
	id: "live.forceDelegateKeyword",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Force-Delegate Keyword",
		description:
			"End the composer text or live transcript with this phrase to force a handoff after the required silence. Voice-only speech stays out. Leave blank to disable it.",
	},
});

export const cfgLiveBlockDelegateKeyword = register({
	id: "live.blockDelegateKeyword",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Block-Delegate Keyword",
		description:
			"Keep matching finalized speech out of automatic live handoffs. This does not redact the live transcript or block direct sends to the main agent. Restart live voice to change it.",
	},
});

export const cfgLiveSubmitKeyword = register({
	id: "live.submitKeyword",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Submit Keyword",
		description:
			"End a request with this phrase to release replies and handoffs after silence, even with Hold Mode off. The mic stays live; the voice agent may answer or delegate.",
	},
});

export const cfgLiveSubmitSilenceMs = register({
	id: "live.submitSilenceMs",
	type: "number",
	default: 2000,
	validate: value => {
		if (typeof value === "number" && value < 0) throw new Error("Live submit silence must not be negative");
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Submit Silence (ms)",
		description:
			"Milliseconds of silence before a trailing submit or force-delegate phrase runs. Speech must be final, and the quiet floor still applies if it is longer.",
		options: [
			{ value: "0", label: "No extra delay" },
			{ value: "500", label: "500 ms" },
			{ value: "1000", label: "1000 ms" },
			{ value: "2000", label: "2000 ms (default)" },
			{ value: "3000", label: "3000 ms" },
			{ value: "5000", label: "5000 ms" },
			{ value: "10000", label: "10000 ms" },
		],
	},
});

/** The voice a live session uses: an explicit choice, else the `live.voice` setting, else the default. */
export function resolveLiveVoice(scope: ScopeLike, voice?: string): string {
	return voice?.trim() || cfgLiveVoice.get(scope).trim() || DEFAULT_LIVE_VOICE;
}
