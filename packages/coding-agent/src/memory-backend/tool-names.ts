/** Built-in tools whose availability depends on the selected memory backend. */
export const MEMORY_BACKEND_TOOL_NAMES = ["retain", "recall", "reflect", "memory_edit", "learn"] as const;

/** Custom prompt assets use the same names for direct calls and mounted commands. */
export const MEMORY_TOOL_REFS = Object.fromEntries(MEMORY_BACKEND_TOOL_NAMES.map(name => [name, name]));
