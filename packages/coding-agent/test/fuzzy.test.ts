import { describe, expect, test } from "bun:test";
import { FuzzyQuery, fuzzyFilter, fuzzyLetterMask, fuzzyMatch } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";

describe("fuzzyMatch", () => {
	test("empty query matches everything with score 0", () => {
		const result = fuzzyMatch("", "anything");
		expect(result.matches).toBe(true);
		expect(result.score).toBe(0);
	});

	test("query longer than text does not match", () => {
		const result = fuzzyMatch("longquery", "short");
		expect(result.matches).toBe(false);
	});

	test("exact match has good score", () => {
		const result = fuzzyMatch("test", "test");
		expect(result.matches).toBe(true);
		expect(result.score).toBeLessThan(0); // Should be negative due to consecutive bonuses
	});

	test("characters must appear in order", () => {
		const matchInOrder = fuzzyMatch("abc", "aXbXc");
		expect(matchInOrder.matches).toBe(true);

		const matchOutOfOrder = fuzzyMatch("abc", "cba");
		expect(matchOutOfOrder.matches).toBe(false);
	});

	test("case insensitive matching", () => {
		const result = fuzzyMatch("ABC", "abc");
		expect(result.matches).toBe(true);

		const result2 = fuzzyMatch("abc", "ABC");
		expect(result2.matches).toBe(true);
	});

	test("consecutive matches score better than scattered matches", () => {
		const consecutive = fuzzyMatch("foo", "foobar");
		const scattered = fuzzyMatch("foo", "f_o_o_bar");

		expect(consecutive.matches).toBe(true);
		expect(scattered.matches).toBe(true);
		expect(consecutive.score).toBeLessThan(scattered.score);
	});

	test("word boundary matches score better", () => {
		const atBoundary = fuzzyMatch("fb", "foo-bar");
		const notAtBoundary = fuzzyMatch("fb", "afbx");

		expect(atBoundary.matches).toBe(true);
		expect(notAtBoundary.matches).toBe(true);
		expect(atBoundary.score).toBeLessThan(notAtBoundary.score);
	});
});

describe("fuzzyFilter", () => {
	test("empty query returns all items unchanged", () => {
		const items = ["apple", "banana", "cherry"];
		const result = fuzzyFilter(items, "", x => x);
		expect(result).toEqual(items);
	});

	test("filters out non-matching items", () => {
		const items = ["apple", "banana", "cherry"];
		const result = fuzzyFilter(items, "an", x => x);
		expect(result).toContain("banana");
		expect(result).not.toContain("apple");
		expect(result).not.toContain("cherry");
	});

	test("sorts results by match quality", () => {
		const items = ["a_p_p", "app", "application"];
		const result = fuzzyFilter(items, "app", x => x);

		// "app" should be first (exact consecutive match at start)
		expect(result[0]).toBe("app");
	});

	test("works with custom getText function", () => {
		const items = [
			{ name: "foo", id: 1 },
			{ name: "bar", id: 2 },
			{ name: "foobar", id: 3 },
		];
		const result = fuzzyFilter(items, "foo", item => item.name);

		expect(result.length).toBe(2);
		expect(result.map(r => r.name)).toContain("foo");
		expect(result.map(r => r.name)).toContain("foobar");
	});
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
