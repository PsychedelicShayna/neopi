import { clampContextAudio } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";

/**
 * Leaves only the recordings `model` can take in `context`: a model without native audio gets a note for each, and
 * otherwise unusable payloads and the oldest recordings past the decoded-audio budget become notes. Request-time
 * only, session history stays intact. With `enabled` false every recording becomes a note, whatever the model. The
 * same object when nothing changes.
 */
export function clampProviderContextAudio(context: Context, model: Model, enabled = true): Context {
	return clampContextAudio(context, model, enabled);
}
