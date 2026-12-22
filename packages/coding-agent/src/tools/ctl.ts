/**
 * Native `ctl` tool so an agent, including a live-mode orchestrator, drives
 * other running sessions without tmux send-keys (issue #171).
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";

import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import ctlDescription from "../prompts/tools/ctl.md" with { type: "text" };
import { ctlFail, ctlList, ctlRpc, ctlSend, ctlState, withCtlCaller, withCtlIo } from "../cli/ctl-cli";
import { currentControlCaller } from "../control/host";

const ctlSchema = type({
	op: type(
		"'list' | 'state' | 'send' | 'input' | 'steer' | 'follow_up' | 'abort' | 'esc' | 'slash' | 'action' | 'keys' | 'dialogs' | 'dialog_answer' | 'settings' | 'rpc'",
	).describe("Control operation. list discovers sessions; state reads a snapshot; rpc sends a named command."),
	"target?": type("string").describe(
		"Default self; ignored by list. Instance ID or unique prefix (4+), session ID, pane, pid:<pid>, title or cwd.",
	),
	"text?": type("string").describe(
		"Message for send/steer/follow_up, input text, slash command, one key for keys, or settings path (omit for approval status).",
	),
	"rpcType?": type("string").describe("rpc command name; defaults to get_state."),
	"actionId?": type("string").describe("action keybinding ID, e.g. app.model.select; defaults to text."),
	"dialogId?": type("string").describe("dialog_answer: ID of an open dialog from dialogs."),
	"answer?": type("unknown").describe('dialog_answer: value for that dialog, e.g. {index:0}, a string or "cancel".'),
	"params?": type("unknown").describe(
		'rpc: JSON object of command fields, e.g. {"level":"high"} for set_thinking_level; defaults to {}.',
	),
});

interface CtlDetails {
	status: "dispatched" | "completed" | "failed";
	exitCode: number;
	diagnosticsOnly?: true;
}

export class CtlTool implements AgentTool<typeof ctlSchema, CtlDetails> {
	readonly name = "ctl";
	readonly label = "Control";
	get description(): string {
		return renderPromptAsset("tools/ctl.md", ctlDescription, {});
	}
	readonly parameters = ctlSchema;

	constructor(private readonly getSessionId?: () => string | null) {}

	async execute(
		_toolCallId: string,
		raw: typeof ctlSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<CtlDetails>> {
		signal?.throwIfAborted();
		const target = raw.target ?? "self";
		const stdout: string[] = [];
		const stderr: string[] = [];
		let dispatched = false;
		const sessionId = this.getSessionId?.();
		const caller = sessionId ? currentControlCaller(sessionId) : null;
		const exitCode = await withCtlCaller(caller, () =>
			withCtlIo(
				{
					stdout: text => stdout.push(text),
					stderr: text => stderr.push(text),
					dispatched: () => {
						dispatched = true;
					},
				},
				async () => {
					try {
						return await this.#run(raw, target, signal);
					} catch (error) {
						if (signal?.aborted) throw error;
						return ctlFail(error);
					}
				},
			),
		);
		const status = exitCode !== 0 ? "failed" : dispatched ? "dispatched" : "completed";
		const content: AgentToolResult<CtlDetails>["content"] = [];
		if (stdout.length) content.push({ type: "text", text: stdout.join("") });
		if (stderr.length) content.push({ type: "text", text: stderr.join("") });
		content.push({ type: "text", text: `ctl: ${status}` });
		return {
			content,
			details: { status, exitCode, ...(!stdout.length && { diagnosticsOnly: true as const }) },
			...(exitCode !== 0 ? { isError: true } : {}),
		};
	}

	#run(raw: typeof ctlSchema.infer, target: string, signal?: AbortSignal): Promise<number> {
		const text = raw.text ?? "";
		switch (raw.op) {
			case "list":
				return ctlList(true, signal);
			case "state":
				return ctlState(target, true, signal);
			case "abort":
			case "esc":
			case "dialogs":
				return ctlRpc(target, raw.op, {}, true, signal);
			case "action":
				return ctlRpc(target, "action", { actionId: raw.actionId ?? text }, true, signal);
			case "keys":
				return ctlRpc(target, "keys", { keys: [{ key: text }] }, true, signal);
			case "dialog_answer":
				return ctlRpc(target, "dialog_answer", { dialogId: raw.dialogId ?? "", answer: raw.answer }, true, signal);
			case "settings":
				return ctlRpc(target, "settings_get", { path: raw.text }, true, signal);
			case "rpc":
				return ctlRpc(
					target,
					raw.rpcType ?? "get_state",
					(raw.params ?? {}) as Record<string, unknown>,
					true,
					signal,
				);
			default:
				return ctlSend(target, text, raw.op === "send" ? "prompt" : raw.op, true, signal);
		}
	}
}
