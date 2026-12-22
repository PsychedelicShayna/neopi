import { describe, expect, test } from "bun:test";
import { fuzzyFilter, fuzzyMatch } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";
import { FuzzyQuery } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";
import { fuzzyLetterMask } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";

test.each([
	["longquery", "short", false],
	["ABC", "aXbXc", true],
	["abc", "cba", false],
])("matches %s in %s only as an ordered, case-insensitive subsequence", (query, text, matches) => {
	expect(fuzzyMatch(query, text).matches).toBe(matches);
});

test("an empty query matches without affecting ranking", () => {
	expect(fuzzyMatch("", "anything")).toEqual({ matches: true, score: 0 });
});

test.each([
	["foo", "foobar", "f_o_o_bar"],
	["fb", "foo-bar", "afbx"],
])("ranks %s higher in %s than in %s", (query, preferred, other) => {
	const a = fuzzyMatch(query, preferred);
	const b = fuzzyMatch(query, other);
	expect(a.matches && b.matches).toBe(true);
	expect(a.score).toBeLessThan(b.score);
});

test("filters and ranks caller-selected fields, but retains input order without a query", () => {
	const scattered = { name: "f_o_o" };
	const exact = { name: "foo" };
	const items = [scattered, { name: "bar" }, exact];
	const byName = (item: { name: string }) => item.name;
	expect(fuzzyFilter(items, "foo", byName)).toEqual([exact, scattered]);
	expect(fuzzyFilter(items, "", byName)).toEqual(items);
});

describe("fuzzyFilter", () => {
	test("does not satisfy long tokens by scattering letters across unrelated words", () => {
		const items = [
			{
				label: "Image Provider",
				text: "Image Provider providers.image openrouter Preferred provider for image generation",
			},
			{
				label: "Block Images",
				text: "Block Images images.blockImages false Prevent images from being sent to LLM providers",
			},
			{
				label: "Include Model in Prompt",
				text: "Include Model in Prompt includeModelInPrompt true Surface the active model identifier in the system prompt so the agent knows which model it is",
			},
			{
				label: "Service Tier",
				text: "Service Tier serviceTier openai-only Processing priority hint on supported providers",
			},
		];

		const results = fuzzyFilter(items, "image provider", item => item.text).map(item => item.label);

		expect(results[0]).toBe("Image Provider");
		expect(results).toContain("Block Images");
		expect(results).not.toContain("Include Model in Prompt");
		expect(results).not.toContain("Service Tier");
	});

	test("still supports short word-initial abbreviations", () => {
		const items = ["Ollama", "Kagi", "OpenCode Go", "Tavily"];

		expect(fuzzyFilter(items, "og", item => item)).toEqual(["OpenCode Go"]);
	});

	test("filters CJK queries instead of treating them as match-all", () => {
		const items = ["文件搜索", "搜索历史", "Settings"];

		expect(fuzzyFilter(items, "搜索", item => item)).toEqual(["搜索历史", "文件搜索"]);
		expect(fuzzyMatch("搜索", "Settings").matches).toBe(false);
	});
});

describe("FuzzyQuery.requiredLetters", () => {
	const texts = [
		"fix the build pipeline",
		"Image Provider providers.image openrouter",
		"getHTTPResponse handler v2fix",
		"Kelvin \u212A sign and İstanbul",
		"model-browser navigation (alpha) 4k",
		"搜索历史 search history",
	];
	const queries = [
		"builds",
		"buildqq",
		"buil",
		"bld",
		"pipe build",
		"img prov",
		"ip",
		"http response",
		"httpresp",
		"2vfix",
		"vfix2",
		"kelvin",
		"k",
		"istanbul",
		"model-browser",
		"(alpha)",
		"k4",
		"搜索",
		"/build.*line",
		"re:img",
		"zebra",
	];

	test("never rejects a text the query matches", () => {
		// Shortened-word matches carry letters the text lacks ("s", "q").
		expect(new FuzzyQuery("builds").match(texts[0]!).matches).toBe(true);
		expect(new FuzzyQuery("buildqq").match(texts[0]!).matches).toBe(true);
		for (const query of queries) {
			const prepared = new FuzzyQuery(query);
			const required = prepared.requiredLetters;
			for (const text of texts) {
				if (!prepared.match(text).matches) continue;
				expect({ query, text, missing: required & ~fuzzyLetterMask(text) }).toEqual({ query, text, missing: 0 });
			}
		}
	});

	test("rejects texts lacking a letter every match needs", () => {
		const required = new FuzzyQuery("zebra").requiredLetters;
		expect(fuzzyLetterMask("fix the build pipeline") & required).not.toBe(required);
	});
});
