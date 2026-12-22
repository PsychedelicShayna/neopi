import { register, type UiNumber } from "../config/registry";

function numberUi(label: string, description: string, value: number): UiNumber {
	return {
		tab: "chronicler",
		group: "Chronicler",
		label,
		description,
		options: [{ value: String(value), label: `${value} (default)` }],
		customInput: true,
	};
}

function integer(minimum: number, maximum = Number.MAX_SAFE_INTEGER): (value: unknown) => void {
	return value => {
		if (value === undefined) return;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
			throw new Error(`Expected an integer from ${minimum} through ${maximum}.`);
		}
	};
}

export const cfgChroniclerCapturePrefixEntries = register({
	id: "chronicler.capture.prefixEntries",
	type: "number",
	default: 60,
	validate: integer(1),
	ui: numberUi(
		"Capture prefix entries",
		"Maximum uncaptured transcript entries per pass, including backlog. The model’s input budget can reduce the batch further.",
		60,
	),
});
export const cfgChroniclerCaptureBeatListing = register({
	id: "chronicler.capture.beatListing",
	type: "number",
	default: 200,
	validate: integer(0),
	ui: numberUi(
		"Capture beat listing",
		"List metadata for up to this many recent records in the initial capture request. The input budget can shorten the list; zero omits it.",
		200,
	),
});
export const cfgChroniclerCaptureUnseenFlushChars = register({
	id: "chronicler.capture.unseenFlushChars",
	type: "number",
	default: 80_000,
	validate: integer(0),
	ui: numberUi(
		"Capture unseen character threshold",
		"During a continuing turn sequence, capture waits for this many uncaptured serialized characters. Flushes at turn end or shutdown can bypass it.",
		80_000,
	),
});
export const cfgChroniclerCaptureFallbackTokens = register({
	id: "chronicler.capture.fallbackTokens",
	type: "number",
	default: 32_000,
	validate: integer(1),
	ui: numberUi(
		"Capture fallback token budget",
		"Estimated token budget for the initial capture input when the model has no usable context-window size. It does not cap total tokens spent during a pass.",
		32_000,
	),
});
export const cfgChroniclerCaptureContextFraction = register({
	id: "chronicler.capture.contextFraction",
	type: "number",
	default: 0.7,
	validate: value => {
		if (value === undefined) return;
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
			throw new Error("Capture context fraction must be greater than zero and at most one.");
		}
	},
	ui: numberUi(
		"Capture context fraction",
		"Share of the known context window used to size the initial capture request, including the system prompt, prior messages, and tool definitions.",
		0.7,
	),
});
export const cfgChroniclerCaptureAttempts = register({
	id: "chronicler.capture.attempts",
	type: "number",
	default: 3,
	validate: integer(1),
	ui: numberUi(
		"Capture consecutive attempts",
		"How many failed attempts to allow in one burst before autonomous recovery takes over.",
		3,
	),
});
export const cfgChroniclerCaptureRetryBackoffMs = register({
	id: "chronicler.capture.retryBackoffMs",
	type: "array",
	default: [2_000, 4_000] as readonly number[],
	validate: value => {
		if (value === undefined) return;
		if (!Array.isArray(value) || value.length === 0)
			throw new Error("Capture retry backoff requires at least one delay.");
		for (const delay of value) integer(1, 2_147_483_647)(delay);
	},
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Capture retry backoff (ms)",
		description:
			"Millisecond delays between retries of the same entries. The last delay repeats within a burst; background recovery uses the first delay as its base.",
		editor: "json",
		ordered: true,
	},
});
export const cfgChroniclerCaptureRecoveryMaxMs = register({
	id: "chronicler.capture.recoveryMaxMs",
	type: "number",
	default: 60_000,
	validate: integer(1, 2_147_483_647),
	ui: numberUi(
		"Capture recovery maximum (ms)",
		"Cap the automatic recovery wait between capture bursts, in milliseconds. Retries within a burst use the retry delay list instead.",
		60_000,
	),
});
export const cfgChroniclerCaptureRecoveryMultiplier = register({
	id: "chronicler.capture.recoveryMultiplier",
	type: "number",
	default: 2,
	validate: integer(1),
	ui: numberUi(
		"Capture recovery multiplier",
		"Factor by which each background recovery step grows the retry delay, subject to the step and time caps.",
		2,
	),
});
export const cfgChroniclerCaptureRecoveryExponent = register({
	id: "chronicler.capture.recoveryExponent",
	type: "number",
	default: 5,
	validate: integer(0),
	ui: numberUi(
		"Capture recovery exponent cap",
		"Maximum number of times the recovery delay can multiply. The time cap can stop it increasing sooner.",
		5,
	),
});
export const cfgChroniclerCaptureOwnershipCheckMs = register({
	id: "chronicler.capture.ownershipCheckMs",
	type: "number",
	default: 60_000,
	validate: integer(1, 2_147_483_647),
	ui: numberUi(
		"Capture ownership check (ms)",
		"How often, in milliseconds, to check that this process still owns the session’s capture lease. Another writer can take over.",
		60_000,
	),
});
export const cfgChroniclerCaptureStreamStallMs = register({
	id: "chronicler.capture.streamStallMs",
	type: "number",
	default: 3_600_000,
	validate: integer(1, 2_147_483_647),
	ui: numberUi(
		"Capture stream stall timeout (ms)",
		"Stop a capture attempt if no streamed assistant event arrives for this long, in milliseconds.",
		3_600_000,
	),
});
export const cfgChroniclerCaptureDeadlineMs = register({
	id: "chronicler.capture.deadlineMs",
	type: "number",
	default: 3_900_000,
	validate: integer(1, 2_147_483_647),
	ui: numberUi(
		"Capture attempt deadline (ms)",
		"Abort a capture model attempt after this many milliseconds, even while streaming. Each retry gets a fresh deadline; it does not limit the final disk write.",
		3_900_000,
	),
});
export const cfgChroniclerCaptureDrainMs = register({
	id: "chronicler.capture.drainMs",
	type: "number",
	default: 20_000,
	validate: integer(0, 2_147_483_647),
	ui: numberUi(
		"Capture shutdown drain (ms)",
		"Default milliseconds to let capture model work finish on shutdown. At the deadline, model work is cancelled; pending disk writes may finish later.",
		20_000,
	),
});
export const cfgChroniclerCaptureSettledKeys = register({
	id: "chronicler.capture.settledKeys",
	type: "number",
	default: 32,
	validate: integer(1),
	ui: numberUi(
		"Capture settled-message history",
		"How many recent message keys to keep when matching the end of a turn to completion of transcript persistence, even if the message was skipped.",
		32,
	),
});
export const cfgChroniclerCaptureSleepPollMs = register({
	id: "chronicler.capture.sleepPollMs",
	type: "number",
	default: 50,
	validate: integer(1, 2_147_483_647),
	ui: numberUi(
		"Capture retry cancellation poll (ms)",
		"Milliseconds between cancellation checks while waiting to retry within one capture burst, for example after a settings or session change.",
		50,
	),
});
export const cfgChroniclerCaptureMaterialCriteria = register({
	id: "chronicler.capture.materialCriteria",
	type: "number",
	default: 2,
	validate: integer(1, 3),
	ui: numberUi(
		"Capture material criteria",
		"Ask the model to meet at least this many tests: add meaningful material, explain what mattered, or fill a gap that the transcript alone would leave.",
		2,
	),
});
export const cfgChroniclerCaptureMinWords = register({
	id: "chronicler.capture.minWords",
	type: "number",
	default: 150,
	validate: integer(0),
	ui: numberUi(
		"Capture target minimum words",
		"Suggested minimum words per record. Short but meaningful material may still be saved.",
		150,
	),
});
export const cfgChroniclerCaptureMaxWords = register({
	id: "chronicler.capture.maxWords",
	type: "number",
	default: 1_200,
	validate: integer(1),
	ui: numberUi(
		"Capture target maximum words",
		"Suggested maximum words per record. Longer records are not cut off.",
		1_200,
	),
});
export const cfgChroniclerCaptureIncludeThinking = register({
	id: "chronicler.capture.includeThinking",
	type: "boolean",
	default: true,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Capture thinking blocks",
		description:
			"Off leaves readable assistant reasoning out of new capture excerpts. It does not erase saved data or stop other transcript content from reaching the capture model.",
	},
});
export const cfgChroniclerCaptureCarryChars = register({
	id: "chronicler.capture.carryChars",
	type: "number",
	default: 8_000,
	validate: integer(0),
	ui: numberUi(
		"Capture carry characters",
		"Limit new pending context saved in capture checkpoints. Zero rejects new carry but does not delete old checkpoints or stop eligible carry from being reused.",
		8_000,
	),
});
export const cfgChroniclerCaptureReadPageSize = register({
	id: "chronicler.capture.readPageSize",
	type: "number",
	default: 50,
	validate: integer(1),
	ui: numberUi(
		"Capture read default page size",
		"Default number of saved record metadata rows per read_chronicle call, up to the page limit.",
		50,
	),
});
export const cfgChroniclerCaptureReadPageMax = register({
	id: "chronicler.capture.readPageMax",
	type: "number",
	default: 100,
	validate: integer(1),
	ui: numberUi(
		"Capture read maximum page size",
		"Maximum saved record metadata rows accepted per read_chronicle call.",
		100,
	),
});
export const cfgChroniclerCaptureReadTitleChars = register({
	id: "chronicler.capture.readTitleChars",
	type: "number",
	default: 240,
	validate: integer(1),
	ui: numberUi(
		"Capture read title characters",
		"Maximum title characters in read_chronicle metadata pages, including the truncation mark.",
		240,
	),
});
export const cfgChroniclerCaptureIndexSourceIds = register({
	id: "chronicler.capture.indexSourceIds",
	type: "number",
	default: 6,
	validate: integer(0),
	ui: numberUi(
		"Capture index source IDs",
		"How many source transcript entry IDs to list beside each record in the generated session index.",
		6,
	),
});
export const cfgChroniclerCaptureLeaseRetries = register({
	id: "chronicler.capture.leaseRetries",
	type: "number",
	default: 1,
	validate: integer(0),
	ui: numberUi(
		"Capture lease acquisition attempts",
		"Total attempts to acquire the session’s capture lease, including the first try. Use at least 1: zero makes lock acquisition fail.",
		1,
	),
});

