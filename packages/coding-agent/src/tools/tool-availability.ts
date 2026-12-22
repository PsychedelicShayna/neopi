/** Safe, localizable explanations from built-in tool gates and factories. Never include provider or host details. */
export type ToolUnavailableReason =
	| "switch-off"
	| "no-usable-judge"
	| "unsupported-host"
	| "no-eval-backend"
	| "session-restriction"
	| "task-depth";
