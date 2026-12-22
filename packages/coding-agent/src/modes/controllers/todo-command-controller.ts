import * as fs from "node:fs/promises";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { AgentViewSession } from "../../session/agent-session-handle";
import {
	applyOpsToPhases,
	getLatestTodoPhasesFromEntries,
	markdownToPhases,
	phasesToMarkdown,
	resolveTodoMarkdownPath,
} from "../../tools/todo";
import type { TodoPhase } from "../../tools/details/todo";
import {
	findPhaseFuzzy,
	findTaskFuzzy,
	titleCaseSentence,
	titleCaseWords,
	tokenize,
} from "../../slash-commands/helpers/todo";
import { copyToClipboard } from "../../utils/clipboard";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";
import type { InteractiveModeContext } from "../types";
import { feedback } from "../view-model/chrome/status-notice";

const usage = () =>
	[
		t("overlays.todo_command_controller.usage"),
		t("overlays.todo_command_controller.help_show"),
		t("overlays.todo_command_controller.help_edit"),
		t("overlays.todo_command_controller.help_copy"),
		t("overlays.todo_command_controller.help_expand"),
		t("overlays.todo_command_controller.help_collapse"),
		t("overlays.todo_command_controller.help_export"),
		t("overlays.todo_command_controller.help_import"),
		t("overlays.todo_command_controller.help_append"),
		t("overlays.todo_command_controller.help_start"),
		t("overlays.todo_command_controller.help_done"),
		t("overlays.todo_command_controller.help_drop"),
		t("overlays.todo_command_controller.help_remove"),
	].join("\n");

// =============================================================================
// Build system reminder
// =============================================================================

function buildSystemReminder(action: string, phases: TodoPhase[], removed = false): string {
	const md = phases.length === 0 ? "(empty)" : phasesToMarkdown(phases).trimEnd();
	const lines = ["<system-reminder>", `The user manually modified the todo list (${action}).`];
	if (removed) {
		lines.push(
			phases.length === 0
				? "The user intentionally cleared the todo list. Do NOT recreate or re-populate it unless the user explicitly asks; continue the current request without a todo list."
				: "The user intentionally removed the entries no longer shown below. Do NOT re-add them unless the user explicitly asks.",
		);
	}
	lines.push("Current todo list:", "", md, "</system-reminder>");
	return lines.join("\n");
}

export class TodoCommandController {
	constructor(private readonly ctx: InteractiveModeContext) {}

