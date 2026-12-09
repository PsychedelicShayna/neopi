export interface Call {
	id: string;
	name: string;
	args: Record<string, unknown>;
}
export type Reply = { calls: Call[] } | { text: string } | { status: 503 };
export interface Scenario {
	name: string;
	wire: "openai" | "anthropic";
	steps: Reply[];
	/** Actual tool completions in model-call order and a signature in each result. */
	results: { id: string; error: boolean; contains: string }[];
	fileAfter: string;
}

const read = (id: string, file: string): Call => ({ id, name: "read", args: { path: file } });
const edit: Call = {
	id: "call_edit",
	name: "edit",
	args: { path: "specimen.txt", old_string: "alpha", new_string: "beta" },
};
const bash: Call = { id: "call_bash", name: "bash", args: { command: "cat specimen.txt" } };
export const finalText = "Fixture turn complete.";
const done = { text: finalText };

export const scenarios: Scenario[] = [
	{ name: "plain", wire: "openai", steps: [done], results: [], fileAfter: "alpha\n" },
	{
		name: "read-edit-bash",
		wire: "openai",
		steps: [{ calls: [read("call_read", "specimen.txt")] }, { calls: [edit] }, { calls: [bash] }, done],
		results: [
			{ id: "call_read", error: false, contains: "alpha" },
			{ id: "call_edit", error: false, contains: "specimen.txt" },
			{ id: "call_bash", error: false, contains: "beta" },
		],
		fileAfter: "beta\n",
	},
	{
		name: "parallel-shared",
		wire: "openai",
		steps: [{ calls: [read("call_first", "fixture://first"), read("call_second", "fixture://second")] }, done],
		results: [
			{ id: "call_first", error: false, contains: "alpha" },
			{ id: "call_second", error: false, contains: "gamma" },
		],
		fileAfter: "alpha\n",
	},
	{
		name: "exclusive",
		wire: "openai",
		steps: [{ calls: [read("call_before", "specimen.txt"), edit, read("call_after", "specimen.txt")] }, done],
		results: [
			{ id: "call_before", error: false, contains: "alpha" },
			{ id: "call_edit", error: false, contains: "specimen.txt" },
			{ id: "call_after", error: false, contains: "beta" },
		],
		fileAfter: "beta\n",
	},
	{
		name: "tool-error",
		wire: "openai",
		steps: [{ calls: [read("call_missing", "absent.txt")] }, done],
		results: [{ id: "call_missing", error: true, contains: "absent.txt" }],
		fileAfter: "alpha\n",
	},
	{ name: "http-retry", wire: "anthropic", steps: [{ status: 503 }, done], results: [], fileAfter: "alpha\n" },
];
