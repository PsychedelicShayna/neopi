import { register } from "../config/registry";

/** Backend for explicit analysis through read selectors and eval's dsm namespace; auto prefers idalib. */
export const cfgDisassembler = register({
	id: "disassembler.backend",
	type: "enum",
	values: ["auto", "ghidra", "ida", "binja", "none"] as const,
	default: "auto",
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Disassembler",
		description:
			"Bare executable reads show metadata only. Analysis uses IDA Pro with idalib or Ghidra where supported. Ghidra may download dependencies on first use. Select Binary Ninja explicitly to use it.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "IDA with idalib if available, otherwise Ghidra on supported hosts, or metadata only.",
			},
			{
				value: "ghidra",
				label: "Ghidra",
				description:
					"Ghidra via PyGhidra; provisions Ghidra 12.2, a JDK 25 and PyGhidra on first analysis when not installed",
			},
			{
				value: "ida",
				label: "IDA Pro",
				description: "IDA Pro via idalib; analysis disabled when no install is found",
			},
			{
				value: "binja",
				label: "Binary Ninja",
				description:
					"Binary Ninja via its headless Python API (needs a headless-capable licence); never chosen by Auto; analysis disabled when no install is found",
			},
			{ value: "none", label: "None", description: "Executable metadata only; analysis disabled" },
		],
	},
});

/** Target across the shared daemon; a new open can evict the least recently used idle, unretained host. */
export const cfgDisasmMaxOpen = register({
	id: "disassembler.maxOpen",
	type: "number",
	default: 4,
	ui: {
		tab: "tools",
		group: "Disassembler",
		label: "Max Open Databases",
		description:
			"Target across backends in the shared daemon. Opening another database can evict the least recently used idle, unretained database. Busy or retained databases can exceed the target.",
		options: [
			{ value: "2", label: "2" },
			{ value: "4", label: "4" },
			{ value: "8", label: "8" },
			{ value: "16", label: "16" },
		],
	},
});

/** Unreferenced idle seconds before a database saves and closes; zero disables idle-close. */
export const cfgDisasmIdleCloseSec = register({
	id: "disassembler.idleCloseSec",
	type: "number",
	default: 900,
	ui: {
		tab: "tools",
		group: "Disassembler",
		label: "Idle Close Timeout",
		description:
			"Save and close unreferenced databases idle longer than this many seconds (0 = never); retained dsm handles stay open. The exec namespace resets on reopen",
		options: [
			{ value: "0", label: "Never" },
			{ value: "300", label: "5 minutes" },
			{ value: "900", label: "15 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
		],
	},
});
