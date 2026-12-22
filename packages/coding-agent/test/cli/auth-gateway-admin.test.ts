import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	type AuthGatewayServerHandle,
	hashAuthGatewayToken,
	parseAuthGatewayClients,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { createAuthGatewayAdminHook } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-admin";

describe("auth-gateway admin hook", () => {
	let dir = "";
	let file = "";

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-admin-"));
		file = path.join(dir, "clients.json");
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("creates, edits, rotates and revokes keys in the clients file, storing only token digests", async () => {
		const hook = createAuthGatewayAdminHook(file);
		expect(await hook.listKeys()).toEqual([]);

		const created = await hook.createKey("ci", { models: ["mock/alpha"], spend: { limitUsd: 5, period: "week" } });
		expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const token = created.token ?? "";
		const written = await Bun.file(file).text();
		expect(written).not.toContain(token);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect(parseAuthGatewayClients(written)).toEqual([
			{
				name: "ci",
				tokenSha256: hashAuthGatewayToken(token),
				models: ["mock/alpha"],
				spend: { limitUsd: 5, period: "week" },
			},
		]);
		expect(created.clients).toEqual(parseAuthGatewayClients(written));

		const granted = await hook.updateKey("ci", { models: null, spend: { limitUsd: 2, period: "day" } });
		expect(granted.token).toBeUndefined();
		expect(granted.clients).toEqual([
			{ name: "ci", tokenSha256: hashAuthGatewayToken(token), spend: { limitUsd: 2, period: "day" } },
		]);

		const uncapped = await hook.updateKey("ci", { spend: null });
		expect(uncapped.clients[0].spend).toBeUndefined();

		const rotated = await hook.updateKey("ci", { rotate: true });
		expect(rotated.token).toBeDefined();
		expect(rotated.token).not.toBe(token);
		expect(rotated.clients[0].tokenSha256).toBe(hashAuthGatewayToken(rotated.token ?? ""));

		expect((await hook.revokeKey("ci")).clients).toEqual([]);
		expect(await hook.listKeys()).toEqual([]);
	});

	it("rejects an invalid edit and leaves the file byte-for-byte unchanged", async () => {
		const hook = createAuthGatewayAdminHook(file);
		await hook.createKey("ci", { models: ["mock/alpha"] });
		const before = await Bun.file(file).text();

		await expect(hook.updateKey("ci", { models: ["no-slash"] })).rejects.toThrow("ci.models");
		await expect(hook.updateKey("ci", { spend: { limitUsd: 0, period: "day" } })).rejects.toThrow("limitUsd");
		await expect(hook.createKey("ci", {})).rejects.toThrow();
		await expect(hook.updateKey("nobody", { models: [] })).rejects.toThrow();
		expect(await Bun.file(file).text()).toBe(before);
	});

	it("never overwrites a clients file it cannot read", async () => {
		await Bun.write(file, "{ not json");
		const hook = createAuthGatewayAdminHook(file);
		await expect(hook.listKeys()).rejects.toThrow();
		await expect(hook.createKey("ci", {})).rejects.toThrow();
		expect(await Bun.file(file).text()).toBe("{ not json");
	});

	it("runs concurrent edits one at a time, so none is lost", async () => {
		const hook = createAuthGatewayAdminHook(file);
		await Promise.all(["a", "b", "c", "d"].map(name => hook.createKey(name, {})));
		expect((await hook.listKeys()).map(client => client.name).sort()).toEqual(["a", "b", "c", "d"]);
	});

	it("drives a live gateway: a created key works at once, an invalid edit changes nothing, revoke locks it out", async () => {
		registerMockApi();
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("mock", "test-key");
		const alpha = createMockModel({ provider: "mock", id: "alpha", handler: { content: ["ok"] } });
		let gateway: AuthGatewayServerHandle | undefined;
		try {
			gateway = startAuthGateway({
				bind: "127.0.0.1:0",
				bearerTokens: ["owner"],
				storage,
				resolveModel: (id, options) =>
					id === "mock/alpha" && (options?.accepts?.(alpha) ?? true) ? alpha : undefined,
				admin: createAuthGatewayAdminHook(file),
			});
			const url = gateway.url;
			const owner = { Authorization: "Bearer owner", "Content-Type": "application/json" };
			const chat = (token: string) =>
				fetch(`${url}/v1/chat/completions`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ model: "mock/alpha", messages: [{ role: "user", content: "hi" }] }),
				});

			const created = await fetch(`${url}/admin/api/keys`, {
				method: "POST",
				headers: owner,
				body: JSON.stringify({ name: "ci", models: ["mock/alpha"] }),
			});
			expect(created.status).toBe(201);
			const { token } = (await created.json()) as { token: string };
			expect((await chat(token)).status).toBe(200);
			const before = await Bun.file(file).text();
			expect(before).not.toContain(token);

			const invalid = await fetch(`${url}/admin/api/keys/ci`, {
				method: "PATCH",
				headers: owner,
				body: JSON.stringify({ models: ["no-slash"] }),
			});
			expect(invalid.status).toBe(400);
			expect(await Bun.file(file).text()).toBe(before);
			expect((await chat(token)).status).toBe(200);

			const revoked = await fetch(`${url}/admin/api/keys/ci`, { method: "DELETE", headers: owner });
			expect(revoked.status).toBe(200);
			expect((await chat(token)).status).toBe(401);
			expect(parseAuthGatewayClients(await Bun.file(file).text())).toEqual([]);
		} finally {
			await gateway?.close();
			clearCustomApis();
			storage.close();
		}
	});
});
