import { describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import { cfgCustomPersonalities } from "../src/session/settings";
import {
	saveCustomPersonality,
	savePersonalityDefinitions,
	listCustomPersonalities,
	listCustomPersonalitiesForScope,
	listPersonalityNames,
} from "../src/neopi/personality-settings";
import {
	completePersonalityNames,
	resolvePersonalities,
	resolvePersonalityRecords,
	validatePersonalityDefinition,
} from "../src/neopi/personalities";

describe("scoped personalities", () => {
	it("completes personality names without changing their spelling", () => {
		expect(completePersonalityNames(["friendly", "Warm", "work"], "W")).toEqual(["Warm", "work"]);
	});
	it("reports the winning source for settings records", () => {
		expect(resolvePersonalityRecords({ global: { warm: "old" }, project: { warm: "new" } })).toEqual([
			{ name: "warm", prompt: "new", scope: "project" },
		]);
	});
	it("allows exact built-in overrides but rejects ambiguous names and empty prompts", () => {
		expect(validatePersonalityDefinition({ name: "Friendly", prompt: "hello" })).toBeDefined();
		expect(validatePersonalityDefinition({ name: "friendly", prompt: "hello" })).toBeUndefined();
		expect(validatePersonalityDefinition({ name: "", prompt: "hello" })).toBeDefined();
		expect(validatePersonalityDefinition({ name: "mine", prompt: " " })).toBeDefined();
		expect(validatePersonalityDefinition({ name: "mine", prompt: "hello" })).toBeUndefined();
	});
	it("resolves same-named definitions by settings precedence without losing other names", () => {
		const result = resolvePersonalities({
			global: [
				{ name: "warm", prompt: "global" },
				{ name: "other", prompt: "other" },
			],
			project: [{ name: "warm", prompt: "project" }],
			session: [{ name: "warm", prompt: "session" }],
		});
		expect(result).toEqual([
			{ name: "other", prompt: "other", scope: "global" },
			{ name: "warm", prompt: "session", scope: "session" },
		]);
	});
});

it("saves a scope atomically without copying inherited personalities", () => {
	const settings = Settings.isolated();
	saveCustomPersonality(settings, "global", "inherited", "global text");
	saveCustomPersonality(settings, "project", "removed", "old text");
	savePersonalityDefinitions(settings, "project", [{ name: "new", prompt: "project text" }]);
	expect(settings.readScopeValue(cfgCustomPersonalities, "project")).toEqual({ new: "project text" });
	expect(listCustomPersonalities(settings).map(entry => entry.name)).toEqual(["inherited", "new"]);
	expect(listCustomPersonalitiesForScope(settings, "project")).toEqual([
		{ name: "new", prompt: "project text", scope: "project" },
	]);
	expect(() =>
		savePersonalityDefinitions(settings, "project", [
			{ name: "valid", prompt: "text" },
			{ name: "Friendly", prompt: "invalid" },
		]),
	).toThrow();
	expect(settings.readScopeValue(cfgCustomPersonalities, "project")).toEqual({ new: "project text" });
});

it("lists a scoped preset override without duplicating the preset name", () => {
	const settings = Settings.isolated();
	savePersonalityDefinitions(settings, "project", [{ name: "friendly", prompt: "Less formal" }]);
	expect(listPersonalityNames(settings).filter(name => name === "friendly")).toEqual(["friendly"]);
	expect(listCustomPersonalitiesForScope(settings, "global")).toEqual([]);
	expect(listCustomPersonalitiesForScope(settings, "project")).toEqual([
		{ name: "friendly", prompt: "Less formal", scope: "project" },
	]);
});
