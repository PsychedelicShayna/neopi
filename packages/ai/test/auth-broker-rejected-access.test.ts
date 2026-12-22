import { afterEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { logger } from "@oh-my-pi/pi-utils";
import { pinnedCredential } from "../src/switch/credential";

const PROVIDER = "unit-broker-rejected-access";
const SOURCE = "auth-broker-rejected-access-test";
const HOUR_MS = 60 * 60_000;

describe("broker rejected access recovery", () => {
	let tokenServer: Bun.Server<undefined> | undefined;
	let broker: AuthBrokerServerHandle | undefined;
	let store: SqliteAuthCredentialStore | undefined;
	const storages: AuthStorage[] = [];
	const remotes: RemoteAuthCredentialStore[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		setSystemTime();
		for (const storage of storages.splice(0)) storage.close();
		for (const remote of remotes.splice(0)) remote.close();
		await broker?.close();
		tokenServer?.stop(true);
		store?.close();
		unregisterOAuthProviders(SOURCE);
	});

	test.each([
		["invalid_grant", "Auth credential disabled", 400],
		["store_busy", "OAuth exchanged token save hit a busy store; retrying", undefined],
		["lease_lost", "OAuth exchanged token not saved before the save deadline", undefined],
		["refresh_failed", "OAuth exchanged token could not be saved", undefined],
		["peer_replaced", "OAuth exchanged token not saved", undefined],
	] as const)("reports %s without exposing refresh secrets", async (reason, diagnostic, upstreamStatus) => {
		const secret = "fixture-refresh-diagnostic-secret";
		const encoded = Buffer.from(secret).toString("base64");
		const echo = `${secret} ${encoded}`;
		registerOAuthProvider({
			id: PROVIDER,
			name: "Refresh Diagnostic Test",
			sourceId: SOURCE,
			async login() {
				throw new Error("test does not log in");
			},
			async refreshToken() {
				logger.warn("test provider echoed a credential", { echo });
				if (reason === "invalid_grant") {
					throw new OAuthError(`invalid_grant: ${echo}`, { kind: "token-refresh", status: 400, definitive: true });
				}
				return { access: "replacement-access", refresh: "replacement-refresh", expires: Date.now() + HOUR_MS };
			},
			getApiKey: credential => credential.access,
		});
		const localStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		store = localStore;
		await localStore.saveOAuth(PROVIDER, { access: "original-access", refresh: secret, expires: 0 });
		const id = localStore.listAuthCredentials(PROVIDER)[0]!.id;
		if (reason === "lease_lost" || reason === "peer_replaced") {
			const update = localStore.tryUpdateAuthCredentialIfMatches.bind(localStore);
			vi.spyOn(localStore, "tryUpdateAuthCredentialIfMatches").mockImplementationOnce((...args) => {
				// Another process acquires the expired lease before this write reaches its fence.
				setSystemTime(new Date(Date.now() + 61_000));
				expect(localStore.tryAcquireCredentialRefreshLease(id, "fixture-peer", Date.now() + HOUR_MS)).toBe(true);
				if (reason === "peer_replaced") {
					localStore.updateAuthCredential(id, {
						type: "oauth",
						access: "peer-access",
						refresh: "peer-refresh",
						expires: Date.now() + HOUR_MS,
					});
				}
				return update(...args);
			});
		} else if (reason === "refresh_failed") {
			vi.spyOn(localStore, "tryUpdateAuthCredentialIfMatches").mockImplementation(() => {
				throw new Error(`database write failed: ${echo} HTTP 418`);
			});
		} else if (reason === "store_busy") {
			vi.spyOn(localStore, "tryUpdateAuthCredentialIfMatches").mockImplementation(() => {
				// Reach the persistence retry deadline without making the test wait for it.
				setSystemTime(new Date(Date.now() + 61_000));
				throw Object.assign(new Error(`database is locked: ${echo}`), { code: "SQLITE_BUSY" });
			});
		}
		const storage = new AuthStorage(localStore);
		storages.push(storage);
		await storage.credentials.reload();
		const bearer = "fixture-broker-diagnostic-bearer";
		broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [bearer],
			disableRefresher: true,
		});
		const events: logger.LogEvent[] = [];
		const unsubscribe = logger.registerLogSink(event => events.push(event));
		try {
			const result = await fetch(`${broker.url}/v1/credential/${id}/refresh?reason=expiry`, {
				method: "POST",
				headers: { authorization: `Bearer ${bearer}` },
			});
			if (reason === "peer_replaced") {
				expect(result.status).toBe(200);
				expect(await result.json()).toMatchObject({ entry: { credential: { access: "peer-access" } } });
			} else {
				expect(result.status).toBe(500);
				expect(await result.json()).toEqual({ error: reason });
				expect(events).toContainEqual(
					expect.objectContaining({
						message: "auth-broker refresh failed",
						context: expect.objectContaining({ id, reason, upstreamStatus }),
					}),
				);
			}
			expect(events).toContainEqual(
				expect.objectContaining({ message: diagnostic, context: expect.objectContaining({ credentialId: id }) }),
			);
			const disabled = await storage.credentials.listDisabled(PROVIDER);
			if (reason === "invalid_grant") {
				expect(disabled).toContainEqual(
					expect.objectContaining({ id, cause: "oauth refresh failed: invalid_grant" }),
				);
			} else {
				expect(disabled).toHaveLength(0);
				expect(localStore.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({
					access: reason === "peer_replaced" ? "peer-access" : "original-access",
				});
			}
			const diagnostics = JSON.stringify({ events, disabled });
			expect(diagnostics).not.toContain(secret);
			expect(diagnostics).not.toContain(encoded);
		} finally {
			unsubscribe();
		}
	});

	for (const mode of ["refresh-by-id", "pool", "override", "switch", "expiry"] as const) {
		test(`${mode}: coalesces concurrent refreshes and preserves newer tokens`, async () => {
			let exchanges = 0;
			const refreshTokens: string[] = [];
			const concurrentRecovery = Promise.withResolvers<void>();
			tokenServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const form = new URLSearchParams(await request.text());
					refreshTokens.push(form.get("refresh_token") ?? "");
					exchanges += 1;
					const mint = exchanges;
					if (mint === 2 || (mode === "expiry" && mint === 1)) await concurrentRecovery.promise;
					return Response.json({
						access: `fake-access-${mint}`,
						refresh: `fake-refresh-${mint}`,
						expires: Date.now() + HOUR_MS,
					});
				},
			});
			const tokenUrl = tokenServer.url;
			registerOAuthProvider({
				id: PROVIDER,
				name: "Rejected Access Test",
				sourceId: SOURCE,
				async login() {
					throw new Error("test does not log in");
				},
				async refreshToken(credential, signal): Promise<OAuthCredentials> {
					const response = await fetch(tokenUrl, {
						method: "POST",
						body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refresh }),
						signal,
					});
					return (await response.json()) as OAuthCredentials;
				},
				getApiKey: credential => credential.access,
			});
			store = new SqliteAuthCredentialStore(new Database(":memory:"));
			await store.saveOAuth(PROVIDER, {
				access: "fake-access-0",
				refresh: "fake-refresh-0",
				expires: mode === "expiry" ? 0 : Date.now() + HOUR_MS,
				accountId: "target-account",
			});
			await store.saveOAuth(PROVIDER, {
				access: "sibling-access",
				refresh: "sibling-refresh",
				expires: Date.now() + HOUR_MS,
				accountId: "sibling-account",
			});
			const brokerStorage = new AuthStorage(store);
			storages.push(brokerStorage);
			await brokerStorage.credentials.reload();
			broker = startAuthBroker({
				storage: brokerStorage,
				bind: "127.0.0.1:0",
				bearerTokens: ["fake-broker-bearer"],
				disableRefresher: true,
			});
			const client = new AuthBrokerClient({ url: broker.url, token: "fake-broker-bearer" });
			const id = store.listAuthCredentials(PROVIDER)[0]!.id;
			const sibling = store.listAuthCredentials(PROVIDER)[1]!;
			const expiredSnapshot = mode === "expiry" ? await client.fetchSnapshot() : undefined;
			if (mode !== "expiry") {
				await client.refreshCredential(id);
				expect(exchanges).toBe(1);
			}
			const snapshot = expiredSnapshot ?? (await client.fetchSnapshot());
			if (snapshot.status !== 200) throw new Error("expected broker snapshot");
			const consumers = await Promise.all(
				[0, 1, 2].map(async () => {
					const remote = new RemoteAuthCredentialStore({
						client: new AuthBrokerClient({ url: broker!.url, token: "fake-broker-bearer" }),
						initialSnapshot: snapshot.snapshot,
						streamSnapshots: false,
					});
					remotes.push(remote);
					const storage = new AuthStorage(remote, {
						refreshOAuthCredential: mode === "override" ? remote.refreshOAuthCredential.bind(remote) : undefined,
					});
					storages.push(storage);
					await storage.credentials.reload();
					if (mode === "pool" || mode === "override") {
						// Recovery follows a request, so retain that request's account affinity.
						expect(await storage.keys.get(PROVIDER, "consumer", { accountIds: ["target-account"] })).toBe(
							"fake-access-1",
						);
					}
					return storage;
				}),
			);
			let recoveries = 0;
			const refresh = brokerStorage.oauth.refresh.bind(brokerStorage.oauth);
			vi.spyOn(brokerStorage.oauth, "refresh").mockImplementation((credentialId, signal, options) => {
				recoveries += 1;
				if (recoveries === 2) concurrentRecovery.resolve();
				return refresh(credentialId, signal, options);
			});
			const recover = async (storage: AuthStorage, rejectedAccess: string) => {
				if (mode === "expiry") {
					return storage.keys.get(PROVIDER, "consumer", { accountIds: ["target-account"] });
				}
				if (mode === "switch") {
					const fingerprint = await storage.keys.fingerprintPinned(id, PROVIDER);
					if (!fingerprint) throw new Error("missing pinned fingerprint");
					const pinned = await pinnedCredential(
						storage,
						{ provider: PROVIDER, credentialId: id, fingerprint },
						"fake-model",
						"consumer",
						new AbortController().signal,
					);
					if (!pinned) throw new Error("missing pinned credential");
					const resolved = await pinned.resolver({
						lastChance: false,
						error: Object.assign(new Error("fake rejected token"), { status: 401 }),
						previousKey: rejectedAccess,
					});
					return typeof resolved === "string" ? resolved : resolved?.apiKey;
				}
				if (mode === "refresh-by-id") {
					const entry = await storage.oauth.refresh(id, undefined, { reason: "auth-recovery", rejectedAccess });
					return entry.credential.type === "oauth" ? entry.credential.access : undefined;
				}
				return storage.keys.get(PROVIDER, "consumer", {
					accountIds: ["target-account"],
					forceRefresh: true,
					refreshReason: "auth-recovery",
					rejectedAccessToken: rejectedAccess,
				});
			};
			if (mode === "expiry") {
				const usageRefresh = brokerStorage.keys.get(PROVIDER, "usage", { accountIds: ["target-account"] });
				const lateRefreshes = consumers.map(async () => {
					const result = await client.refreshCredential(id, undefined, "expiry");
					return result.entry.credential.type === "oauth" ? result.entry.credential.access : undefined;
				});
				const ordinaryRefreshes = consumers.map(storage => recover(storage, "fake-access-0"));
				expect(
					(await Promise.all([usageRefresh, ...lateRefreshes, ...ordinaryRefreshes])) as (string | undefined)[],
				).toEqual(Array(7).fill("fake-access-1"));
				// A gateway refresh arriving after that single flight must reuse it too.
				const delayed = await client.refreshCredential(id, undefined, "expiry");
				expect(delayed.entry.credential).toMatchObject({ access: "fake-access-1" });
				expect(exchanges).toBe(1);
				expect(store.listAuthCredentials(PROVIDER)[1]).toEqual(sibling);
				return;
			}
			expect(await Promise.all(consumers.map(storage => recover(storage, "fake-access-1")))).toEqual([
				"fake-access-2",
				"fake-access-2",
				"fake-access-2",
			]);
			expect(exchanges).toBe(2);
			expect(refreshTokens).toEqual(["fake-refresh-0", "fake-refresh-1"]);
			expect(await recover(consumers[0]!, "fake-access-0")).toBe("fake-access-2");
			expect(exchanges).toBe(2);
			expect(store.listAuthCredentials(PROVIDER)[1]).toEqual(sibling);
		});
	}
});
