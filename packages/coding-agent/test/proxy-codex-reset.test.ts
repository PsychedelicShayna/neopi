import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthBrokerClient, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { previewGatewaySelection, resolveGatewayApiKey } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { codexResetOfferFingerprint } from "@oh-my-pi/pi-ai/usage/openai-codex-reset";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "../src/config/settings";
import { gatewaySelectionPolicy, loadEffectiveAuthAccountPolicyConfig } from "../src/session/auth-broker-config";

const model = buildModel({
	id: "gpt-5.4",
	name: "Codex fixture",
	provider: "openai-codex",
	api: "openai-codex-responses",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	maxTokens: 64,
	contextWindow: 128_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const bearer = "fixture-codex-oauth";
const accountId = "fixture-codex-account";
const creditId = "fixture-credit";
const offerFingerprint = codexResetOfferFingerprint(accountId, creditId);
const consentConfig = "[auth.proxy]\nredeemCodexResetCredits = true\n";

function makeReport(now: number, expiry: number): UsageReport {
	return {
		provider: model.provider,
		fetchedAt: now,
		metadata: { planType: "pro", accountId },
		limits: [
			{
				id: "openai-codex:secondary",
				label: "Weekly",
				scope: { provider: model.provider, windowId: "7d", shared: true },
				window: { id: "7d", label: "Weekly", resetsAt: now + HOUR, durationMs: WEEK },
				amount: { unit: "percent", usedFraction: 0.78 },
				status: "ok",
			},
		],
		// Only the broker's opaque fingerprint can identify the offer, not its expiry alone.
		resetCredits: {
			availableCount: 1,
			credits: [{ expiresAt: new Date(expiry).toISOString(), status: "available", offerFingerprint }],
		},
	};
}

test("proxy ignores overlay reset consent and redeems once across two stores with user consent", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-reset-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	const config = path.join(agentDir, "config.toml");
	const db = path.join(root, "auth.sqlite");
	const now = Date.now();
	const expiry = now + HOUR / 2;
	const report = makeReport(now, expiry);
	const signal = new AbortController().signal;
	const attempts: Record<string, unknown>[] = [];
	let lists = 0;
	let replaceOffer = false;
	const stores: AuthStorage[] = [];
	const open = async () => {
		const storage = await AuthStorage.create(db, {
			usageProviderResolver: () => ({ id: model.provider, fetchUsage: async () => report }),
			usageFetch: Object.assign(
				async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					const url = new URL(input instanceof Request ? input.url : input);
					expect(url.origin).toBe("https://chatgpt.com");
					expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${bearer}`);
					if (url.pathname.endsWith("/consume")) {
						attempts.push(JSON.parse(String(init?.body)));
						return Response.json({ code: "reset" });
					}
					expect(url.pathname).toBe("/backend-api/wham/rate-limit-reset-credits");
					lists++;
					// Deliberately leave the listing stale to make an unfenced second POST visible.
					return Response.json({
						available_count: replaceOffer ? 1 : 2,
						credits: [
							{
								id: "same-expiry-different-offer",
								status: "available",
								expires_at: new Date(expiry).toISOString(),
							},
							...(!replaceOffer
								? [{ id: creditId, status: "available", expires_at: new Date(expiry).toISOString() }]
								: []),
						],
					});
				},
				{ preconnect: fetch.preconnect },
			),
		});
		stores.push(storage);
		return storage;
	};
	try {
		await Bun.write(path.join(cwd, ".omp", "config.toml"), consentConfig);
		const overlay = path.join(root, "operator-overlay.yml");
		await Bun.write(overlay, "auth:\n  proxy:\n    redeemCodexResetCredits: true\n");
		const a = await open();
		await a.credentials.set(model.provider, [
			{ type: "oauth", access: bearer, refresh: "fixture-refresh", expires: now + HOUR, accountId },
		]);
		const broker = startAuthBroker({
			storage: a,
			bind: "127.0.0.1:0",
			bearerTokens: ["fixture-broker"],
			disableRefresher: true,
		});
		try {
			const client = new AuthBrokerClient({ url: broker.url, token: "fixture-broker" });
			const ordinary = await client.fetchUsage({ provider: model.provider });
			expect(ordinary.reports[0]?.resetCredits?.credits?.[0]).not.toHaveProperty("offerFingerprint");
			const internal = await client.fetchUsage({ provider: model.provider, includeResetOffers: true });
			expect(internal.reports[0]?.resetCredits?.credits?.[0]).toMatchObject({ offerFingerprint });
			expect(JSON.stringify(internal.reports)).not.toContain(creditId);
		} finally {
			await broker.close();
		}
		const b = await open();
		await b.credentials.reload();
		for (const storage of [a, b])
			storage.setAccountPolicies({
				accountPolicies: [{ provider: model.provider, account: { accountId }, capacityClass: 5 }],
				defaultReservePct: 10,
			});
		const defaults = await Settings.loadReadOnly({ agentDir, cwd, configFiles: [overlay] });
		const noConsent = { storage: a, selection: gatewaySelectionPolicy(a, defaults) };
		const preview = await previewGatewaySelection(noConsent, model, signal);
		expect(preview.selected?.reset).toEqual({
			disposition: "would_redeem_before_natural_reset",
			window: "weekly",
			expiresAt: expiry,
			naturalResetAt: now + HOUR,
		});
		expect(await resolveGatewayApiKey(noConsent, model, "default", signal, "test")).toMatchObject({ apiKey: bearer });
		expect(lists).toBe(0);
		expect(attempts).toEqual([]);
		await Bun.write(
			config,
			`${consentConfig}\n[[auth.accountPolicies]]\nprovider = "openai-codex"\ncapacityClass = 5\naccount = { accountId = "${accountId}" }\n`,
		);
		const approved = await Settings.loadReadOnly({ agentDir, cwd });
		const policies = await loadEffectiveAuthAccountPolicyConfig({ settings: approved, operatorOnly: true });
		expect(policies.accountPolicies).toEqual([
			{ provider: model.provider, account: { accountId }, capacityClass: 5 },
		]);
		const first = { storage: a, selection: gatewaySelectionPolicy(a, approved) };
		const second = { storage: b, selection: gatewaySelectionPolicy(b, approved) };
		expect((await previewGatewaySelection(first, model, signal)).selected?.reset?.expiresAt).toBe(expiry);
		expect(attempts).toEqual([]);
		const results = await Promise.all([
			resolveGatewayApiKey(first, model, "authorized-a", signal, "test"),
			resolveGatewayApiKey(second, model, "authorized-b", signal, "test"),
		]);
		expect(results).toEqual([
			expect.objectContaining({ apiKey: bearer }),
			expect.objectContaining({ apiKey: bearer }),
		]);
		expect(lists).toBe(1);
		expect(attempts).toEqual([
			{ account_id: accountId, credit_id: "fixture-credit", redeem_request_id: expect.any(String) },
		]);
		replaceOffer = true;
		const row = a.credentials.list(model.provider)[0]!;
		const fingerprint = await a.keys.fingerprintPinned(row.id, model.provider);
		if (!fingerprint) throw new Error("missing fixture binding");
		const replacement = await a.resets.redeem({
			target: { provider: model.provider, credentialId: row.id, accountId },
			codexPlan: { fingerprint, offerFingerprint, expiresAt: expiry, naturalResetAt: now + HOUR },
			signal,
		});
		expect(replacement).toMatchObject({ ok: false, code: "offer_changed" });
		expect(attempts).toHaveLength(1);
	} finally {
		for (const storage of stores) storage.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});
