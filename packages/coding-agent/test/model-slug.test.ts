import { afterEach, describe, expect, it } from "bun:test";
import { hubModel, shortModelSlugsFor } from "../src/ui/overlays/pickers/agent-hub-model";
import type { AgentRecordLike } from "../src/registry/agent-hub-types";
import {
	activeShortModelSlugs,
	chatModelIdPrefix,
	commonModelIdPrefix,
	setModelIdPrefixSource,
	setShortModelSlugsEnabled,
	shortModelSlugs,
} from "../src/utils/model-slug";

const prefixes = (table: Record<string, string>) => (provider: string) => table[provider] ?? "";

describe("commonModelIdPrefix", () => {
	it("is what every id shares, cut back to the last separator", () => {
		expect(commonModelIdPrefix(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"])).toBe("claude-");
		expect(commonModelIdPrefix(["gpt-6.2-astra", "gpt-other"])).toBe("gpt-");
		// The shared text runs into `fa`; no word is split.
		expect(commonModelIdPrefix(["claude-fable-5-2", "claude-fast-1"])).toBe("claude-");
	});

	it("counts a decimal dot as a separator", () => {
		expect(commonModelIdPrefix(["gpt-6.2-astra", "gpt-6.1-terra"])).toBe("gpt-6.");
	});

	it("is empty for one model, for none, and when one id does not share the prefix", () => {
		expect(commonModelIdPrefix(["claude-fable-5-2"])).toBe("");
		expect(commonModelIdPrefix([])).toBe("");
		expect(commonModelIdPrefix(["claude-fable-5-2", "claude-opus-5-5", "haiku"])).toBe("");
	});

	it("never consumes a whole id", () => {
		expect(commonModelIdPrefix(["gpt-6", "gpt-6-mini"])).toBe("gpt-");
		expect(commonModelIdPrefix(["solo", "solo-pro"])).toBe("");
	});
});

describe("chatModelIdPrefix", () => {
	it("leaves image, speech and embedding models out of the prefix", () => {
		const chat = [{ id: "gpt-6.2-astra" }, { id: "gpt-other", kind: "chat" as const }];
		expect(chatModelIdPrefix(chat)).toBe("gpt-");
		expect(
			chatModelIdPrefix([
				...chat,
				{ id: "dall-e-9", kind: "image" as const },
				{ id: "whisper-9", kind: "stt" as const },
				{ id: "text-embedding-9", kind: "embedding" as const },
			]),
		).toBe("gpt-");
	});

	it("shows a provider's slugs in full again once a chat model lacks the prefix", () => {
		expect(chatModelIdPrefix([{ id: "gpt-6.2-astra" }, { id: "gpt-other" }, { id: "o9" }])).toBe("");
	});
});

describe("shortModelSlugs", () => {
	const prefixOf = prefixes({ anthropic: "claude-", "openai-codex": "gpt-" });

	it("drops the provider and its shared prefix", () => {
		const short = shortModelSlugs(["anthropic/claude-fable-5-2", "openai-codex/gpt-6.2-astra"], prefixOf);
		expect(short.get("anthropic/claude-fable-5-2")).toBe("fable-5-2");
		expect(short.get("openai-codex/gpt-6.2-astra")).toBe("6.2-astra");
	});

	it("keeps the thinking level and upstream route", () => {
		const short = shortModelSlugs(["anthropic/claude-fable-5-2:high", "anthropic/claude-opus-5-5@bedrock"], prefixOf);
		expect(short.get("anthropic/claude-fable-5-2:high")).toBe("fable-5-2:high");
		expect(short.get("anthropic/claude-opus-5-5@bedrock")).toBe("opus-5-5@bedrock");
	});

	it("shows the id without the provider when the provider has no shared prefix", () => {
		const short = shortModelSlugs(["solo/only-model", "anthropic/haiku"], prefixOf);
		expect(short.get("solo/only-model")).toBe("only-model");
		// An id outside the prefix (a model the catalogue no longer lists) is not cut.
		expect(short.get("anthropic/haiku")).toBe("haiku");
	});

	it("leaves a slug without a provider as it is", () => {
		expect(shortModelSlugs(["claude-fable-5-2"], prefixOf).get("claude-fable-5-2")).toBe("claude-fable-5-2");
	});

	it("keeps the provider on rows two providers would show the same", () => {
		const short = shortModelSlugs(
			["anthropic/claude-fable-5-2", "bedrock/fable-5-2", "bedrock/other", "anthropic/claude-fable-5-2"],
			prefixOf,
		);
		expect(short.get("anthropic/claude-fable-5-2")).toBe("anthropic/fable-5-2");
		expect(short.get("bedrock/fable-5-2")).toBe("bedrock/fable-5-2");
		expect(short.get("bedrock/other")).toBe("other");
	});

	it("shows clashing rows in full when keeping the provider is not enough", () => {
		const short = shortModelSlugs(["anthropic/claude-x", "bedrock/x", "openrouter/anthropic/x"], prefixOf);
		expect(short.get("anthropic/claude-x")).toBe("anthropic/claude-x");
		expect(short.get("openrouter/anthropic/x")).toBe("openrouter/anthropic/x");
		expect(short.get("bedrock/x")).toBe("bedrock/x");
		expect(new Set(short.values()).size).toBe(3);
	});

	it("does not treat two rows on one model as a collision", () => {
		const short = shortModelSlugs(["anthropic/claude-fable-5-2", "anthropic/claude-fable-5-2"], prefixOf);
		expect(short.get("anthropic/claude-fable-5-2")).toBe("fable-5-2");
	});
});

describe("activeShortModelSlugs", () => {
	afterEach(() => {
		setShortModelSlugsEnabled(false);
		setModelIdPrefixSource(undefined);
	});

	it("shortens nothing while the setting is off or no catalogue is installed", () => {
		expect(activeShortModelSlugs(["anthropic/claude-fable-5-2"])).toBeUndefined();
		setModelIdPrefixSource(prefixes({ anthropic: "claude-" }));
		expect(activeShortModelSlugs(["anthropic/claude-fable-5-2"])).toBeUndefined();
		setModelIdPrefixSource(undefined);
		setShortModelSlugsEnabled(true);
		expect(activeShortModelSlugs(["anthropic/claude-fable-5-2"])).toBeUndefined();
	});

	it("reads the installed catalogue once the setting is on", () => {
		setModelIdPrefixSource(prefixes({ anthropic: "claude-" }));
		setShortModelSlugsEnabled(true);
		expect(activeShortModelSlugs(["anthropic/claude-fable-5-2", undefined])?.get("anthropic/claude-fable-5-2")).toBe(
			"fable-5-2",
		);
	});
});

describe("agent rows", () => {
	afterEach(() => {
		setShortModelSlugsEnabled(false);
		setModelIdPrefixSource(undefined);
	});

	const agent = (id: string, history: AgentRecordLike["history"]): AgentRecordLike => ({
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
		history,
	});
	const rows = [
		agent("Fable", { resolvedModel: "anthropic/claude-fable-5-2:high" }),
		agent("Astra", { resolvedModel: "openai-codex/gpt-6.2-astra" }),
		agent("Spare", { resolvedModel: "openai-codex/gpt-6.2-astra", resolvedModelIsFallback: true }),
	].map(ref => ({ ref, observed: undefined }));
	const labels = () => {
		const short = shortModelSlugsFor(rows);
		return rows.map(({ ref }) => hubModel(ref, undefined, short)?.text);
	};

	it("keep today's labels while the setting is off", () => {
		setModelIdPrefixSource(prefixes({ anthropic: "claude-", "openai-codex": "gpt-" }));
		expect(labels()).toEqual(["claude-fable-5-2", "gpt-6.2-astra", "openai-codex/gpt-6.2-astra"]);
	});

	it("show the short slug beside the thinking level, and a fallback's selector in full", () => {
		setModelIdPrefixSource(prefixes({ anthropic: "claude-", "openai-codex": "gpt-" }));
		setShortModelSlugsEnabled(true);
		expect(labels()).toEqual(["fable-5-2", "6.2-astra", "openai-codex/gpt-6.2-astra"]);
		expect(hubModel(rows[0]!.ref, undefined, shortModelSlugsFor(rows))?.level).toBe("high");
	});
});
