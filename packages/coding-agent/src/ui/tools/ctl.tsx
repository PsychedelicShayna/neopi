/** @jsxImportSource @oh-my-pi/pi-tui */
import { cleanText } from "./agent-common";
import { defaultPresenter } from "./default";
import { registerToolPresenter } from "./registry";

interface CtlDetails {
	readonly status?: "dispatched" | "completed" | "failed";
	readonly diagnosticsOnly?: boolean;
}

/** Control publishes stdout first, then stderr and dispatch status. Only stdout is data. */
registerToolPresenter<unknown, CtlDetails>("ctl", {
	merge: true,
	call(args, state) {
		const view = defaultPresenter.call!(args, state);
		return { ...view, head: { ...view?.head, title: "Control" } };
	},
	result(result, state, args) {
		const blocks = result.content.filter(block => block.type === "text").map(block => cleanText(block.text ?? ""));
		const split = result.details?.status !== undefined;
		const output = !split ? blocks.join("\n") : result.details?.diagnosticsOnly ? "" : (blocks.shift() ?? "");
		const diagnostics = split ? blocks.join("\n").trimEnd() : "";
		const view = defaultPresenter.result!({ ...result, content: [{ type: "text", text: output }] }, state, args);
		return {
			...view,
			head: { ...view?.head, title: "Control" },
			body: diagnostics ? [view?.body, <ansi role="omp.ctl.diagnostics" text={diagnostics} />] : view?.body,
		};
	},
});
