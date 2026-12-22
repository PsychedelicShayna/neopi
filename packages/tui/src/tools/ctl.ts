import { sanitizeText } from "@oh-my-pi/pi-utils";
import { Text } from "../components/text";
import { ansi } from "../native/describe";
import { replaceTabs } from "../render/render-utils";
import { Container } from "../tui";
import { describeDefaultToolExecution, renderDefaultToolExecution } from "./default-renderer";
import type { RenderResultOptions, ToolRenderer, ToolRenderResult } from "./renderer";

interface CtlDetails {
	status: "dispatched" | "completed" | "failed";
	diagnosticsOnly?: boolean;
}

/** stdout, diagnostics and the model-facing status are separate blocks. Only stdout belongs in the JSON viewer. */
function ctlResult(result: ToolRenderResult<CtlDetails>, options: RenderResultOptions, args: unknown) {
	const blocks = result.content
		.filter(block => block.type === "text")
		.map(block => replaceTabs(sanitizeText(block.text ?? "")));
	const output = result.details?.diagnosticsOnly
		? ""
		: result.details?.status
			? (blocks.shift() ?? "")
			: blocks.join("\n");
	const extra = result.details?.status ? blocks.join("\n").trimEnd() : "";
	return { input: { label: "Control", args, options, result: { output, isError: result.isError } }, extra };
}

export const ctlToolRenderer: ToolRenderer<unknown, CtlDetails> = {
	mergeCallAndResult: true,
	renderCall(args, options, theme) {
		return renderDefaultToolExecution({ label: "Control", args, options }, theme);
	},
	renderResult(result, options, theme, args) {
		const { input, extra } = ctlResult(result, options, args);
		const card = renderDefaultToolExecution(input, theme);
		if (!extra) return card;
		const output = new Container();
		output.addChild(card);
		output.addChild(new Text(extra, 0, 0));
		return output;
	},
	describeCall(args, options) {
		return describeDefaultToolExecution({ label: "Control", args, options });
	},
	describeResult(result, options, args) {
		const { input, extra } = ctlResult(result, options, args);
		const card = describeDefaultToolExecution(input);
		return extra ? { ...card, body: [...(card.body ?? []), ansi(extra)] } : card;
	},
};
