import { describe, expect, it } from "bun:test";
import { FuzzyQuery, fuzzyFilter, fuzzyLetterMask, fuzzyMatch } from "@oh-my-pi/pi-tui/fuzzy";

describe("fuzzyFilter", () => {
	it("does not satisfy long tokens by scattering letters across unrelated words", () => {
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

	it("still supports short word-initial abbreviations", () => {
		const items = ["Ollama", "Kagi", "OpenCode Go", "Tavily"];

		expect(fuzzyFilter(items, "og", item => item)).toEqual(["OpenCode Go"]);
	});

	it("filters CJK queries instead of treating them as match-all", () => {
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

	it("never rejects a text the query matches", () => {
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

	it("rejects texts lacking a letter every match needs", () => {
		const required = new FuzzyQuery("zebra").requiredLetters;
		expect(fuzzyLetterMask("fix the build pipeline") & required).not.toBe(required);
	});
});
