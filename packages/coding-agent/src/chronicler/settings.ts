/** Chronicler settings, in settings-panel order. */
import { register } from "../config/registry";
import { DEFAULT_RECALL_BRANCH_FLOORS } from "./recall-policy";

export * from "./capture-settings";
export * from "./backfill-settings";

function numberSetting(id: string, value: number, label: string, description: string, min = 1, max?: number) {
	return register({
		id,
		type: "number",
		default: value,
		validate(raw) {
			if (raw === undefined) return;
			if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || (max !== undefined && raw > max)) {
				throw new Error(`${id} must be a finite number >= ${min}${max === undefined ? "" : ` and <= ${max}`}`);
			}
		},
		ui: {
			tab: "chronicler",
			group: "Chronicler",
			label,
			description,
			options: [{ value: String(value), label: `${value} (default)` }],
			customInput: true,
		},
	});
}

export const cfgChroniclerEnabled = register({
	id: "chronicler.enabled",
	type: "boolean",
	allowAsk: true,
	default: false,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Chronicler capture",
		description:
			"Send excerpts to @chronicler and save records. Requests may cost. Ask prompts per TUI session. Headless needs On; --force enables backfill.",
	},
});
export const cfgChroniclerNotices = register({
	id: "chronicler.notices",
	type: "boolean",
	default: true,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Tell the primary agent",
		description:
			"Tell the main agent on its next turn when a session starts with capture enabled or /chron changes its state. Off does not change capture.",
	},
});
export const cfgChroniclerRecallEnabled = register({
	id: "chronicler.recall.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Chronicler recall tool",
		description:
			"Search an existing index with chronicle_recall. Subagents need an explicit grant. model can send queries and excerpts; judge can send full records.",
	},
});
export const cfgChroniclerIndexDir = register({
	id: "chronicler.index.dir",
	type: "string",
	default: undefined,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Index directory",
		description:
			"Indexing can delete extra files in its folder. Use an empty folder or an existing Chronicle index. Blank uses chronicle under the agent directory.",
	},
});
export const cfgChroniclerIndexTimezone = register({
	id: "chronicler.index.timezone",
	type: "string",
	default: undefined,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Index timezone",
		description:
			"IANA time zone used to group records by date, such as America/Montevideo. Empty uses the system time zone.",
	},
});
export const cfgChroniclerIndexSummaryTokens = numberSetting(
	"chronicler.index.summaryTokens",
	500,
	"Summary target tokens",
	"Target tokens for a period’s overview and child descriptions combined. The traversal budget and minimum lengths can override this target.",
	50,
);
export const cfgChroniclerIndexHopTokens = numberSetting(
	"chronicler.index.hopTokens",
	1000,
	"Traversal hop tokens",
	"Estimated token budget for routing text and the query and candidates in each ranking batch. Reindex to change recall’s budget. It does not cap the provider request or full-record verification.",
	200,
);
export const cfgChroniclerIndexTerminalAtoms = numberSetting(
	"chronicler.index.terminalAtoms",
	8,
	"Atoms per terminal bucket",
	"Maximum records per final bucket or page. Busy hours split into shorter spans, and busy minutes into pages. The token budget can split them sooner.",
);
export const cfgChroniclerIndexLeadTokens = numberSetting(
	"chronicler.index.leadTokens",
	120,
	"Atom lead tokens",
	"Estimated token budget for a record’s opening body excerpt. The header and traversal budget can shorten it.",
	20,
);
export const cfgChroniclerIndexShortNames = register({
	id: "chronicler.index.shortNames",
	type: "boolean",
	default: false,
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Short index filenames",
		description: "Leave titles out of index filenames. The titles remain in the index contents.",
	},
});
export const cfgChroniclerIndexConcurrency = numberSetting(
	"chronicler.index.concurrency",
	4,
	"Index summary concurrency",
	"Index summaries can send record excerpts to a model provider. Set how many summary requests can run at once during indexing.",
);
export const cfgChroniclerIndexTitleChars = numberSetting(
	"chronicler.index.titleChars",
	160,
	"Routing title characters",
	"Maximum title characters included in a record’s routing text.",
);
export const cfgChroniclerIndexSlugChars = numberSetting(
	"chronicler.index.slugChars",
	60,
	"Index filename slug characters",
	"Maximum title slug characters in a generated record filename in the index.",
);
export const cfgChroniclerIndexOverviewShare = numberSetting(
	"chronicler.index.overviewShare",
	0.3,
	"Summary overview share",
	"Target share of the summary for the period overview. The overview minimum and traversal budget can override this share.",
	0,
	1,
);
export const cfgChroniclerIndexOverviewHopShare = numberSetting(
	"chronicler.index.overviewHopShare",
	1 / 3,
	"Overview hop share",
	"Usual maximum share of a traversal step’s token budget for the overview. The minimum overview length can override it.",
	0,
	1,
);
export const cfgChroniclerIndexOverviewMinTokens = numberSetting(
	"chronicler.index.overviewMinTokens",
	40,
	"Minimum overview tokens",
	"Minimum tokens to reserve for a period overview, subject to the traversal step’s ceiling.",
);
export const cfgChroniclerIndexSummaryWordsPerToken = numberSetting(
	"chronicler.index.summaryWordsPerToken",
	0.7,
	"Summary words per target token",
	"Words per token used to turn index length targets into word limits for the summarizing model.",
	0.01,
);
export const cfgChroniclerIndexSummaryMinWords = numberSetting(
	"chronicler.index.summaryMinWords",
	8,
	"Minimum summary words",
	"Smallest word limit requested for a period overview or child description.",
);
export const cfgChroniclerRecallBeam = numberSetting(
	"chronicler.recall.beam",
	2,
	"Recall beam width",
	"Maximum children added per expansion in judge mode. Model and lexical modes can add near-ties, subject to the separate frontier limit.",
);
export const cfgChroniclerRecallResults = numberSetting(
	"chronicler.recall.results",
	5,
	"Recall result limit",
	"Default maximum number of original Chronicle records returned by one search.",
);
export const cfgChroniclerRecallRanker = register({
	id: "chronicler.recall.ranker",
	type: "enum",
	values: ["model", "lexical", "judge"] as const,
	default: "model",
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Recall ranker",
		description:
			"lexical ranks locally. model can send queries and excerpts; judge can send full records. Failed ranking checks use local word matching.",
	},
});
export const cfgChroniclerRecallBranchFloor = register({
	id: "chronicler.recall.branchFloor",
	type: "record",
	default: DEFAULT_RECALL_BRANCH_FLOORS,
	validate(raw) {
		if (raw === undefined) return;
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			throw new Error("chronicler.recall.branchFloor must map temporal levels to probabilities");
		}
		for (const [level, value] of Object.entries(raw)) {
			if (
				!Object.hasOwn(DEFAULT_RECALL_BRANCH_FLOORS, level) ||
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				value < 0 ||
				value > 1
			) {
				throw new Error(
					"chronicler.recall.branchFloor values must be probabilities from 0 to 1 for known temporal levels",
				);
			}
		}
	},
	ui: {
		tab: "chronicler",
		group: "Chronicler",
		label: "Recall branch floors",
		description:
			'judge only, even on fallback. Set floors from 0 to 1, e.g. {"day":0.3}. Omitted levels keep defaults.',
		warning: "High floors can hide relevant branches. Defaults are uncalibrated.",
	},
});
export const cfgChroniclerRecallNeighborhoodMinutes = numberSetting(
	"chronicler.recall.neighborhoodMinutes",
	90,
	"Recall neighborhood minutes",
	"Minutes on each side of a hint match or a result when looking for nearby records. Only confident or adjacent results list neighbors.",
);
export const cfgChroniclerRecallDropRatio = numberSetting(
	"chronicler.recall.dropRatio",
	0.5,
	"Recall relevance drop ratio",
	"Mark a collapse in the trace if the best match falls below both the confidence threshold and this fraction of the current branch’s score. This does not prune branches.",
	0,
	1,
);
export const cfgChroniclerRecallConfidence = numberSetting(
	"chronicler.recall.confidence",
	0.6,
	"Recall confidence threshold",
	"Minimum absolute score before a matching record is treated as confident.",
	0,
	1,
);
export const cfgChroniclerRecallAtomMin = numberSetting(
	"chronicler.recall.atomMin",
	0.25,
	"Recall minimum atom score",
	"Minimum score for a direct result or a hint match. For nearby results, this minimum applies only in judge mode.",
	0,
	1,
);
export const cfgChroniclerRecallTieMargin = numberSetting(
	"chronicler.recall.tieMargin",
	0.1,
	"Recall tie margin",
	"Set the near-tie margin for early stopping and ambiguity across periods. In model and lexical modes it can also keep extra branches.",
	0,
	1,
);
export const cfgChroniclerRecallFrontierFactor = numberSetting(
	"chronicler.recall.frontierFactor",
	4,
	"Recall frontier multiplier",
	"Maximum retained search paths, expressed as a multiple of the beam width.",
);
export const cfgChroniclerRecallMaxHops = numberSetting(
	"chronicler.recall.maxHops",
	32,
	"Recall maximum hops",
	"Limit index nodes expanded separately for the query and the hint. This does not cap scans for nearby events or the number of ranking requests.",
);
export const cfgChroniclerRecallEvidenceChars = numberSetting(
	"chronicler.recall.evidenceChars",
	12000,
	"Recall evidence characters",
	"Caps only the body characters returned per match. Judge mode can still send the full body to its model for verification.",
);
export const cfgChroniclerRecallMaxNeighbors = numberSetting(
	"chronicler.recall.maxNeighbors",
	6,
	"Recall neighbor limit",
	"Maximum nearby record references per confident or adjacent result. Zero omits the references, but recall can still match nearby records.",
	0,
);
export const cfgChroniclerRecallCandidatePeriods = numberSetting(
	"chronicler.recall.candidatePeriods",
	5,
	"Recall candidate period limit",
	"Maximum suggested time periods when recall is ambiguous or when you search for periods instead of individual records.",
);
export const cfgChroniclerRecallQueryShare = numberSetting(
	"chronicler.recall.queryShare",
	0.25,
	"Recall query hop share",
	"Clip long queries or hints to this share of the ranking batch’s token budget. A larger share leaves less room for candidate text.",
	0.01,
	0.9,
);
export const cfgChroniclerRecallLabelShare = numberSetting(
	"chronicler.recall.labelShare",
	0.5,
	"Recall candidate label share",
	"Clip each candidate’s label using this share of the batch space left after the query. Its heading counts toward that share.",
	0.01,
	0.9,
);
export const cfgChroniclerRecallAdjacentShare = numberSetting(
	"chronicler.recall.adjacentShare",
	0.5,
	"Recall adjacent result share",
	"Share of slots initially reserved for nearby records. Zero reserves none but still ranks eligible records, which can fill spare slots.",
	0,
	1,
);
export const cfgChroniclerRecallConcurrency = numberSetting(
	"chronicler.recall.concurrency",
	2,
	"Recall ranking concurrency",
	"Maximum number of simultaneous ranking requests shared by the query and hint searches.",
);
export const cfgChroniclerRecallTraceLimit = numberSetting(
	"chronicler.recall.traceLimit",
	24,
	"Recall tool trace steps",
	"Maximum search steps shown in the recall tool’s trace. Zero hides the trace steps, not the search.",
	0,
);
export const cfgChroniclerRecallCliTraceLimit = numberSetting(
	"chronicler.recall.cliTraceLimit",
	200,
	"Recall CLI trace steps",
	"Maximum trace steps in the text report from npi chronicle recall. Zero hides the steps. JSON output still includes the full trace.",
	0,
);
export const cfgChroniclerRecallTraceCandidates = numberSetting(
	"chronicler.recall.traceCandidates",
	8,
	"Recall trace candidate limit",
	"Maximum candidates shown per step in the text trace. This neither limits the search nor shortens JSON output.",
);
export const cfgChroniclerIndexDiagnosticLimit = numberSetting(
	"chronicler.index.diagnosticLimit",
	50,
	"Index diagnostic display limit",
	"Cap the text report’s entries separately for nodes not regenerated and canonical record issues. Derived-view issues and JSON are not cut.",
);
export const cfgChroniclerIndexSummaryResponseMinTokens = numberSetting(
	"chronicler.index.summaryResponseMinTokens",
	512,
	"Minimum summary response tokens",
	"Minimum output-token allowance for a request to write an index summary.",
);
export const cfgChroniclerIndexSummaryResponseMultiplier = numberSetting(
	"chronicler.index.summaryResponseMultiplier",
	2,
	"Summary response budget multiplier",
	"Scale the overview and child-description token ceilings by this amount when allowing space for the model’s reply.",
	0.01,
);
export const cfgChroniclerIndexSummaryResponsePaddingTokens = numberSetting(
	"chronicler.index.summaryResponsePaddingTokens",
	256,
	"Summary response padding tokens",
	"Extra output tokens to allow after scaling the summary budget.",
	0,
);
export const cfgChroniclerRecallResponseMinTokens = numberSetting(
	"chronicler.recall.responseMinTokens",
	256,
	"Minimum ranking response tokens",
	"In model mode only, set the minimum output-token allowance requested per ranking batch. Judge mode uses a separate budget.",
);
export const cfgChroniclerRecallResponseTokensPerCandidate = numberSetting(
	"chronicler.recall.responseTokensPerCandidate",
	24,
	"Ranking response tokens per candidate",
	"In model mode only, add this many output tokens per candidate in each ranking batch, before adding padding and applying the minimum.",
);
export const cfgChroniclerRecallResponsePaddingTokens = numberSetting(
	"chronicler.recall.responsePaddingTokens",
	64,
	"Ranking response padding tokens",
	"In model mode only, add these output tokens once per ranking batch, after the per-candidate allowance and before applying the minimum.",
	0,
);
