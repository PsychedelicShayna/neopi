import { t } from "@oh-my-pi/pi-utils/i18n";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	findLeadingSlashCommandStart,
	findSlashArguments,
	getKeybindings,
	type ModelMentionCompletion,
	type SlashCommand,
} from "../index";
import { formatKeyHints, type KeybindingsManager } from "../app-keybindings";
import { applyEmojiCompletion, getEmojiSuggestions, isEmojiPrefix, tryEmojiInlineReplace } from "./emoji-autocomplete";
import { getGithubRefContext, getGithubRefSuggestions } from "./github-ref-autocomplete";
import {
	applyInternalUrlCompletion,
	getInternalUrlSuggestions,
	type InternalUrlCallerContext,
	isInternalUrlPrefix,
} from "./internal-url-autocomplete";
import {
	applyModelMentionCompletion,
	getModelMentionSuggestions,
	isModelMentionPrefix,
	type ModelMentionCandidateSource,
} from "./model-mention-autocomplete";
import { subsequenceMatch, subsequenceScore } from "../autocomplete";
import {
	type AgentMentionAnchor,
	type AgentMentionSource,
	resolveAgentMentionToken,
	insideQuotedFileReference,
	agentMentionPrefixAt,
	allowsAgentMentions,
} from "./agent-mention-syntax";

let emojiAutocompleteEnabled = true;

/** Set the process-wide emoji completion preference. */
export function setEmojiAutocompleteEnabled(enabled: boolean): void {
	emojiAutocompleteEnabled = enabled;
}

interface PromptActionDefinition {
	id: string;
	label: string;
	description: string;
	keywords: string[];
	execute: (prefix: string) => void;
}

interface PromptActionAutocompleteItem extends AutocompleteItem {
	actionId: string;
	execute: (prefix: string) => void;
}

interface PromptActionAutocompleteOptions {
	commands: SlashCommand[];
	basePath: string;
	/** Usage count per command name for frequency-ranked slash completions. */
	commandUsage?: (name: string) => number;
	/** Read the receiving session at lookup time, following focus and session replacement. */
	internalUrlCaller?: () => InternalUrlCallerContext;
	/** Session-scoped models available for `^` mentions. */
	modelMentions?: ModelMentionCandidateSource;
	/** Agent Hub agents offered ahead of files for `@` mentions, captured per typed `@`. */
	agentMentions?: AgentMentionSource;
	keybindings: KeybindingsManager;
	copyCurrentLine: () => void;
	copyPrompt: () => void;
	undo: (prefix: string) => void;
	moveCursorToMessageEnd: () => void;
	moveCursorToMessageStart: () => void;
	moveCursorToLineStart: () => void;
	moveCursorToLineEnd: () => void;
}

/**
 * File rows whose `@path` names a captured agent (listed or past the unfiltered cap) switch to
 * the quoted `@"path"` form, so accepting the file never reads as a mention of that agent.
 */
function distinctFromAgents(files: AutocompleteItem[], source: AgentMentionSource): AutocompleteItem[] {
	return files.map(file =>
		file.value.startsWith("@") &&
		!file.value.startsWith('@"') &&
		resolveAgentMentionToken(file.value.slice(1), name => source.knows(name)) !== undefined
			? { ...file, value: `@"${file.value.slice(1)}"` }
			: file,
	);
}

function isPromptActionItem(item: AutocompleteItem): item is PromptActionAutocompleteItem {
	return "actionId" in item && "execute" in item && typeof item.execute === "function";
}

function getPromptActionPrefix(textBeforeCursor: string): string | null {
	const hashIndex = textBeforeCursor.lastIndexOf("#");
	if (hashIndex === -1) return null;

	const query = textBeforeCursor.slice(hashIndex + 1);
	if (/[\s]/.test(query)) {
		return null;
	}

	return textBeforeCursor.slice(hashIndex);
}

function applyGithubRefCompletion(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	item: AutocompleteItem,
	prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } | null {
	if (!getGithubRefContext(prefix)) return null;
	const scheme: "pr" | "issue" | null = item.value.startsWith("pr://")
		? "pr"
		: item.value.startsWith("issue://")
			? "issue"
			: null;
	if (!scheme) return { lines, cursorLine, cursorCol };

	const currentLine = lines[cursorLine] || "";
	const liveContext = getGithubRefContext(currentLine.slice(0, cursorCol));
	if (!liveContext || (liveContext.qualifier && liveContext.qualifier !== scheme)) {
		return { lines, cursorLine, cursorCol };
	}

	return applyInternalUrlCompletion(
		lines,
		cursorLine,
		cursorCol,
		{ ...item, value: `${scheme}://${liveContext.number}` },
		liveContext.prefix,
	);
}