	/**
	 * True latest todo state for the user-facing /todo verbs. Reads from session
	 * entries or falls back to the session's state; `session` defaults to the
	 * main session the editing verbs commit to.
	 */
	#currentPhases(session: AgentViewSession = this.ctx.session): TodoPhase[] {
		const fromEntries = getLatestTodoPhasesFromEntries(session.sessionManager.getBranch());
		if (fromEntries.length > 0) return fromEntries;
		return session.getTodoPhases();
	}

	async handleTodoCommand(args: string, target?: AgentViewSession): Promise<void> {
		if (target && this.ctx.viewSession !== target) return;
		const trimmed = args.trim();
		if (!trimmed) {
			this.#showCurrent();
			return;
		}

		const spaceIdx = trimmed.search(/\s/);
		const verb = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
		const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

		switch (verb) {
			case "expand":
				if (target) {
					await this.ctx.reloadTodos(target);
					if (this.ctx.viewSession !== target) return;
				}
				this.ctx.setTodoExpanded(true);
				return;
			case "collapse":
				if (this.ctx.todoExpanded) this.ctx.toggleTodoExpansion();
				return;
			case "edit":
				await this.#editInExternalEditor(target);
				return;
			case "copy":
				await this.#copyMarkdown();
				return;
			case "export":
				await this.#exportToFile(rest);
				return;
			case "import":
				await this.#importFromFile(rest);
				return;
			case "help":
			case "?":
				this.ctx.showStatus(usage());
				return;
			case "append":
				this.#append(rest);
				return;
			case "start":
				this.#start(rest);
				return;
			case "done":
				this.#mutateStatus(rest, "completed");
				return;
			case "drop":
				this.#mutateStatus(rest, "abandoned");
				return;
			case "rm":
				this.#remove(rest);
				return;
			default:
				this.ctx.showError(
					t("overlays.todo_command_controller.unknown_verb", { part1: `${verb}`, part2: `${usage()}` }),
				);
		}
	}

	/** Bare `/todo`: the viewed session's list (a focused subagent's, else main's). */
	#showCurrent(): void {
		const phases = this.#currentPhases(this.ctx.viewSession);
		if (phases.length === 0) {
			this.ctx.showStatus(t("overlays.todo_command_controller.none"));
			return;
		}
		this.ctx.showStatus(phasesToMarkdown(phases).trimEnd());
	}

	async #copyMarkdown(): Promise<void> {
		const phases = this.#currentPhases();
		if (phases.length === 0) {
			this.ctx.showWarning(t("overlays.todo_command_controller.nothing_to_copy"));
			return;
		}
		try {
			await copyToClipboard(phasesToMarkdown(phases));
			this.ctx.showStatus("Copied todos as Markdown to clipboard.", feedback.receipt);
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	#resolveTodoPath(rest: string): string {
		return resolveTodoMarkdownPath(rest, this.ctx.sessionManager.getCwd());
	}

	async #exportToFile(rest: string): Promise<void> {
		const phases = this.#currentPhases();
		if (phases.length === 0) {
			this.ctx.showWarning(t("overlays.todo_command_controller.nothing_to_export"));
			return;
		}
		try {
			const target = this.#resolveTodoPath(rest);
			await fs.writeFile(target, phasesToMarkdown(phases), "utf8");
			this.ctx.showStatus(`Wrote todos to ${target}`, feedback.receipt);
		} catch (error) {
			this.ctx.showError(
				t("overlays.todo_command_controller.write_failed", {
					part1: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	async #importFromFile(rest: string): Promise<void> {
		let source = "";
		let content: string;
		try {
			source = this.#resolveTodoPath(rest);
			content = await fs.readFile(source, "utf8");
		} catch (error) {
			this.ctx.showError(
				t("overlays.todo_command_controller.read_failed", {
					part1: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return;
		}
		const { phases, errors } = markdownToPhases(content);
		if (errors.length > 0) {
			this.ctx.showError(
				t("overlays.todo_command_controller.parse_failed", { part1: `${source}`, part2: `${errors.join("\n  ")}` }),
			);
			return;
		}
		this.#commit(phases, `/todo import ${source}`);
		const taskCount = phases.reduce((sum, p) => sum + p.tasks.length, 0);
		this.ctx.showStatus(
			t("overlays.todo_command_controller.imported", {
				part1: `${phases.length}`,
				part2: `${taskCount}`,
				part3: `${source}`,
			}),
		);
	}

	// ------------------------------------------------------------- append

	#append(rest: string): void {
		const tokens = tokenize(rest);
		if (tokens.length === 0) {
			this.ctx.showError(t("overlays.todo_command_controller.append_usage"));
			return;
		}

		const current = this.#currentPhases();
		let phaseName: string | undefined;
		let content: string;

		if (tokens.length === 1) {
			content = tokens[0];
		} else {
			phaseName = tokens[0];
			content = tokens.slice(1).join(" ");
		}

		const next = current.map(phase => ({ ...phase, tasks: phase.tasks.slice() }));
		let targetPhase: TodoPhase | undefined;

		if (phaseName) {
			targetPhase = findPhaseFuzzy(next, phaseName);
			if (!targetPhase) {
				targetPhase = { name: titleCaseWords(phaseName), tasks: [] };
				next.push(targetPhase);
			}
		} else if (next.length > 0) {
			targetPhase = next[next.length - 1];
		} else {
			targetPhase = { name: "Todos", tasks: [] };
			next.push(targetPhase);
		}

		const finalContent = titleCaseSentence(content);
		targetPhase.tasks.push({
			content: finalContent,
			status: "pending",
		});

		this.#commit(next, `/todo append → ${targetPhase.name}`);
		this.ctx.showStatus(`Appended to ${targetPhase.name}: ${finalContent}`, feedback.state);
	}

	// ------------------------------------------------------------- start / done / drop / rm

	#start(rest: string): void {
		if (!rest) {
			this.ctx.showError(t("overlays.todo_command_controller.start_usage"));
			return;
		}
		const current = this.#currentPhases();
		const hit = findTaskFuzzy(current, rest);
		if (!hit) {
			this.ctx.showError(t("overlays.todo_command_controller.task_not_found", { part1: `${rest}` }));
			return;
		}
		const { phases, errors } = applyOpsToPhases(current, [{ op: "start", task: hit.task.content }]);
		if (errors.length > 0) {
			this.ctx.showError(errors.join("; "));
			return;
		}
		this.#commit(phases, `/todo start ${hit.task.content}`);
		this.ctx.showStatus(`Started: ${hit.task.content}`, feedback.state);
	}

	#mutateStatus(rest: string, target: "completed" | "abandoned"): void {
		const op = target === "completed" ? "done" : "drop";
		const current = this.#currentPhases();
		const trimmed = rest.trim();
		if (!trimmed) {
			// no-arg: apply to all. The tool refuses a bare done/drop, so every task is named.
			const all = current.flatMap(phase => phase.tasks.map(task => task.content));
			const { phases, errors } =
				all.length > 0 ? applyOpsToPhases(current, [{ op, task: all }]) : { phases: current, errors: [] };
			if (errors.length > 0) {
				this.ctx.showError(errors.join("; "));
				return;
			}
			this.#commit(phases, `/todo ${op} (all)`);
			this.ctx.showStatus(`Marked all tasks ${target}.`, feedback.state);
			return;
		}

		const taskHit = findTaskFuzzy(current, trimmed);
		if (taskHit) {
			const { phases, errors } = applyOpsToPhases(current, [{ op, task: taskHit.task.content }]);
			if (errors.length > 0) {
				this.ctx.showError(errors.join("; "));
				return;
			}
			this.#commit(phases, `/todo ${op} ${taskHit.task.content}`);
			this.ctx.showStatus(`Marked ${target}: ${taskHit.task.content}`, feedback.state);
			return;
		}

		const phaseHit = findPhaseFuzzy(current, trimmed);
		if (phaseHit) {
			const { phases, errors } = applyOpsToPhases(current, [{ op, phase: phaseHit.name }]);
			if (errors.length > 0) {
				this.ctx.showError(errors.join("; "));
				return;
			}
			this.#commit(phases, `/todo ${op} ${phaseHit.name}`);
			this.ctx.showStatus(`Marked phase ${phaseHit.name} ${target}.`, feedback.state);
			return;
		}

		this.ctx.showError(t("overlays.todo_command_controller.task_phase_not_found", { part1: `${trimmed}` }));
	}

	#remove(rest: string): void {
		const current = this.#currentPhases();
		const trimmed = rest.trim();
		if (!trimmed) {
			this.#commit([], "/todo rm (all)", { removed: true });
			this.ctx.showStatus("Cleared all todos.", feedback.state);
			return;
		}
		const taskHit = findTaskFuzzy(current, trimmed);
		if (taskHit) {
			const { phases, errors } = applyOpsToPhases(current, [{ op: "rm", task: taskHit.task.content }]);
			if (errors.length > 0) {
				this.ctx.showError(errors.join("; "));
				return;
			}
			this.#commit(phases, `/todo rm ${taskHit.task.content}`, { removed: true });
			this.ctx.showStatus(`Removed: ${taskHit.task.content}`, feedback.state);
			return;
		}
		const phaseHit = findPhaseFuzzy(current, trimmed);
		if (phaseHit) {
			const { phases, errors } = applyOpsToPhases(current, [{ op: "rm", phase: phaseHit.name }]);
			if (errors.length > 0) {
				this.ctx.showError(errors.join("; "));
				return;
			}
			this.#commit(phases, `/todo rm ${phaseHit.name}`, { removed: true });
			this.ctx.showStatus(`Removed phase: ${phaseHit.name}`, feedback.state);
			return;
		}
		this.ctx.showError(t("overlays.todo_command_controller.task_phase_not_found", { part1: `${trimmed}` }));
	}

	// ------------------------------------------------------------- editor

	async #editInExternalEditor(target?: AgentViewSession): Promise<void> {
		const env = this.ctx.session.environment.snapshot();
		const editorCmd = getEditorCommand(env);
		if (!editorCmd) {
			this.ctx.showWarning(t("interactive.editor.unconfigured"));
			return;
		}

		const sessionId = target?.sessionId;
		const current = this.#currentPhases(target);
		const initialMarkdown =
			current.length > 0 ? phasesToMarkdown(current) : "# Todos\n- [ ] (replace this with your tasks)\n";

		try {
			const result = await this.ctx.suspend(() =>
				openInEditor(editorCmd, initialMarkdown, { extension: ".todo.md", env }),
			);
			if (result === null) {
				this.ctx.showWarning(t("overlays.todo_command_controller.editor_no_save"));
				return;
			}
			const { phases: parsed, errors } = markdownToPhases(result);
			if (errors.length > 0) {
				this.ctx.showError(
					t("overlays.todo_command_controller.markdown_invalid", { part1: `${errors.join("\n  ")}` }),
				);
				return;
			}
			if (target) {
				if (this.ctx.viewSession !== target || target.sessionId !== sessionId) return;
				await target.commitUserTodoEdit(parsed, buildSystemReminder("/todo edit", parsed));
				if (this.ctx.viewSession !== target) return;
				await this.ctx.reloadTodos(target);
			} else {
				this.#commit(parsed, "/todo edit");
			}
			const taskCount = parsed.reduce((sum, p) => sum + p.tasks.length, 0);
			this.ctx.showStatus(
				t("overlays.todo_command_controller.editor_updated", { part1: `${parsed.length}`, part2: `${taskCount}` }),
			);
		} catch (error) {
			this.ctx.showWarning(
				t("overlays.todo_command_controller.editor_failed", {
					part1: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	#commit(nextPhases: TodoPhase[], action: string, opts?: { removed?: boolean }): void {
		// Removals carry explicit intent so the agent does not rebuild the
		// cleared/removed items on its next turn (issue #5258).
		this.ctx.session.commitUserTodoEdit(nextPhases, buildSystemReminder(action, nextPhases, opts?.removed ?? false));
		this.ctx.setTodos(nextPhases);
	}
}
