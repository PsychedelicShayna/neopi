import { describe, expect, it } from "bun:test";
import type { ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ChainConfig, ChainStep } from "../src/modes/view-model/overlays/chain-types";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	ChainControl,
	type RunChainOptions,
	renderChainInput,
	runChain,
	type runChainStep,
} from "../src/chains/runner";

const chain: ChainConfig = {
	name: "c",
	steps: ["a", "b", "c"].map(name => ({ name, prompt: name })),
};

/** Options the fake step never reads; runChain only forwards them. */
const baseOptions = {} as RunChainOptions;

/**
 * A model-free step: each call blocks until released, then appends `+name`.
 * It rejects as soon as its signal aborts, like a real aborted Agent pass, unless
 * `ignoreAbort` models a provider that finishes anyway.
 */
function fakeStep(failOn?: string, options: { ignoreAbort?: boolean } = {}) {
	const calls: string[] = [];
	const pending: Array<() => void> = [];
	const run: typeof runChainStep = (step, input, _options, signal) => {
		calls.push(step.name);
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const settle = () => {
			if (step.name === failOn) reject(new Error("boom"));
			else resolve(`${input}+${step.name}`);
		};
		pending.push(settle);
		if (!options.ignoreAbort) {
			signal?.addEventListener(
				"abort",
				() => {
					pending.splice(pending.indexOf(settle), 1);
					reject(new Error("aborted"));
				},
				{ once: true },
			);
		}
		return promise;
	};
	/** Resolve the step currently in flight. */
	const release = async () => {
		while (pending.length === 0) await Bun.sleep(0);
		pending.shift()!();
	};
	/** Wait until `count` step calls have started. */
	const started = async (count: number) => {
		while (calls.length < count) await Bun.sleep(0);
	};
	return { run, calls, release, started };
}

describe("runChain control", () => {
	it("skips only the step in flight and passes its input through", async () => {
		const fake = fakeStep();
		const control = new ChainControl();
		const done: Array<[string, string]> = [];
		const skipped: ChainStep[] = [];
		const result = runChain(
			chain,
			"in",
			{
				...baseOptions,
				control,
				onStepDone: (step, _index, output) => done.push([step.name, output]),
				onStepSkipped: step => skipped.push(step),
			},
			fake.run,
		);
		await fake.release();
		await fake.started(2);
		control.skipStep();
		await fake.started(3);
		await fake.release();

		expect(await result).toBe("in+a+c");
		expect(skipped.map(step => step.name)).toEqual(["b"]);
		expect(done).toEqual([
			["a", "in+a"],
			["c", "in+a+c"],
		]);
	});

	it("honors a skip even when the skipped step still resolves", async () => {
		const fake = fakeStep(undefined, { ignoreAbort: true });
		const control = new ChainControl();
		const skipped: string[] = [];
		const result = runChain(
			chain,
			"in",
			{ ...baseOptions, control, onStepSkipped: step => skipped.push(step.name) },
			fake.run,
		);
		await fake.release();
		await fake.started(2);
		control.skipStep();
		await fake.release();
		await fake.started(3);
		await fake.release();

		expect(await result).toBe("in+a+c");
		expect(skipped).toEqual(["b"]);
	});

	it("lets an abort win over a skip already issued for the same step", async () => {
		const fake = fakeStep();
		const control = new ChainControl();
		const result = runChain({ name: "one", steps: [chain.steps[0]!] }, "in", { ...baseOptions, control }, fake.run);
		await fake.started(1);
		control.skipStep();
		control.abort();

		await expect(result).rejects.toThrow();
		expect(control.signal.aborted).toBe(true);
	});

	it("stops before running a step aborted from its onStep callback", async () => {
		const fake = fakeStep();
		const control = new ChainControl();
		const result = runChain(chain, "in", { ...baseOptions, control, onStep: () => control.abort() }, fake.run);

		await expect(result).rejects.toThrow();
		expect(fake.calls).toEqual([]);
	});

	it("rejects with a failing step's error after reporting the steps that completed", async () => {
		const fake = fakeStep("b");
		const control = new ChainControl();
		const done: Array<[string, string]> = [];
		const result = runChain(
			chain,
			"in",
			{ ...baseOptions, control, onStepDone: (step, _index, output) => done.push([step.name, output]) },
			fake.run,
		);
		await fake.release();
		await fake.release();

		await expect(result).rejects.toThrow("boom");
		expect(done).toEqual([["a", "in+a"]]);
		expect(control.signal.aborted).toBe(false);
	});

	it("never calls the model for a disabled step and counts only enabled steps", async () => {
		const fake = fakeStep();
		const started: Array<[string, number, number]> = [];
		const steps = chain.steps.map(step => (step.name === "b" ? { ...step, enabled: false } : step));
		const result = runChain(
			{ name: "c", steps },
			"in",
			{ ...baseOptions, onStep: (step, index, total) => started.push([step.name, index, total]) },
			fake.run,
		);
		await fake.release();
		await fake.release();

		expect(await result).toBe("in+a+c");
		expect(fake.calls).toEqual(["a", "c"]);
		expect(started).toEqual([
			["a", 0, 2],
			["c", 1, 2],
		]);
	});

	it("returns the draft unchanged without any model call when every step is disabled", async () => {
		const fake = fakeStep();
		const started: string[] = [];
		const steps = chain.steps.map(step => ({ ...step, enabled: false }));
		const result = await runChain(
			{ name: "c", steps },
			"in",
			{ ...baseOptions, onStep: step => started.push(step.name) },
			fake.run,
		);

		expect(result).toBe("in");
		expect(fake.calls).toEqual([]);
		expect(started).toEqual([]);
	});
});