export const chroniclerCaptureSettings = [
	cfgChroniclerCapturePrefixEntries,
	cfgChroniclerCaptureBeatListing,
	cfgChroniclerCaptureUnseenFlushChars,
	cfgChroniclerCaptureFallbackTokens,
	cfgChroniclerCaptureContextFraction,
	cfgChroniclerCaptureAttempts,
	cfgChroniclerCaptureRetryBackoffMs,
	cfgChroniclerCaptureRecoveryMaxMs,
	cfgChroniclerCaptureRecoveryMultiplier,
	cfgChroniclerCaptureRecoveryExponent,
	cfgChroniclerCaptureOwnershipCheckMs,
	cfgChroniclerCaptureStreamStallMs,
	cfgChroniclerCaptureDeadlineMs,
	cfgChroniclerCaptureDrainMs,
	cfgChroniclerCaptureSettledKeys,
	cfgChroniclerCaptureSleepPollMs,
	cfgChroniclerCaptureMaterialCriteria,
	cfgChroniclerCaptureMinWords,
	cfgChroniclerCaptureMaxWords,
	cfgChroniclerCaptureIncludeThinking,
	cfgChroniclerCaptureCarryChars,
	cfgChroniclerCaptureReadPageSize,
	cfgChroniclerCaptureReadPageMax,
	cfgChroniclerCaptureReadTitleChars,
	cfgChroniclerCaptureIndexSourceIds,
	cfgChroniclerCaptureLeaseRetries,
] as const;