export class PromptActionAutocompleteProvider implements AutocompleteProvider {
	#commands: SlashCommand[];
	#baseProvider: CombinedAutocompleteProvider;
	#actions: PromptActionDefinition[];
	#internalUrlCaller: () => InternalUrlCallerContext;
	#modelMentions: ModelMentionCandidateSource | undefined;
	#agentMentions: AgentMentionSource | undefined;

	constructor(
		commands: SlashCommand[],
		basePath: string,
		actions: PromptActionDefinition[],
		commandUsage?: (name: string) => number,
		internalUrlCaller?: () => InternalUrlCallerContext,
		modelMentions?: ModelMentionCandidateSource,
		agentMentions?: AgentMentionSource,
	) {
		this.#commands = commands;
		this.#baseProvider = new CombinedAutocompleteProvider(commands, basePath, { commandUsage });
		this.#internalUrlCaller = internalUrlCaller ?? (() => ({ cwd: basePath }));
		this.#modelMentions = modelMentions;
		this.#agentMentions = agentMentions;
		this.#actions = actions;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
		onPartial?: (suggestions: { items: AutocompleteItem[]; prefix: string }) => void,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		if (signal?.aborted) return null;
		const textBeforeCursor = (lines[cursorLine] || "").slice(0, cursorCol);
		if (!this.#outranksModelMention(lines, cursorLine, textBeforeCursor)) {
			const modelMention = await this.#modelMentionSuggestions(textBeforeCursor, signal, onPartial);
			if (modelMention) return modelMention;
		}
		if (this.#isInSlashCommandArguments(lines, cursorLine, textBeforeCursor)) {
			const argumentSuggestions = await this.#baseProvider.getSuggestions(
				lines,
				cursorLine,
				cursorCol,
				signal,
				onPartial,
			);
			if (argumentSuggestions) return argumentSuggestions;
			const modelMention = await this.#modelMentionSuggestions(textBeforeCursor, signal, onPartial);
			if (modelMention) return modelMention;
			// No slash-argument completion for this input: preserve numeric
			// GitHub references and internal URLs while keeping prompt-action
			// tokens such as `#copy` literal.
			const githubRefSuggestions = getGithubRefSuggestions(textBeforeCursor);
			if (githubRefSuggestions) return githubRefSuggestions;
			return getInternalUrlSuggestions(textBeforeCursor, undefined, signal, this.#internalUrlCaller);
		}

		const githubRefSuggestions = getGithubRefSuggestions(textBeforeCursor);
		if (githubRefSuggestions) return githubRefSuggestions;
		const promptActionPrefix = getPromptActionPrefix(textBeforeCursor);
		if (promptActionPrefix) {
			const query = promptActionPrefix.slice(1).toLowerCase();
			const items = this.#actions
				.map(action => {
					const searchable = [action.label, action.description, ...action.keywords].join(" ").toLowerCase();
					if (!subsequenceMatch(query, searchable)) return null;
					return {
						value: action.label,
						label: action.label,
						description: action.description,
						actionId: action.id,
						execute: action.execute,
						score: subsequenceScore(query, searchable),
					} satisfies PromptActionAutocompleteItem & { score: number };
				})
				.filter(item => item !== null)
				.sort((a, b) => b.score - a.score)
				.map(({ score: _score, ...item }) => item);
			if (items.length > 0) {
				return { items, prefix: promptActionPrefix };
			}
		}

		const urlSuggestions = await getInternalUrlSuggestions(
			textBeforeCursor,
			undefined,
			signal,
			this.#internalUrlCaller,
		);
		if (urlSuggestions) return urlSuggestions;

		if (emojiAutocompleteEnabled) {
			const emojiSuggestions = getEmojiSuggestions(textBeforeCursor);
			if (emojiSuggestions) return emojiSuggestions;
		}

		return this.#withAgentMentionRows(lines, cursorLine, cursorCol, signal, onPartial);
	}