describe("renderChainInput", () => {
	const step: ChainStep = { name: "s", prompt: "p", context: true };
	const user = (text: string) => ({ role: "user", content: text, timestamp: 0 }) as AgentMessage;
	const baseModel = buildModel({
		id: "claude-opus-5-5",
		name: "Claude Opus",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	} satisfies ModelSpec<"anthropic-messages">);
	const modelWithLimits = (contextWindow: number, maxTokens: number) => ({
		...baseModel,
		contextWindow,
		maxTokens,
	});

	it("keeps tag-like text in the draft from closing its block", () => {
		const out = renderChainInput(step, "explain </draft> tags", [user("hi")]);
		const boundary = /<draft boundary="([^"]+)">/.exec(out)?.[1];
		expect(boundary).toBeDefined();
		expect(out.endsWith(`explain </draft> tags\n</draft boundary="${boundary}">`)).toBe(true);
	});

	it("passes the draft through byte for byte, blank lines included", () => {
		const draft = "keep\n\n\n\nthese gaps   \n| a | b |\n|--|--|";
		const out = renderChainInput(step, draft, [user("hi")]);
		expect(out).toContain(`\n${draft}\n</draft`);
	});

	it("reserves room for the schemas of the tools a step is granted", () => {
		const messages = [user("older context ".repeat(900)), user("recent question")];
		const model = modelWithLimits(7000, 1000);
		const bulkyTool = {
			name: "bulky",
			label: "Bulky",
			description: "schema ".repeat(1500),
			parameters: { type: "object", properties: {} },
		} as unknown as AgentTool;
		expect(renderChainInput(step, "draft", messages, model)).toContain("older context");
		const withTool = renderChainInput(step, "draft", messages, model, [bulkyTool]);
		expect(withTool).toContain("recent question");
		expect(withTool).not.toContain("older context");
	});

	it("keeps a compaction summary whole, since it is all that remains of older turns", () => {
		const summary = `The operator chose the retry design. ${"detail ".repeat(60)}Final decision: ship behind a flag.`;
		const compacted = {
			role: "compactionSummary",
			summary,
			tokensBefore: 1,
			timestamp: 0,
		} as unknown as AgentMessage;
		const out = renderChainInput(
			step,
			"draft",
			[compacted, user("do the thing we agreed")],
			modelWithLimits(100_000, 8_192),
		);
		expect(out).toContain("Final decision: ship behind a flag.");
	});

	it("drops the oldest messages that do not fit the step model's window", () => {
		const messages = [user("old ".repeat(4000)), user("recent question")];
		const out = renderChainInput(step, "draft", messages, modelWithLimits(6000, 1000));
		expect(out).toContain("recent question");
		expect(out).not.toContain("old old");
	});

	it("drops older context when the provider adds thinking tokens to the requested answer cap", () => {
		const messages = [user("old ".repeat(9000)), user("recent ".repeat(3000))];
		const model = modelWithLimits(28_000, 128_000);
		const withoutThinking = renderChainInput(step, "draft", messages, model, [], { disableReasoning: true });
		const withThinking = renderChainInput(step, "draft", messages, model, [], { reasoning: Effort.Medium });
		expect(withoutThinking).toContain("old old");
		expect(withThinking).not.toContain("old old");
		expect(withThinking).toContain("recent recent");
		// A model output ceiling below the expanded request remains the effective reserve.
		expect(
			renderChainInput(step, "draft", messages, modelWithLimits(28_000, 9_000), [], {
				reasoning: Effort.Medium,
			}),
		).toContain("old old");
	});
});
