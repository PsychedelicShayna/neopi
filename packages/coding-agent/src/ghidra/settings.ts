import { register } from "../config/registry";

/** Ghidra 12+ install override; blank discovers an install or provisions the managed release. */
export const cfgGhidraInstallDir = register({
	id: "ghidra.installDir",
	type: "string",
	default: "",
	ui: {
		tab: "tools",
		group: "Ghidra",
		label: "Ghidra Install Dir",
		description:
			"Use Ghidra 12+ with bundled PyGhidra. An invalid path fails. Blank checks GHIDRA_INSTALL_DIR and local installs, then can download Ghidra. Java may be downloaded separately.",
	},
});

/** Python override that imports PyGhidra; blank provisions a venv from the install's wheels. */
export const cfgGhidraPython = register({
	id: "ghidra.python",
	type: "string",
	default: "",
	ui: {
		tab: "tools",
		group: "Ghidra",
		label: "Ghidra Python",
		description:
			"Python interpreter that can import pyghidra; empty uses a managed venv built from the install's bundled wheels",
	},
});