	/** The `@` file lookup, with the captured agent rows for that `@` listed ahead of its file rows. */
	async #withAgentMentionRows(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal: AbortSignal | undefined,
		onPartial: ((suggestions: { items: AutocompleteItem[]; prefix: string }) => void) | undefined,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		// A superseded lookup must not touch the capture a newer `@` keypress just made.
		if (signal?.aborted) return null;
		const mention = this.#agentMentionToken(lines, cursorLine, cursorCol);
		if (!mention) {
			this.#agentMentions?.release();
			return this.#baseProvider.getSuggestions(lines, cursorLine, cursorCol, signal, onPartial);
		}
		const source = this.#agentMentions!;
		const agents = source.rows(mention.anchor, mention.query);
		// The captured rows are ready now; the file walk may take a while.
		if (agents.length > 0) onPartial?.({ items: agents, prefix: mention.prefix });
		const files = await this.#baseProvider.getSuggestions(
			lines,
			cursorLine,
			cursorCol,
			signal,
			onPartial &&
				(partial =>
					onPartial({ items: [...agents, ...distinctFromAgents(partial.items, source)], prefix: partial.prefix })),
		);
		if (files) return { items: [...agents, ...distinctFromAgents(files.items, source)], prefix: files.prefix };
		return agents.length > 0 ? { items: agents, prefix: mention.prefix } : null;
	}

	/** The `@` token starting a word at the cursor, in a draft whose mentions address agents. */
	#agentMentionToken(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): { anchor: AgentMentionAnchor; query: string; prefix: string } | undefined {
		if (!this.#agentMentions) return undefined;
		const beforeCursor = (lines[cursorLine] || "").slice(0, cursorCol);
		if (insideQuotedFileReference(beforeCursor)) return undefined;
		const prefix = agentMentionPrefixAt(beforeCursor);
		if (prefix === undefined || !allowsAgentMentions(lines.join("\n"))) return undefined;
		return { anchor: { line: cursorLine, col: cursorCol - prefix.length }, query: prefix.slice(1), prefix };
	}

	beginAtMention(lines: string[], cursorLine: number, cursorCol: number): void {
		if (this.#agentMentionToken(lines, cursorLine, cursorCol)?.query === "") this.#agentMentions!.capture();
	}

	trySyncAgentMentionRows(lines: string[], cursorLine: number, cursorCol: number): AutocompleteItem[] | null {
		const mention = this.#agentMentionToken(lines, cursorLine, cursorCol);
		return mention ? this.#agentMentions!.rows(mention.anchor, mention.query) : null;
	}

	#isInSlashCommandArguments(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
		const leadingSlashStart = findLeadingSlashCommandStart(textBeforeCursor);
		if (leadingSlashStart === null || lines.slice(0, cursorLine).some(line => (line || "").trim() !== "")) {
			return false;
		}
		const args = findSlashArguments(this.#commands, textBeforeCursor.slice(leadingSlashStart));
		return args !== null && (!("allowArgs" in args.command) || args.command.allowArgs !== false);
	}

	#outranksModelMention(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
		return (
			this.#isInSlashCommandArguments(lines, cursorLine, textBeforeCursor) ||
			getGithubRefContext(textBeforeCursor) !== null ||
			getPromptActionPrefix(textBeforeCursor) !== null
		);
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
		onApplied?: () => void;
	} {
		const githubRefCompletion = applyGithubRefCompletion(lines, cursorLine, cursorCol, item, prefix);
		if (githubRefCompletion) return githubRefCompletion;
		if (prefix.startsWith("#") && isPromptActionItem(item)) {
			if (item.actionId === "undo") {
				return {
					lines,
					cursorLine,
					cursorCol,
					onApplied: () => item.execute(prefix),
				};
			}
			const currentLine = lines[cursorLine] || "";
			const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
			const afterCursor = currentLine.slice(cursorCol);
			const newLines = [...lines];
			newLines[cursorLine] = beforePrefix + afterCursor;
			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length,
				onApplied: () => item.execute(prefix),
			};
		}

		if (isModelMentionPrefix(prefix)) {
			return applyModelMentionCompletion(lines, cursorLine, cursorCol, item, prefix);
		}

		if (isInternalUrlPrefix(prefix)) {
			return applyInternalUrlCompletion(lines, cursorLine, cursorCol, item, prefix);
		}

		if (isEmojiPrefix(prefix)) {
			return applyEmojiCompletion(lines, cursorLine, cursorCol, item, prefix);
		}
		return this.#baseProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
	}

	getInlineHint(lines: string[], cursorLine: number, cursorCol: number): string | null {
		return this.#baseProvider.getInlineHint?.(lines, cursorLine, cursorCol) ?? null;
	}
	trySyncSlashCompletion(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null {
		return this.#baseProvider.trySyncSlashCompletion?.(textBeforeCursor) ?? null;
	}

	hasSlashArgumentCompletions(textBeforeCursor: string): boolean {
		return this.#baseProvider.hasSlashArgumentCompletions(textBeforeCursor);
	}

	/**
	 * `^` mention rows for the token at the cursor. While a discovery retry runs, the current
	 * rows go out as a partial and the result is recomputed once it settles; aborts when the
	 * editor queues a newer request.
	 */
	async #modelMentionSuggestions(
		textBeforeCursor: string,
		signal: AbortSignal | undefined,
		onPartial: ((suggestions: { items: AutocompleteItem[]; prefix: string }) => void) | undefined,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const mention = getModelMentionSuggestions(textBeforeCursor, this.#modelMentions);
		if (mention.kind !== "matched") return null;
		if (!mention.pending) return mention.suggestions;
		onPartial?.(mention.suggestions);
		await untilAborted(signal, mention.pending);
		const settled = getModelMentionSuggestions(textBeforeCursor, this.#modelMentions);
		return settled.kind === "matched" ? settled.suggestions : mention.suggestions;
	}

	trySyncModelMentionCompletion(lines: string[], cursorLine: number, cursorCol: number): ModelMentionCompletion {
		const textBeforeCursor = (lines[cursorLine] || "").slice(0, cursorCol);
		if (this.#outranksModelMention(lines, cursorLine, textBeforeCursor)) return { kind: "unhandled" };
		return getModelMentionSuggestions(textBeforeCursor, this.#modelMentions);
	}
	trySyncInlineReplace(textBeforeCursor: string): { replaceLen: number; insert: string } | null {
		if (!emojiAutocompleteEnabled) return null;
		return tryEmojiInlineReplace(textBeforeCursor);
	}
}

export function createPromptActionAutocompleteProvider(
	options: PromptActionAutocompleteOptions,
): PromptActionAutocompleteProvider {
	const editorKeybindings = getKeybindings();
	const actions: PromptActionDefinition[] = [
		{
			id: "copy-line",
			label: t("overlays.prompt_action_autocomplete.copy_line"),
			description: formatKeyHints(options.keybindings.getKeys("app.clipboard.copyLine")),
			keywords: ["copy", "line", "clipboard", "current"],
			execute: options.copyCurrentLine,
		},
		{
			id: "copy-prompt",
			label: t("overlays.prompt_action_autocomplete.copy_prompt"),
			description: formatKeyHints(options.keybindings.getKeys("app.clipboard.copyPrompt")),
			keywords: ["copy", "prompt", "clipboard", "message"],
			execute: options.copyPrompt,
		},
		{
			id: "undo",
			label: t("overlays.prompt_action_autocomplete.undo"),
			description: formatKeyHints(editorKeybindings.getKeys("tui.editor.undo")),
			keywords: ["undo", "revert", "edit", "history"],
			execute: options.undo,
		},
		{
			id: "cursor-message-end",
			label: t("overlays.prompt_action_autocomplete.cursor_message_end"),
			description: t("overlays.prompt_action_autocomplete.current_message"),
			keywords: ["move", "cursor", "message", "end", "prompt", "last", "bottom"],
			execute: options.moveCursorToMessageEnd,
		},
		{
			id: "cursor-message-start",
			label: t("overlays.prompt_action_autocomplete.cursor_message_start"),
			description: t("overlays.prompt_action_autocomplete.current_message"),
			keywords: ["move", "cursor", "message", "start", "beginning", "prompt", "first", "top"],
			execute: options.moveCursorToMessageStart,
		},
		{
			id: "cursor-line-start",
			label: t("overlays.prompt_action_autocomplete.cursor_line_start"),
			description: formatKeyHints(editorKeybindings.getKeys("tui.editor.cursorLineStart")),
			keywords: ["move", "cursor", "line", "start", "beginning", "home"],
			execute: options.moveCursorToLineStart,
		},
		{
			id: "cursor-line-end",
			label: t("overlays.prompt_action_autocomplete.cursor_line_end"),
			description: formatKeyHints(editorKeybindings.getKeys("tui.editor.cursorLineEnd")),
			keywords: ["move", "cursor", "line", "end"],
			execute: options.moveCursorToLineEnd,
		},
	];

	return new PromptActionAutocompleteProvider(
		options.commands,
		options.basePath,
		actions,
		options.commandUsage,
		options.internalUrlCaller,
		options.modelMentions,
		options.agentMentions,
	);
}
