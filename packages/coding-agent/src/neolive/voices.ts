import { LIVE_VOICE_OPTIONS as CODEX_LIVE_VOICES } from "../live/voices";

/** Voices Codex-backed realtime sessions accept, offered as `live.voice` suggestions. */
export const LIVE_VOICE_OPTIONS = [
	{ value: "arbor", label: "Arbor" },
	{ value: "aube", label: "Aube" },
	{ value: "breeze", label: "Breeze" },
	{ value: "bubbie", label: "Bubbie" },
	{ value: "cove", label: "Cove" },
	{ value: "ember", label: "Ember" },
	{ value: "haetsal", label: "Haetsal" },
	{ value: "hanul", label: "Hanul" },
	{ value: "himari", label: "Himari" },
	{ value: "juniper", label: "Juniper" },
	{ value: "leher", label: "Leher" },
	{ value: "maple", label: "Maple" },
	{ value: "miko", label: "Miko" },
	{ value: "neer", label: "Neer" },
	{ value: "rindo", label: "Rindo" },
	{ value: "rio", label: "Rio" },
	{ value: "rivage", label: "Rivage" },
	{ value: "sol", label: "Sol" },
	{ value: "sonna", label: "Sonna" },
	{ value: "spruce", label: "Spruce" },
	{ value: "tinta", label: "Tinta" },
	{ value: "vale", label: "Vale" },
	{ value: "viola", label: "Viola" },
] as const;

/** Voice used when no live voice preference is configured. */
export const LIVE_VOICE_VALUES = LIVE_VOICE_OPTIONS.map(({ value }) => value);
export const DEFAULT_LIVE_VOICE = "sol";

/** The id Codex takes for `voice`, an id or display name (`sol` is `glimmer`); a name it does not list is sent as is. */
export function codexLiveVoiceId(voice: string): string {
	const wanted = voice.trim();
	const same = (candidate: string) => candidate.localeCompare(wanted, undefined, { sensitivity: "base" }) === 0;
	const match =
		CODEX_LIVE_VOICES.find(option => same(option.value)) ?? CODEX_LIVE_VOICES.find(option => same(option.label));
	return match?.value ?? wanted;
}
