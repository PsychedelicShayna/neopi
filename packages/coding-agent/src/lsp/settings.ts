/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

// LSP
export const cfgLspEnabled = register({
	id: "lsp.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "LSP",
		description:
			"Language-server integration: the lsp tool, diagnostics on write/edit, and format on write (--no-lsp disables for the run)",
	},
});

export const cfgLspLazy = register({
	id: "lsp.lazy",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Lazy LSP Startup",
		description:
			"Start language servers on first use (lsp tool or editing a matching file type) instead of at session startup",
	},
});

export const cfgLspShared = register({
	id: "lsp.shared",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Shared Language Servers",
		description:
			"At client startup, reuse an idle matching server for the project, one client per server. Skip the broker with lspmux; broker failures use normal startup.",
	},
});

export const cfgLspFormatOnWrite = register({
	id: "lsp.formatOnWrite",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Format on Write",
		description: "Automatically format code files using LSP after writing",
	},
});

export const cfgLspDiagnosticsOnWrite = register({
	id: "lsp.diagnosticsOnWrite",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Diagnostics on Write",
		description: "Return LSP diagnostics after writing code files",
	},
});

export const cfgLspDiagnosticsOnEdit = register({
	id: "lsp.diagnosticsOnEdit",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Diagnostics on Edit",
		description: "Return LSP diagnostics after editing code files",
	},
});

export const cfgLspDiagnosticsDeduplicate = register({
	id: "lsp.diagnosticsDeduplicate",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Deduplicate Diagnostics",
		description: "Suppress post-edit LSP diagnostics already shown for a file; only surface new or changed ones",
	},
});

export const cfgLspRequestTimeout = register({
	id: "lsp.requestTimeout",
	type: "number",
	default: 10,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Request Timeout",
		description:
			"Default wait in seconds for project-aware diagnostics. It can extend lsp calls and late diagnostics after edit/write; each lsp call can set its own timeout.",
		options: [
			{ value: "10", label: "10 seconds", description: "Default" },
			{ value: "20", label: "20 seconds" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});
