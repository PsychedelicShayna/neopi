import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthGatewayClientTable, parseAuthGatewayClients } from "@oh-my-pi/pi-ai/auth-gateway";
import {
	type AuthGatewayKeyFlags,
	applyAuthGatewayKeyEdit,
	loadAuthGatewayServeClients,
	runAuthGatewayKeyCommand,
} from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-keys";

/** A restriction store that grants every lease; these tests only check which tokens authenticate. */
const sessions = { restrict: () => Symbol("lease"), unrestrict: () => {} };

describe("auth-gateway key", () => {
	let dir = "";
	let file = "";
	let stdout: string[] = [];
	let stderr: string[] = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-keys-"));
		file = path.join(dir, "nested", "clients.json");
		stdout = [];
		stderr = [];
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function key(verb: string, name?: string, flags: AuthGatewayKeyFlags = {}): Promise<string> {
		const before = stdout.length;
		await runAuthGatewayKeyCommand(
			{ verb, name, flags: { clients: file, ...flags } },
			{ stdout: text => stdout.push(text), stderr: text => stderr.push(text) },
		);
		return stdout.slice(before).join("");
	}

	async function table(): Promise<AuthGatewayClientTable> {
		const clients = new AuthGatewayClientTable(sessions, []);
		clients.set(parseAuthGatewayClients(await Bun.file(file).text()));
		return clients;
	}

	it("creates, lists, changes and revokes a key, and only a live token authenticates", async () => {
		const token = (
			await key("create", "ci", { models: "mock/granted, alpha/*", capUsd: "20", period: "week" })
		).trim();
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		// The token goes to stdout alone, so `$(…)` captures it; the notice goes to stderr.
		expect(stdout).toEqual([`${token}\n`]);
		expect(stderr.join("")).toContain("Created key ci");
		expect(stderr.join("")).not.toContain(token);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		const written = await Bun.file(file).text();
		expect(written).not.toContain(token);
		expect((await table()).authenticate(token)?.spend).toEqual({ limitUsd: 20, period: "week" });

		const listed = await key("list");
		expect(listed).toContain("mock/granted, alpha/*");
		expect(listed).not.toContain(token);
		expect(listed).not.toContain(parseAuthGatewayClients(written)[0].tokenSha256.slice(0, 12));
		expect(JSON.parse(await key("list", undefined, { json: true }))).toEqual([
			{ name: "ci", models: ["mock/granted", "alpha/*"], accounts: null, spend: { limitUsd: 20, period: "week" } },
		]);

		// A cap change keeps the token and the window.
		expect(await key("set", "ci", { capUsd: "50" })).not.toContain(token);
		let scope = (await table()).authenticate(token);
		expect(scope?.spend).toEqual({ limitUsd: 50, period: "week" });
		expect(scope?.limitsModels).toBe(true);

		await key("set", "ci", { noCap: true, allModels: true });
		scope = (await table()).authenticate(token);
		expect(scope?.spend).toBeUndefined();
		expect(scope?.limitsModels).toBe(false);

		const rotated = (await key("set", "ci", { rotate: true })).trim();
		expect(rotated).not.toBe(token);
		const afterRotate = await table();
		expect(afterRotate.authenticate(token)).toBeUndefined();
		expect(afterRotate.authenticate(rotated)?.name).toBe("ci");

		const ops = (await key("create", "ops", { models: "" })).trim();
		await key("revoke", "ci");
		const afterRevoke = await table();
		expect(afterRevoke.authenticate(rotated)).toBeUndefined();
		expect(afterRevoke.authenticate(ops)?.name).toBe("ops");
		expect(JSON.parse(await key("list", undefined, { json: true }))).toEqual([
			{ name: "ops", models: [], accounts: null, spend: null },
		]);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		// No temporary file is left beside the clients file.
		expect(await fs.readdir(path.dirname(file))).toEqual(["clients.json"]);
	});

	it("refuses a duplicate name and leaves the existing key's token working", async () => {
		const token = (await key("create", "ci")).trim();
		const before = await Bun.file(file).text();
		await expect(key("create", "ci", { capUsd: "5" })).rejects.toThrow("key named ci already exists");
		expect(await Bun.file(file).text()).toBe(before);
		expect((await table()).authenticate(token)?.spend).toBeUndefined();
	});

	it("errors on an unknown name without creating the file", async () => {
		await expect(key("revoke", "ghost")).rejects.toThrow("ghost");
		await expect(key("set", "ghost", { capUsd: "5" })).rejects.toThrow("ghost");
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it.each([
		["text that is not JSON", "{ not json"],
		["a misspelled field serve would reject", JSON.stringify({ ci: { tokenSha256: "a".repeat(64), model: [] } })],
	])("never overwrites a pre-existing file with %s", async (_label, text) => {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, text);
		await expect(key("create", "ops")).rejects.toThrow(file);
		await expect(key("list")).rejects.toThrow(file);
		expect(await Bun.file(file).text()).toBe(text);
	});

	it("refuses a change that would make the file invalid, leaving it as it was", async () => {
		await key("create", "ci", { models: "mock/*" });
		const before = await Bun.file(file).text();
		await expect(key("set", "ci", { models: "mock/gran*" })).rejects.toThrow("ci.models");
		expect(await Bun.file(file).text()).toBe(before);
	});

	it.each([
		["a non-numeric cap", "create", { capUsd: "ten" }, "--cap-usd"],
		["a zero cap", "create", { capUsd: "0" }, "--cap-usd"],
		["an unknown period", "create", { capUsd: "5", period: "fortnight" }, "--period"],
		[
			"a period without a cap on create",
			"create",
			{ period: "day" },
			"--cap-usd, --input-cap-usd or --output-cap-usd",
		],
		["a zero input cap", "create", { inputCapUsd: "0" }, "--input-cap-usd"],
		["a non-numeric output cap", "set", { outputCapUsd: "lots" }, "--output-cap-usd"],
		["a period without a cap on an uncapped key", "set", { period: "week" }, "--period needs a cap"],
		["--no-cap with an output cap", "set", { noCap: true, outputCapUsd: "5" }, "--no-cap"],
		["--no-cap with a cap", "set", { noCap: true, capUsd: "5" }, "--no-cap"],
		["--rotate on create", "create", { rotate: true }, "--rotate"],
		["--all-models with --models", "set", { allModels: true, models: "mock/*" }, "--all-models"],
		["a set with nothing to change", "set", {}, "--models"],
	] as const)("refuses %s before touching the file", async (_label, verb, flags, message) => {
		if (verb === "set") await key("create", "ci");
		const before = (await Bun.file(file).exists()) ? await Bun.file(file).text() : null;
		await expect(key(verb, "ci", flags)).rejects.toThrow(message);
		expect((await Bun.file(file).exists()) ? await Bun.file(file).text() : null).toBe(before);
	});

	it("keeps a key's period when only its cap changes, and its cap when only its period changes", () => {
		let text = applyAuthGatewayKeyEdit(
			null,
			{ kind: "create", name: "ci", tokenSha256: "b".repeat(64), change: { limitUsd: 5 } },
			file,
		);
		expect(parseAuthGatewayClients(text)[0].spend).toEqual({ limitUsd: 5, period: "month" });
		text = applyAuthGatewayKeyEdit(text, { kind: "set", name: "ci", change: { period: "day" } }, file);
		expect(parseAuthGatewayClients(text)[0].spend).toEqual({ limitUsd: 5, period: "day" });
		text = applyAuthGatewayKeyEdit(text, { kind: "set", name: "ci", change: { limitUsd: 9 } }, file);
		expect(parseAuthGatewayClients(text)[0].spend).toEqual({ limitUsd: 9, period: "day" });
	});

	it("round-trips input and output caps beside the combined cap, changing one limit at a time", async () => {
		const token = (await key("create", "ci", { inputCapUsd: "5", outputCapUsd: "10", period: "day" })).trim();
		expect((await table()).authenticate(token)?.spend).toEqual({
			period: "day",
			inputLimitUsd: 5,
			outputLimitUsd: 10,
		});
		expect(await key("list")).toContain("cap: input $5/day, output $10/day");

		await key("set", "ci", { capUsd: "12" });
		expect((await table()).authenticate(token)?.spend).toEqual({
			period: "day",
			limitUsd: 12,
			inputLimitUsd: 5,
			outputLimitUsd: 10,
		});
		await key("set", "ci", { inputCapUsd: "7.5", period: "month" });
		expect(JSON.parse(await key("list", undefined, { json: true }))).toEqual([
			{
				name: "ci",
				models: null,
				accounts: null,
				spend: { period: "month", limitUsd: 12, inputLimitUsd: 7.5, outputLimitUsd: 10 },
			},
		]);
		expect(await key("list")).toContain("cap: $12/month, input $7.5/month, output $10/month");

		await key("set", "ci", { noCap: true });
		expect((await table()).authenticate(token)?.spend).toBeUndefined();
		// A new output-only cap starts on the default window.
		await key("set", "ci", { outputCapUsd: "3" });
		expect((await table()).authenticate(token)?.spend).toEqual({ period: "month", outputLimitUsd: 3 });
	});

	it("keeps a hand-written accounts binding through a cap change", async () => {
		await fs.mkdir(path.dirname(file), { recursive: true });
		const digest = "c".repeat(64);
		await Bun.write(
			file,
			JSON.stringify({ ci: { tokenSha256: digest, models: ["mock/*"], accounts: { mock: ["account:acc-b"] } } }),
		);
		await key("set", "ci", { capUsd: "3", period: "total" });
		expect(parseAuthGatewayClients(await Bun.file(file).text())).toEqual([
			{
				name: "ci",
				tokenSha256: digest,
				models: ["mock/*"],
				accounts: { mock: ["account:acc-b"] },
				spend: { limitUsd: 3, period: "total" },
			},
		]);
	});
});

describe("auth-gateway serve clients file", () => {
	let dir = "";

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-serve-clients-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("serves the default file only when it exists, --clients is absent and bearer auth is on", async () => {
		const defaultPath = path.join(dir, "auth-gateway.clients.json");
		expect(await loadAuthGatewayServeClients(undefined, false, defaultPath)).toBeUndefined();

		const text = applyAuthGatewayKeyEdit(
			null,
			{ kind: "create", name: "ci", tokenSha256: "d".repeat(64), change: {} },
			defaultPath,
		);
		await Bun.write(defaultPath, text);
		const served = await loadAuthGatewayServeClients(undefined, false, defaultPath);
		expect(served?.path).toBe(defaultPath);
		expect(served?.text).toBe(text);
		expect(served?.clients.map(client => client.name)).toEqual(["ci"]);

		expect(await loadAuthGatewayServeClients(undefined, true, defaultPath)).toBeUndefined();

		const explicit = path.join(dir, "other.json");
		await Bun.write(explicit, "{}");
		expect((await loadAuthGatewayServeClients(explicit, false, defaultPath))?.clients).toEqual([]);
	});

	it("fails on an invalid default file instead of serving without its keys", async () => {
		const defaultPath = path.join(dir, "auth-gateway.clients.json");
		await Bun.write(defaultPath, "{");
		await expect(loadAuthGatewayServeClients(undefined, false, defaultPath)).rejects.toThrow(defaultPath);
	});

	it("fails on a missing --clients file", async () => {
		const missing = path.join(dir, "missing.json");
		await expect(loadAuthGatewayServeClients(missing, false, path.join(dir, "unused.json"))).rejects.toThrow(missing);
	});
});
