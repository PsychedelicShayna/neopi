import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { draftMixtureSource, loadMixtureSource } from "@oh-my-pi/pi-coding-agent/moa/authoring";
import { mixtureSources } from "@oh-my-pi/pi-coding-agent/moa/authoring-files";
import { parseMixturesDoc } from "@oh-my-pi/pi-coding-agent/moa/config";
import type { MixtureRegistrationContext } from "@oh-my-pi/pi-coding-agent/moa/registration";
import { serializeMixturesConfig } from "@oh-my-pi/pi-coding-agent/moa/toml";
import type { MixturesConfigDoc } from "../src/modes/view-model/overlays/mixture-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COURTROOM_TOML, createMoaFixture, DRAFT_THEN_EDIT_TOML, type MoaFixture } from "./helpers/moa-setup";

const parse = (toml: string): MixturesConfigDoc => parseMixturesDoc(Bun.TOML.parse(toml), "test MIXTURES.toml");

describe("mixture drafts", () => {
	let temp: TempDir;
	let fixture: MoaFixture;
	let ctx: MixtureRegistrationContext;

	beforeEach(async () => {
		temp = TempDir.createSync("@moa-draft-");
		fixture = await createMoaFixture(temp);
		ctx = { cwd: fixture.cwd, agentDir: fixture.agentDir, registry: fixture.registry, settings: Settings.isolated() };
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fixture.authStorage.close();
		temp.removeSync();
	});

	it("stores a draft that survives its round trip as its own canonical text", () => {
		const doc = parse(COURTROOM_TOML);
		const drafted = draftMixtureSource(doc, ctx);
		expect(drafted.parseDiagnostics).toEqual([]);
		expect(drafted.toml).toBe(serializeMixturesConfig(doc));
		expect(serializeMixturesConfig(parse(drafted.toml))).toBe(drafted.toml);
	});

	it("shows a draft the codec would change in its stored form and says why", () => {
		const doc = parse(DRAFT_THEN_EDIT_TOML);
		const lossy = structuredClone(doc);
		Object.assign(lossy.mixtures[0]!.members[0]!, { show: "" });
		const drafted = draftMixtureSource(lossy, ctx);
		expect(drafted.parseDiagnostics).toEqual([expect.stringContaining("cannot store this draft as shown")]);
		expect(drafted.doc.mixtures[0]!.members[0]).not.toHaveProperty("show");
		expect(drafted.toml).toBe(serializeMixturesConfig(doc));
	});

	it("reads the model registry once per document, and not at all for an empty one", async () => {
		const getAvailable = vi.spyOn(fixture.registry, "getAvailable");
		const doc = parse(DRAFT_THEN_EDIT_TOML);
		const three = { mixtures: ["a", "b", "c"].map(name => ({ ...structuredClone(doc.mixtures[0]!), name })) };
		const reports = draftMixtureSource(three, ctx).validation;
		expect(reports.map(report => report.runnable)).toEqual([true, true, true]);
		expect(getAvailable).toHaveBeenCalledTimes(1);

		getAvailable.mockClear();
		const sources = await mixtureSources(fixture.cwd, { projectDir: fixture.cwd, agentDir: fixture.agentDir });
		const absent = sources.find(source => source.path === path.join(fixture.cwd, "MIXTURES.toml"))!;
		expect((await loadMixtureSource(absent, ctx)).exists).toBe(false);
		expect(getAvailable).not.toHaveBeenCalled();
	});

	it("reports a registry failure against each definition instead of failing the draft", () => {
		vi.spyOn(fixture.registry, "getAvailable").mockImplementation(() => {
			throw new Error("catalog unavailable");
		});
		const doc = parse(DRAFT_THEN_EDIT_TOML);
		const two = { mixtures: ["a", "b"].map(name => ({ ...structuredClone(doc.mixtures[0]!), name })) };
		const reports = draftMixtureSource(two, ctx).validation;
		expect(reports).toHaveLength(2);
		for (const report of reports) {
			expect(report.runnable).toBe(false);
			expect(report.errors).toEqual([expect.objectContaining({ code: "validation.failed" })]);
		}
	});
});
