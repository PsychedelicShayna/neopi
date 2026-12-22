import { describe, expect, it, spyOn } from "bun:test";
import { Args, Command, type CommandEntry, Flags, run } from "../src/cli";

class GoodCommand extends Command {
	static description = "prints good things";
	static flags = {
		verbose: Flags.boolean({ description: "be loud" }),
	};
	async run(): Promise<void> {}
}

class BenchLikeCommand extends Command {
	static description = "benchmark models";
	static args = {
		models: Args.string({ description: "model selectors", required: true, multiple: true }),
	};
	static flags = {
		runs: Flags.integer({ description: "requests per model", default: 10 }),
	};
	async run(): Promise<void> {
		await this.parse(BenchLikeCommand);
	}
}

const bench = [{ name: "bench", load: async () => BenchLikeCommand }];
const usage = "$ omp bench MODELS... [FLAGS]";

async function runCli(argv: string[], commands: CommandEntry[], channel: "stdout" | "stderr" = "stdout") {
	const output: string[] = [];
	const exitCode = process.exitCode;
	const spy = spyOn(process[channel], "write").mockImplementation(chunk => {
		output.push(String(chunk));
		return true;
	});
	try {
		await run({ bin: "omp", version: "0.0.0", argv, commands });
		return { text: output.join(""), exitCode: process.exitCode };
	} finally {
		spy.mockRestore();
		process.exitCode = exitCode ?? 0;
	}
}

it("loads only the requested command for per-command help", async () => {
	let unrelatedLoaded = false;
	const broken = async () => {
		unrelatedLoaded = true;
		throw new Error("unrelated command loaded");
	};
	const { text } = await runCli(
		["good", "--help"],
		[
			{ name: "good", load: async () => GoodCommand },
			{ name: "broken", load: broken },
		],
	);
	expect(unrelatedLoaded).toBe(false);
	expect(text).toContain("prints good things");
	expect(text).toContain("--verbose");
});

it("renders static root help without loading command modules", async () => {
	let loads = 0;
	const load = async () => {
		loads++;
		throw new Error("runtime graph loaded");
	};
	const { text } = await runCli(
		["--help"],
		[
			{
				name: "launch",
				load,
				help: { hidden: true, flags: { model: Flags.string({ description: "model selector" }) } },
			},
			{ name: "good", load, help: { description: "prints good things" } },
		],
	);
	expect(loads).toBe(0);
	expect(text).toContain("--model=<value>");
	expect(text).toContain("good  prints good things");
});

it("preserves constructable commands for custom help callbacks", async () => {
	const commands = [{ name: "good", load: async () => GoodCommand, help: { description: "static summary" } }];
	let received: Command | undefined;
	await run({
		bin: "omp",
		version: "0.0.0",
		argv: ["--help"],
		commands,
		help: config => {
			const Good = config.commands.get("good");
			if (Good) received = new Good([], config);
		},
	});
	expect(received).toBeInstanceOf(GoodCommand);
});

it.each([
	[[], "Missing required argument: models"],
	[["--unknown"], "Unknown option '--unknown'"],
] as const)("prints a concise usage error for %j (#5369)", async (args, error) => {
	const result = await runCli(["bench", ...args], bench, "stderr");
	expect(result.exitCode).toBe(1);
	expect(result.text).toContain(`error: ${error}`);
	expect(result.text).toContain(usage);
	expect(result.text).not.toContain("dist/cli.js");
});

it("renders a required variadic arg without optional brackets (#5369)", async () => {
	const { text } = await runCli(["bench", "--help"], bench);
	expect(text).toContain(usage);
	expect(text).not.toContain("[MODELS]");
});

describe("run() nested subcommands", () => {
	const received: { argv: string[]; runs: string[] } = { argv: [], runs: [] };

	class ChildCommand extends Command {
		static description = "child does the work";
		static args = { target: Args.string({ description: "what to act on" }) };
		static flags = { depth: Flags.integer({ description: "how deep" }) };
		async run(): Promise<void> {
			const { args, flags } = await this.parse(ChildCommand);
			received.runs.push("child");
			received.argv = [String(args.target), String(flags.depth)];
		}
	}

	class ParentCommand extends Command {
		static description = "parent groups children";
		static strict = false;
		static subcommands = { child: async () => ChildCommand };
		async run(): Promise<void> {
			received.runs.push("parent");
		}
	}

	const commands: CommandEntry[] = [{ name: "parent", load: async () => ParentCommand }];

	// Contract: `<bin> parent child ...` runs the child with only its own argv,
	// and `--help` there documents the child, not the parent.
	it("dispatches to and documents the named subcommand", async () => {
		received.runs = [];
		await run({ bin: "omp", version: "0.0.0", argv: ["parent", "child", "x", "--depth", "3"], commands });
		expect(received.runs).toEqual(["child"]);
		expect(received.argv).toEqual(["x", "3"]);

		const writes: string[] = [];
		const stdoutSpy = spyOn(process.stdout, "write").mockImplementation(chunk => {
			writes.push(String(chunk));
			return true;
		});
		try {
			await run({ bin: "omp", version: "0.0.0", argv: ["parent", "child", "--help"], commands });
			await run({ bin: "omp", version: "0.0.0", argv: ["parent", "--help"], commands });
		} finally {
			stdoutSpy.mockRestore();
		}
		const [childHelp, parentHelp] = [writes[0]!, writes[1]!];
		expect(childHelp).toContain("$ omp parent child [TARGET] [FLAGS]");
		expect(childHelp).toContain("--depth=<int>");
		expect(parentHelp).toContain("$ omp parent <child>");
	});

	// Contract: an argv head that names no subcommand still reaches the parent.
	it("runs the parent when no subcommand is named", async () => {
		received.runs = [];
		await run({ bin: "omp", version: "0.0.0", argv: ["parent", "nope"], commands });
		expect(received.runs).toEqual(["parent"]);
	});
});
