/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Glob: `Glob  25 files · in src`, then the files: a few as path rows, more
 * as wrapped chips; limits and skipped paths in one quiet footnote.
 *
 * Terminal look: `glob` (`src/ui/styles/tools/glob.ts`): a head line and a
 * branch tree of paths with file-type icons.
 */
import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { formatFullOutputReference, type OutputMeta } from "../../tools/output-meta-format";
import type { TspText } from "@oh-my-pi/pi-wire";
import type { ToolHead, ToolPresenter, ToolView } from "./contract";
import { toPathList } from "../../utils/render-utils";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";
import { countText, FileChip, FileRow, inlineErrorView, StatsFoot } from "./search-common";

/** The args glob shows. */
export interface GlobArgs {
	readonly pattern?: string;
	readonly path?: string | string[];
	/** Pre-`path` argument name; kept so historical transcripts still show their scope. */
	readonly paths?: string | string[];
	readonly limit?: number;
}

/** Result details glob reports. */
export interface GlobDetails {
	readonly fileCount?: number;
	readonly files?: readonly string[];
	readonly error?: string;
	readonly scopePath?: string;
	readonly resultLimitReached?: number;
	readonly timedOut?: boolean;
 readonly truncated?: boolean;
 readonly meta?: OutputMeta;
	readonly missingPaths?: readonly string[];
	readonly truncation?: {
		readonly truncatedBy?: string;
		readonly artifactId?: string;
	};
	/** The checkout the paths are relative to (links them). */
	readonly cwd?: string;
}

/** Most files listed as rows; more wrap as chips. */
const LIST_MAX = 6;
/** Body rows shown while collapsed. */
const PREVIEW_LINES = 8;

/** Terminal facts of the `glob` look. */
export type GlobTerm = {
	readonly look: "glob";
	/** The view is a result (not the pending call). */
	readonly result?: boolean;
	/** The call named a path: results show it after the title. */
	readonly target?: boolean;
	/** Listed paths. */
	readonly files?: readonly string[];
	/** The paths came from plain text output (no icons). */
	readonly plain?: boolean;
	/** Notes under the list, one row each. */
	readonly notes?: readonly string[];
	/** The empty-result message. */
	readonly empty?: string;
	/** The empty message stands alone, without the head line (plain-text results). */
	readonly headless?: boolean;
	/** A failed search's message. */
	readonly error?: string;
	/** The checkout the listed paths are relative to: files link. */
	readonly cwd?: string;
};

/** `limit:50` for a call that caps its results. */
function limitMeta(args: GlobArgs | undefined): TspText[] {
	return args?.limit !== undefined ? [`limit:${args.limit}`] : [];
}

/** The searched paths as one label (`src, test`); empty when the call names none. */
function scopeLabel(args: GlobArgs | undefined): string {
	return toPathList(args?.path ?? args?.paths).join(", ");
}

function globHead(args: GlobArgs | undefined, meta: readonly TspText[]): ToolHead {
	return {
		title: "Glob",
		target: scopeLabel(args) || "*",
		targetKind: "pattern",
		meta,
	};
}

function truncationNote(details: GlobDetails): string | undefined {
 const parts: string[] = [];
 const limit = details.resultLimitReached ?? details.meta?.limits?.resultLimit?.reached;
 const truncation = details.truncation ?? details.meta?.truncation;
 if (limit) parts.push(t("tools.glob.result_limit", { count: limit }));
 if (truncation) parts.push(t(truncation.truncatedBy === "lines" ? "tools.common.line_limit" : "tools.common.size_limit"));
 const id = truncation?.artifactId ?? details.meta?.truncation?.artifactId;
 if (id) parts.push(formatFullOutputReference(id, undefined, getLocale()));
 return parts.length ? t("tools.glob.truncated_reason", { reason: parts.join(", ") }) : undefined;
}

function fileList(files: readonly string[], cwd?: string) {
	if (files.length <= LIST_MAX) {
		return (
			<col role="omp.tool.files" gap="none">
				{files.map(file => (
					<FileRow id={file} path={file} cwd={cwd} />
				))}
			</col>
		);
	}
	return (
		<row role="omp.tool.files" gap="xs" wrap>
			{files.map(file => (
				<FileChip path={file} />
			))}
		</row>
	);
}

export const globPresenter: ToolPresenter<GlobArgs, GlobDetails> = {
	inline: true,
	merge: true,
	call(args) {
		return {
			head: globHead(args, limitMeta(args)),
			term: { look: "glob" } satisfies GlobTerm,
		};
	},
	result(result, _state, args): ToolView {
		const details = result.details;
		if (result.isError || details?.error) {
			const message = details?.error || resultText(result) || t("tools.common.unknown_error");
			return inlineErrorView(globHead(args, limitMeta(args)), message, {
				term: { look: "glob", result: true, error: message } satisfies GlobTerm,
			});
		}
		const head = (meta: TspText[], extra?: Partial<ToolHead>): ToolHead => ({
			...globHead(args, meta),
			...extra,
		});
		if (details?.fileCount === undefined) {
			const text = resultText(result);
			const files = text.split("\n").filter(line => line.trim() !== "");
			if (!text || text === "No files found" || files.length === 0) {
				return {
					head: head([t("tools.common.no_files_count")]),
					tone: "warning",
					term: {
						look: "glob",
						result: true,
						target: scopeLabel(args) !== "",
						empty: t("tools.common.no_files"),
						headless: true,
					} satisfies GlobTerm,
				};
			}
			return {
				head: head([countText(files.length, "file")]),
				preview: { lines: PREVIEW_LINES },
				body: fileList(files),
				term: {
					look: "glob",
					result: true,
					target: scopeLabel(args) !== "",
					files,
					plain: true,
				} satisfies GlobTerm,
			};
		}
		const files = details.files ?? [];
		const missing = details.missingPaths ?? [];
		const notes = [
			truncationNote(details),
			missing.length > 0 ? t("tools.common.missing", { paths: missing.join(", ") }) : undefined,
		];
		const rowNotes = notes.filter((note): note is string => note !== undefined);
		const meta: TspText[] = [countText(details.fileCount, "file")];
		if (details.scopePath) meta.push(t("tools.common.scope", { path: details.scopePath }));
		const truncated = Boolean(details.truncated || details.resultLimitReached || details.truncation || details.meta?.truncation || details.meta?.limits?.resultLimit);
 const timedOut = details.timedOut || (details.fileCount === 0 && truncated);
		const extra: Partial<ToolHead> = {
			...(timedOut ? { note: t("tools.common.timed_out") } : {}),
			...(truncated && !timedOut ? { badges: [{ text: t("tools.common.truncated"), tone: "warning" as const }] } : {}),
		};
		if (details.fileCount === 0) {
			return {
				head: head(meta, extra),
				tone: "warning",
				body: <StatsFoot notes={notes} />,
				term: {
					look: "glob",
					result: true,
					target: scopeLabel(args) !== "",
					empty: t(timedOut ? "tools.glob.no_matches_timeout" : "tools.common.no_files"),
					notes: rowNotes,
				} satisfies GlobTerm,
			};
		}
		return {
			head: head(meta, extra),
			preview: { lines: PREVIEW_LINES },
			body: [fileList(files, details.cwd), <StatsFoot notes={notes} />],
			term: {
				look: "glob",
				result: true,
				target: scopeLabel(args) !== "",
				files,
				notes: rowNotes,
				...(details.cwd ? { cwd: details.cwd } : {}),
			} satisfies GlobTerm,
		};
	},
};

registerToolPresenter("glob", globPresenter);
