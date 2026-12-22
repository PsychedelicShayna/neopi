import type { Settings } from "../config/settings";
import { CODEX_LIVE_PERSONA, type LivePersonaDefinition, resolveLiveProfilePersona } from "./personas";
import { cfgLiveModel, resolveLiveVoice } from "./settings";

/** What one live call runs with, identical for `/live`, extensions, RPC, and Tern. */
export interface LiveCallProfile {
	voice: string | undefined;
	model: string;
	/** The Codex persona when it is the selected live persona. */
	codex: LivePersonaDefinition | undefined;
}

/** An explicit voice wins over the persona's voice, which wins over the `live.voice` setting. */
export async function resolveLiveCallProfile(settings: Settings, explicitVoice?: string): Promise<LiveCallProfile> {
	const persona = resolveLiveProfilePersona(settings);
	return {
		voice: explicitVoice?.trim() || persona?.definition.voice || resolveLiveVoice(settings),
		model: persona?.definition.model || cfgLiveModel.get(settings),
		codex: persona?.name === CODEX_LIVE_PERSONA ? persona.definition : undefined,
	};
}
