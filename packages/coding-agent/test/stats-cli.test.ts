import { describe, expect, it } from "bun:test";
import Stats from "../src/commands/stats";
import { parseStatsDashboardArgs } from "../src/slash-commands/helpers/stats-dashboard";

describe("stats dashboard host arguments", () => {
	it("honors an explicit IPv6 bind and port without selecting managed headless mode", async () => {
		const command = new Stats(["--host", "::", "--port", "3850"], {
			bin: "npi",
			version: "test",
			commands: new Map(),
		});
		const { flags } = await command.parse(Stats);
		expect(flags).toMatchObject({ host: "::", port: 3850, headless: false, json: false, summary: false });
	});

	it("keeps the slash command loopback-only unless a host is requested", () => {
		expect(parseStatsDashboardArgs("")).toEqual({ port: 3847, host: "127.0.0.1" });
		expect(parseStatsDashboardArgs("--host 0.0.0.0")).toEqual({ port: 3847, host: "0.0.0.0" });
	});
});
