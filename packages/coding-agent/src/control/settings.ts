/**
 * Control-socket settings (issue #171).
 *
 * `control.enabled` publishes the socket. `control.approvals` (default off)
 * lets a control connection answer a mounted approval once by id. The pane owns
 * the approval handler. `control.secretInput` (default off) gates secret login prompts.
 */
import { register } from "../config/registry";

export const cfgControlEnabled = register({
	id: "control.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Control",
		label: "Control socket",
		description:
			"Open a local control socket at startup on supported hosts. Only clients under your OS user can connect. --no-control-socket overrides this setting.",
	},
});

export const cfgControlApprovals = register({
	id: "control.approvals",
	globalOnly: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Control",
		label: "Control approvals",
		description:
			"Let control clients answer individual tool approvals by dialog ID or edit protected settings, including control.secretInput. Does not change auto-approval rules.",
	},
});

export const cfgControlSecretInput = register({
	id: "control.secretInput",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Control",
		label: "Control secret input",
		description:
			"Off blocks credential reads and secret login answers, not credential writes. A client with control.approvals can turn this setting on.",
	},
});

/** Settings a control client must not weaken unless control.approvals is already on. */
export const APPROVAL_GATED_SETTINGS: readonly string[] = [
	"tools.approvalMode",
	"tools.approval",
	"control.approvals",
	"control.secretInput",
];
