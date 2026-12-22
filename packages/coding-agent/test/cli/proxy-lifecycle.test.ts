import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import { readLines } from "@oh-my-pi/pi-utils";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
const NETWORK_GUARD = path.resolve(import.meta.dir, "../fixtures/proxy-loopback-only.ts");
const HOST_FIXTURE = path.resolve(import.meta.dir, "../fixtures/proxy-lifecycle-host.ts");
const MODEL = "claude-sonnet-4-6";
const DEADLINE = 90_000;

function mockBroker(label: string, providers: readonly string[], bootstrapOnly = false) {
	const token = `${label}-broker-secret`;
	let ready = true;
	const routingUsage = Promise.withResolvers<void>();
	const usageRequests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			if (!ready || req.headers.get("authorization") !== `Bearer ${token}`) {
				return Response.json({ error: "unauthorized" }, { status: 401 });
			}
			const url = new URL(req.url);
			const { pathname } = url;
			const now = Date.now();
			if (pathname === "/v1/snapshot") {
				if (bootstrapOnly) ready = false;
				return Response.json({
					generation: 1,
					generatedAt: now,
					serverNowMs: now,
					refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: 0 },
					credentials: providers.map((provider, index) => ({
						id: index + 1,
						provider,
						identityKey: null,
						rotatesInMs: null,
						credential: { type: "api_key", key: `${label}-provider-secret` },
					})),
				});
			}
			if (pathname.startsWith("/v1/usage") && req.method === "GET") usageRequests.push(pathname + url.search);
			if (pathname === "/v1/usage") {
				routingUsage.resolve();
				return Response.json({ generatedAt: now, reports: [] });
			}
			if (pathname === "/v1/usage/observed") return Response.json({ ok: true });
			return new Response(null, { status: 404 });
		},
	});
	return {
		server,
		token,
		routingUsage: routingUsage.promise,
		usageRequests,
		deny: () => {
			ready = false;
		},
	};
}

function profile(
	home: string,
	name: string,
	broker: { token: string; server: Bun.Server<undefined> } | undefined,
	environment: Record<string, string> = {},
	preload?: string,
) {
	const root = path.join(home, ".omp-proxy-test", "profiles", name);
	function spawn(args: string[], signal?: AbortSignal) {
		return Bun.spawn(
			[process.execPath, ...(preload ? ["--preload", preload] : []), CLI, "--profile", name, ...args],
			{
				cwd: home,
				env: {
					HOME: home,
					USERPROFILE: home,
					PATH: process.env.PATH,
					PI_CONFIG_DIR: ".omp-proxy-test",
					...(broker && {
						PI_CODING_AGENT_DIR: path.join(root, "agent"),
						OMP_AUTH_BROKER_URL: broker.server.url.origin,
						OMP_AUTH_BROKER_TOKEN: broker.token,
					}),
					NO_COLOR: "1",
					...environment,
				},
				stdout: "pipe",
				signal,
				stderr: "pipe",
				stdin: "ignore",
			},
		);
	}
	const cmd = async (...args: string[]) => {
		const proc = spawn(args, AbortSignal.timeout(70_000));
		const [stdout, stderr, exit] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
		return { stdout, stderr, exit, signal: proc.signalCode };
	};
	return { root, cmd, spawn };
}

async function restrictDiscovery(root: string, ...providers: string[]): Promise<void> {
	const disabled = new Set([
		...getBundledProviders(),
		...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId),
	]);
	for (const provider of providers) disabled.delete(provider);
	await Bun.write(path.join(root, "agent", "config.toml"), `disabledProviders = ${JSON.stringify([...disabled])}\n`);
}

interface Status {
	running: boolean;
	ready: boolean;
	profilePath: string;
	catalogSize: number | null;
	listener: { url: string; hostname: string; port: number; pid: number };
	broker: { ready: boolean; credentialCount: number };
}

async function status(client: {
	cmd: (
		...args: string[]
	) => Promise<{ stdout: string; stderr: string; exit: number; signal: number | NodeJS.Signals | null }>;
}): Promise<Status> {
	const reply = await client.cmd("proxy", "status", "--json");
	if (!reply.stdout) {
		throw new Error(
			`proxy status --json returned no output (exit ${reply.exit}${reply.signal ? `, ${reply.signal}` : ""}): ${
				reply.stderr.trim() || "(empty stderr)"
			}`,
		);
	}
	return JSON.parse(reply.stdout) as Status;
}

function api(url: string, route: string, token?: string, init: RequestInit = {}): Promise<Response> {
	return fetch(`${url}${route}`, {
		...init,
		headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
		signal: AbortSignal.timeout(10_000),
	});
}

/** Read the data listener even when the optional legacy runtime record is unavailable. */
function waitForListener(stdout: ReadableStream<Uint8Array>, stderr?: Promise<string>): Promise<string> {
	const listener = Promise.withResolvers<string>();
	const decoder = new TextDecoder();
	void (async () => {
		let announced = false;
		// Keep draining stdout after readiness: closing it can stop the daemon on its next write.
		for await (const line of readLines(stdout)) {
			if (announced) continue;
			const url = /http:\/\/127\.0\.0\.1:\d+/.exec(decoder.decode(line))?.[0];
			if (url) {
				announced = true;
				listener.resolve(url);
			}
		}
		if (!announced) listener.reject(new Error(`Gateway exited without opening a listener. ${(await stderr) ?? ""}`));
	})().catch(listener.reject);
	return raceWithSignal(listener.promise, AbortSignal.timeout(20_000));
}

test("proxy network guard refuses redirects, non-loopback preconnect and an off-host Anthropic rewrite", async () => {
	let redirected = false;
	using listener = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			if (new URL(req.url).pathname === "/target") {
				redirected = true;
				return new Response(null, { status: 204 });
			}
			return Response.redirect(new URL("/target", req.url).href);
		},
	});
	async function run(script: string, env: Record<string, string> = {}) {
		const proc = Bun.spawn([process.execPath, "--preload", NETWORK_GUARD, "--eval", script], {
			env,
			stdout: "ignore",
			stderr: "pipe",
			signal: AbortSignal.timeout(5_000),
		});
		return { exit: await proc.exited, stderr: await proc.stderr.text() };
	}
	const [redirect, preconnect, rewrite] = await Promise.all([
		run('try { await fetch(process.env.TEST_URL, { redirect: "follow" }); } catch { process.exit(7); }', {
			TEST_URL: listener.url.origin,
		}),
		run('fetch.preconnect("https://non-loopback.invalid")'),
		run('await fetch("https://api.anthropic.com/v1/models")', {
			ANTHROPIC_BASE_URL: "https://non-loopback.invalid",
		}),
	]);
	expect(redirect.exit).toBe(7);
	expect(redirected).toBe(false);
	for (const attempt of [preconnect, rewrite]) {
		expect(attempt.exit).toBe(1);
		expect(attempt.stderr).toContain("Non-loopback request refused in proxy test: https://non-loopback.invalid");
	}
});

test(
	"managed stop releases the profile lease while a sent video POST never acknowledges",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-video-stop-"));
		const broker = mockBroker("video-stop", ["openrouter"]);
		const dispatched = Promise.withResolvers<void>();
		const notification = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				dispatched.resolve();
				return new Response(null, { status: 204 });
			},
		});
		const client = profile(
			home,
			"video-stop",
			broker,
			{
				NPI_TEST_STALLED_VIDEO_NOTIFICATION: notification.url.origin,
			},
			NETWORK_GUARD,
		);
		await restrictDiscovery(client.root, "openrouter");
		const start = () => client.spawn(["proxy", "start", "--foreground", "--bind=127.0.0.1:0"]);
		const first = start();
		let replacement: Bun.Subprocess | undefined;
		try {
			const url = await waitForListener(first.stdout, first.stderr.text());
			// An older broker ignores the opt-in and still serves ordinary usage;
			// the startup poll must not need a second route or an inference request.
			await raceWithSignal(broker.routingUsage, AbortSignal.timeout(10_000));
			const token = (await Bun.file(path.join(client.root, "auth-gateway.token")).text()).trim();
			const submit = api(url, "/v1/videos", token, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "openrouter/google/veo-3.1", prompt: "Lighthouse" }),
			});
			void submit.catch(() => {});
			await raceWithSignal(
				Promise.race([
					dispatched.promise,
					submit.then(async response => {
						throw new Error(`video did not reach transport (${response.status}): ${await response.text()}`);
					}),
				]),
				AbortSignal.timeout(10_000),
			);
			const stopped = await raceWithSignal(client.cmd("proxy", "stop"), AbortSignal.timeout(12_000));
			expect(stopped.exit).toBe(0);
			expect(await raceWithSignal(first.exited, AbortSignal.timeout(5_000))).toBe(0);
			expect(broker.usageRequests).toEqual(["/v1/usage?meter=1&resetOffers=1"]);

			const next = start();
			replacement = next;
			const nextUrl = await waitForListener(next.stdout, next.stderr.text());
			const ownerActivity = await api(nextUrl, "/admin/api/activity", token);
			expect(await ownerActivity.json()).toMatchObject({
				unreconciledVideo: [{ model: "openrouter/google/veo-3.1", reason: "acknowledgment_unknown" }],
			});
			expect((await client.cmd("proxy", "stop")).exit).toBe(0);
			expect(await next.exited).toBe(0);
		} finally {
			for (const proc of [first, replacement]) {
				if (proc && proc.exitCode === null) proc.kill("SIGKILL");
				await proc?.exited;
			}
			await notification.stop(true);
			await broker.server.stop(true);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"one foreground lease per canonical profile, without disclosing the nonce in directory entries",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-alias-"));
		const broker = mockBroker("aliases", []);
		const first = profile(home, "office", broker);
		await fs.mkdir(first.root, { recursive: true });
		await fs.symlink(path.join(home, ".omp-proxy-test"), path.join(home, ".alias"), "junction");
		const alias = profile(home, "office", broker, { PI_CONFIG_DIR: ".alias" });
		const names = new Set<string>();
		const watch = new AbortController();
		const watching = (async () => {
			try {
				for await (const event of fs.watch(first.root, { signal: watch.signal })) {
					if (event.filename?.startsWith("auth-gateway.runtime.json.")) names.add(event.filename);
					if (event.filename === "auth-gateway.runtime.json") return;
				}
			} catch (error) {
				if (!watch.signal.aborted) throw error;
			}
		})();
		const proc = first.spawn(["proxy", "start", "--foreground", "--bind=127.0.0.1:0"]);
		const stderr = proc.stderr.text();
		try {
			const url = await waitForListener(proc.stdout);
			await watching;
			const record = await Bun.file(path.join(first.root, "auth-gateway.runtime.json")).json();
			if (process.platform === "linux") expect(names.size).toBeGreaterThan(0);
			expect([...names].some(name => name.includes(record.control.nonce))).toBe(false);

			const duplicate = alias.spawn(["proxy", "start", "--foreground", "--bind=127.0.0.1:0"]);
			const duplicateErr = duplicate.stderr.text();
			try {
				const exit = await Promise.race([
					duplicate.exited,
					waitForListener(duplicate.stdout).then(
						() => 0,
						() => duplicate.exited,
					),
				]);
				expect(exit).toBe(1);
				expect(await duplicateErr).toContain("already running");
			} finally {
				if (duplicate.exitCode === null && duplicate.signalCode === null) duplicate.kill();
				await duplicate.exited;
			}
			expect((await status(alias)).listener.url).toBe(url);
			expect((await alias.cmd("proxy", "stop")).exit).toBe(0);
			expect(await proc.exited, await stderr).toBe(0);
		} finally {
			watch.abort();
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			await Promise.all([proc.exited, watching, broker.server.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test.skipIf(process.platform === "win32")(
	"a conflicting shared temp entry does not prevent filesystem-sidecar startup",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-temp-collision-"));
		const broker = mockBroker("temp-collision", []);
		const occupied = path.join(home, `npi-proxy-leases-${process.getuid!()}`);
		await Bun.write(occupied, "not the gateway's directory");
		const client = profile(home, "collision", broker, { NPI_TEST_OCCUPIED_TMP_ENTRY: occupied }, HOST_FIXTURE);
		const proc = client.spawn(["proxy", "start", "--foreground", "--bind=127.0.0.1:0"]);
		const stderr = proc.stderr.text();
		try {
			const url = await waitForListener(proc.stdout).catch(async error => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill();
				throw new Error(`${error}: ${await stderr}`);
			});
			expect((await api(url, "/healthz")).ok).toBe(true);
			if (process.platform === "linux") {
				// Verify that the simulated flock path actually ran, not the kernel path.
				const sidecarDir = await fs.stat(path.join(client.root, ".auth-gateway-locks"));
				expect(sidecarDir.isDirectory()).toBe(true);
				expect(sidecarDir.mode & 0o077).toBe(0);
			}
			expect((await client.cmd("proxy", "stop")).exit).toBe(0);
			expect(await proc.exited, await stderr).toBe(0);
			expect(await Bun.file(occupied).text()).toBe("not the gateway's directory");
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			await Promise.all([proc.exited, broker.server.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test.skipIf(process.platform === "win32")(
	"Darwin resolves its lease in the user cache directory, not the temp directory",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-cache-lease-"));
		const broker = mockBroker("darwin-lease", []);
		await fs.mkdir(path.join(home, "cache"), { mode: 0o700 });
		await fs.mkdir(path.join(home, "temp"), { mode: 0o700 });
		const client = profile(home, "lease", broker, { NPI_TEST_DARWIN_USER_DIRS: home }, HOST_FIXTURE);
		const proc = client.spawn(["proxy", "start", "--foreground", "--bind=127.0.0.1:0"]);
		const stderr = proc.stderr.text();
		try {
			const url = await waitForListener(proc.stdout).catch(async error => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill();
				throw new Error(`${error}: ${await stderr}`);
			});
			expect((await api(url, "/healthz")).ok).toBe(true);
			proc.kill();
			expect(await proc.exited, await stderr).toBe(0);
			const queries = (await stderr).split("\n").filter(line => line.startsWith("fixture: getconf "));
			expect(queries).toEqual(["fixture: getconf DARWIN_USER_CACHE_DIR"]);
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			await Promise.all([proc.exited, broker.server.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"legacy serves and pairs when runtime publication fails, but managed foreground start fails closed",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-legacy-runtime-"));
		const broker = mockBroker("legacy", []);
		const client = profile(home, "legacy", broker);
		// Reserve the publication destination without changing the rest of the profile's permissions.
		const blocked = path.join(client.root, "auth-gateway.runtime.json");
		await fs.mkdir(blocked, { recursive: true });
		await Bun.write(path.join(blocked, "keep"), "do not remove");
		const legacy = client.spawn(["auth-gateway", "serve", "--bind=127.0.0.1:0"]);
		const legacyErr = legacy.stderr.text();
		try {
			const url = await waitForListener(legacy.stdout).catch(async error => {
				if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill();
				throw new Error(`${error}: ${await legacyErr}`);
			});
			expect((await api(url, "/healthz")).ok).toBe(true);
			const token = (await Bun.file(path.join(client.root, "auth-gateway.token")).text()).trim();
			const assertPairing = (reply: { stdout: string; stderr: string; exit: number }, expected: URL) => {
				expect(reply.exit, reply.stderr).toBe(0);
				const pairing = JSON.parse(reply.stdout);
				expect(pairing.running).toBe(true);
				expect(pairing.url).toBe(expected.origin);
				expect(new URL(pairing.link).searchParams.get("token")).toBe(token);
			};
			const bind = new URL(url);
			const unreadable = { NPI_TEST_UNREADABLE_RUNTIME_FILE: blocked };
			const explicit = profile(home, "legacy", broker, unreadable, HOST_FIXTURE);
			const linked = await explicit.cmd(
				"auth-gateway",
				"link",
				"--json",
				`--bind=${bind.host}`,
				`--host=${bind.hostname}`,
			);
			assertPairing(linked, bind);
			expect(linked.stderr).not.toContain("fixture: attempted runtime read");
			const implicit = profile(
				home,
				"legacy",
				broker,
				{ ...unreadable, NPI_TEST_IMPLICIT_HEALTH_TARGET: url },
				HOST_FIXTURE,
			);
			const fallback = await implicit.cmd("auth-gateway", "link", "--json", "--host=127.0.0.1");
			assertPairing(fallback, new URL("http://127.0.0.1:4000"));
			expect(fallback.stderr).toContain("fixture: attempted runtime read");
			legacy.kill();
			expect(await legacy.exited).toBe(0);
			const managed = await client.cmd("proxy", "start", "--foreground", "--bind=127.0.0.1:0");
			expect(managed.exit).toBe(1);
			expect(await Bun.file(path.join(blocked, "keep")).text()).toBe("do not remove");
		} finally {
			if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill("SIGKILL");
			await Promise.all([legacy.exited, broker.server.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"pairing refuses a live no-auth gateway even behind an unrelated 401",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-no-auth-link-"));
		const broker = mockBroker("no-auth-link", []);
		const client = profile(home, "legacy", broker);
		const token = "stored-owner-token-from-authenticated-run";
		const blocked = path.join(client.root, "auth-gateway.runtime.json");
		await fs.mkdir(blocked, { recursive: true });
		await Bun.write(path.join(blocked, "keep"), "unpublishable");
		await Bun.write(path.join(client.root, "auth-gateway.token"), token);
		const proc = client.spawn(["auth-gateway", "serve", "--no-auth", "--bind=127.0.0.1:0"]);
		const stderr = proc.stderr.text();
		let front: Bun.Server<undefined> | undefined;
		try {
			const url = await waitForListener(proc.stdout).catch(async error => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill();
				throw new Error(`${error}: ${await stderr}`);
			});
			const models = await api(url, "/v1/models");
			expect(models.status).toBe(200);
			await models.body?.cancel();
			const refused = async (address: string, noAuth: boolean) => {
				const reply = await client.cmd("auth-gateway", "link", "--json", `--bind=${new URL(address).host}`);
				expect(reply.exit, reply.stderr).toBe(1);
				const result = JSON.parse(reply.stdout);
				if (noAuth) {
					expect(result.running).toBe(true);
					expect(result.error).toContain("--no-auth");
				}
				expect(result.link).toBeUndefined();
				expect(`${reply.stdout}${reply.stderr}`).not.toContain(token);
			};
			await refused(url, true);

			let health: "forward" | "missing-identity" | "missing-mode" = "forward";
			front = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(req) {
					if (new URL(req.url).pathname === "/healthz") {
						if (health === "forward") return api(url, "/healthz");
						if (health === "missing-identity") return Response.json({ ok: true, auth: "owner-bearer" });
						return Response.json({ ok: true, service: "neopi-auth-gateway" });
					}
					return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="fixture"' } });
				},
			});
			expect((await api(front.url.origin, "/v1/models")).status).toBe(401);
			await refused(front.url.origin, true);
			health = "missing-identity";
			await refused(front.url.origin, false);
			health = "missing-mode";
			await refused(front.url.origin, false);
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill();
			await Promise.all([proc.exited, broker.server.stop(true), front?.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"detached startup rejects a broker that accepted only its bootstrap snapshot",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-bootstrap-"));
		const broker = mockBroker("bootstrap-only", [], true);
		const client = profile(home, "bootstrap", broker);
		try {
			const started = await client.cmd("proxy", "start", "--bind=127.0.0.1:0", "--json");
			expect(started.exit).toBe(1);
			expect(started.stdout).toBe("");
			expect(started.stderr).toContain("broker is not ready");
			expect((await status(client)).running).toBe(false);
			expect(await Bun.file(path.join(client.root, "auth-gateway.runtime.json")).exists()).toBe(false);
		} finally {
			await client.cmd("proxy", "stop");
			await broker.server.stop(true);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"detached start, racing start, stale runtime and broker readiness are profile-local",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-process-"));
		const firstBroker = mockBroker("personal", []);
		const secondBroker = mockBroker("office", ["fixture-no-provider"]);
		let forwarded = false;
		const ambientProxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				forwarded = true;
				return new Response(null, { status: 502 });
			},
		});
		const first = profile(home, "home", firstBroker);
		const second = profile(home, "office", secondBroker);
		try {
			const starts = await Promise.all([
				first.cmd("proxy", "start", "--bind=127.0.0.1:0", "--json"),
				first.cmd("proxy", "start", "--bind=127.0.0.1:0", "--json"),
				first.cmd("proxy", "start", "--bind=0.0.0.0:0"),
			]);
			expect(
				starts
					.slice(0, 2)
					.map(result => result.exit)
					.sort(),
			).toEqual([0, 1]);
			expect(starts[2]?.stderr).toContain("must listen on a numeric loopback address");
			expect(starts.slice(0, 2).find(result => result.exit === 1)?.stderr).toContain("already running");

			// A stale record pointing at a real gateway (with even its private control
			// metadata intact) cannot be used from another profile to report or stop it.
			const firstRuntime = path.join(first.root, "auth-gateway.runtime.json");
			const secondRuntime = path.join(second.root, "auth-gateway.runtime.json");
			await fs.mkdir(second.root, { recursive: true });
			await fs.copyFile(firstRuntime, secondRuntime);

			// Overlap independent CLI launches without racing the lifecycle transitions.
			const [firstLive, stale] = await Promise.all([status(first), status(second)]);
			expect(firstLive).toMatchObject({
				running: true,
				ready: true,
				profilePath: first.root,
				catalogSize: 0,
				listener: { hostname: "127.0.0.1" },
				broker: { credentialCount: 0 },
			});
			expect(firstLive.listener.port).toBeGreaterThan(0);
			expect(new URL(firstLive.listener.url).port).toBe(String(firstLive.listener.port));
			expect((await api(firstLive.listener.url, "/healthz")).ok).toBe(true);
			expect((await api(firstLive.listener.url, "/v1/models")).status).toBe(401);

			expect(stale).toMatchObject({
				running: false,
				profilePath: second.root,
				catalogSize: null,
			});
			expect((await second.cmd("proxy", "stop", "--json")).stdout.trim()).toBe('{"stopped":false}');
			expect((await status(first)).running).toBe(true);
			const started = await second.cmd("proxy", "start", "--bind=127.0.0.1:0");
			expect(started.exit, started.stderr).toBe(0);
			const [secondLive, created] = await Promise.all([
				status(second),
				first.cmd("proxy", "key", "create", "personal-ci", "--all-models"),
			]);
			expect(secondLive.broker.credentialCount).toBe(1);
			expect(secondLive.listener.port).not.toBe(firstLive.listener.port);

			expect(created.exit, created.stderr).toBe(0);
			const key = created.stdout.trim();
			const owner = (await Bun.file(path.join(first.root, "auth-gateway.token")).text()).trim();
			const proxiedEnv = profile(home, "home", firstBroker, {
				HTTP_PROXY: ambientProxy.url.origin,
				http_proxy: ambientProxy.url.origin,
				NO_PROXY: "",
			});
			const [admin, secondKeys] = await Promise.all([
				proxiedEnv.cmd("proxy", "admin", "link"),
				second.cmd("proxy", "key", "list", "--json"),
			]);
			expect(admin.stdout.trim()).toBe(`${firstLive.listener.url}/admin`);
			expect(forwarded).toBe(false);
			expect((await api(firstLive.listener.url, "/stop", owner, { method: "POST" })).status).toBe(404);
			expect(JSON.stringify(firstLive)).not.toContain(owner);
			expect(JSON.stringify(firstLive)).not.toContain(firstBroker.token);
			expect((await api(firstLive.listener.url, "/admin/api/keys", key)).status).toBe(403);
			expect((await api(firstLive.listener.url, "/v1/models", key)).status).toBe(200);
			expect((await api(secondLive.listener.url, "/v1/models", key)).status).toBe(401);
			expect((await api(secondLive.listener.url, "/admin/api/keys", owner)).status).toBe(401);
			expect(secondKeys.stdout.trim()).toBe('{"keys":[]}');

			firstBroker.deny();
			const [firstDenied, secondReady] = await Promise.all([status(first), status(second)]);
			expect(firstDenied).toMatchObject({ running: true, ready: false, broker: { ready: false } });
			expect(secondReady.ready).toBe(true);
			const revoked = await first.cmd("proxy", "key", "revoke", "personal-ci");
			expect(revoked.exit, revoked.stderr).toBe(0);
			expect((await api(firstLive.listener.url, "/v1/models", key)).status).toBe(401);
			expect((await first.cmd("proxy", "stop", "--json")).stdout.trim()).toBe('{"stopped":true}');
			expect(await Bun.file(firstRuntime).exists()).toBe(false);
			await expect(api(firstLive.listener.url, "/healthz")).rejects.toThrow();
			expect((await status(second)).ready).toBe(true);
		} finally {
			await Promise.all([first.cmd("proxy", "stop"), second.cmd("proxy", "stop")]);
			await Promise.all([firstBroker.server.stop(true), secondBroker.server.stop(true), ambientProxy.stop(true)]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"independent gateway profiles isolate catalogs, member keys, broker accounts and settled spend",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-cutover-"));
		const running: Bun.Subprocess[] = [];
		const calls: string[] = [];
		using upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const route = new URL(req.url).pathname;
				if (route === "/v1/models") return Response.json({ data: [] });
				const body = (await req.json()) as { model: string };
				const token = req.headers.get("x-api-key") ?? req.headers.get("authorization");
				const events =
					route === "/v1/messages" && body.model === MODEL && token === "personal-provider-secret"
						? [
								{
									type: "message_start",
									message: {
										id: "msg_home",
										type: "message",
										role: "assistant",
										model: body.model,
										content: [],
										usage: { input_tokens: 120, output_tokens: 0 },
									},
								},
								{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
								{
									type: "content_block_delta",
									index: 0,
									delta: { type: "text_delta", text: "personal reply" },
								},
								{ type: "content_block_stop", index: 0 },
								{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 16 } },
								{ type: "message_stop" },
							]
						: route === "/v1/responses" &&
							  body.model === "gpt-4.1-mini" &&
							  token === "Bearer office-provider-secret"
							? [
									{
										type: "response.output_item.added",
										output_index: 0,
										item: { type: "message", id: "msg_office", role: "assistant", content: [] },
									},
									{
										type: "response.output_text.delta",
										item_id: "msg_office",
										output_index: 0,
										content_index: 0,
										delta: "office reply",
									},
									{
										type: "response.completed",
										response: {
											id: "resp_office",
											status: "completed",
											usage: { input_tokens: 240, output_tokens: 30, total_tokens: 270 },
										},
									},
								]
							: null;
				if (!events) return new Response(null, { status: 401 });
				calls.push(body.model);
				return new Response(
					events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{
						headers: { "Content-Type": "text/event-stream" },
					},
				);
			},
		});
		const personalEnv = { ANTHROPIC_BASE_URL: upstream.url.origin };
		const officeEnv = { NPI_TEST_OPENAI_ORIGIN: upstream.url.origin };
		const brokerHome = profile(home, "home", undefined, personalEnv, NETWORK_GUARD);
		const brokerOffice = profile(home, "office", undefined, officeEnv, NETWORK_GUARD);
		function launch(client: typeof brokerHome, ...args: string[]) {
			const proc = client.spawn([...args, "--bind=127.0.0.1:0"]);
			running.push(proc);
			const stderr = proc.stderr.text();
			return { proc, stderr, url: waitForListener(proc.stdout, stderr) };
		}
		async function seed(client: typeof brokerHome, provider: string, key: string) {
			await restrictDiscovery(client.root, "anthropic", "openai");
			const storage = await AuthStorage.create(path.join(client.root, "agent", "agent.db"));
			try {
				await storage.credentials.set(provider, { type: "api_key", key });
			} finally {
				storage.close();
			}
		}
		try {
			await Promise.all([
				seed(brokerHome, "anthropic", "personal-provider-secret"),
				seed(brokerOffice, "openai", "office-provider-secret"),
			]);
			const homeBroker = launch(brokerHome, "auth-broker", "serve");
			const officeBroker = launch(brokerOffice, "auth-broker", "serve");
			const [homeBrokerUrl, officeBrokerUrl] = await Promise.all([homeBroker.url, officeBroker.url]);
			expect(homeBrokerUrl).not.toBe(officeBrokerUrl);
			const personal = profile(
				home,
				"home",
				undefined,
				{ ...personalEnv, OMP_AUTH_BROKER_URL: homeBrokerUrl },
				NETWORK_GUARD,
			);
			const office = profile(
				home,
				"office",
				undefined,
				{ ...officeEnv, OMP_AUTH_BROKER_URL: officeBrokerUrl },
				NETWORK_GUARD,
			);
			const startGateways = () => [personal, office].map(client => launch(client, "proxy", "start", "--foreground"));
			async function stopGateways(gateways: { proc: Bun.Subprocess; stderr: Promise<string> }[]) {
				for (const client of [personal, office]) expect((await client.cmd("proxy", "stop")).exit).toBe(0);
				for (const { proc, stderr } of gateways) expect(await proc.exited, await stderr).toBe(0);
			}
			const gateways = startGateways();
			const [homeUrl, officeUrl] = await Promise.all(gateways.map(gateway => gateway.url));
			expect(homeUrl).not.toBe(officeUrl);
			async function connect(client: typeof personal, url: string, model: string, provider: string) {
				const owner = (await Bun.file(path.join(client.root, "auth-gateway.token")).text()).trim();
				const minted = await client.cmd("proxy", "key", "create", "pilot", `--models=${model}`, "--cap-usd=10");
				expect(minted.exit, minted.stderr).toBe(0);
				const member = minted.stdout.trim();
				const catalog = (await (await api(url, "/v1/models", owner)).json()) as { data: { id: string }[] };
				expect(catalog.data.map(row => row.id)).toContain(model);
				expect(catalog.data.every(row => row.id.startsWith(`${provider}/`))).toBe(true);
				expect(await status(client)).toMatchObject({
					profilePath: client.root,
					ready: true,
					broker: { ready: true, credentialCount: 1 },
					catalogSize: catalog.data.length,
				});
				const health = await (await api(url, "/admin/api/health", owner)).json();
				expect(health).toMatchObject({ accounts: [{ id: 1, provider }], keys: [{ name: "pilot" }] });
				const scopedCatalog = await (await api(url, "/v1/models", member)).text();
				expect(scopedCatalog).not.toContain(client.root);
				expect(JSON.parse(scopedCatalog)).toMatchObject({ data: [{ id: model }] });
				return { url, owner, member, model };
			}
			const first = await connect(personal, homeUrl, `anthropic/${MODEL}`, "anthropic");
			const second = await connect(office, officeUrl, "openai/gpt-4.1-mini", "openai");
			for (const [a, b] of [
				[first, second],
				[second, first],
			]) {
				expect((await api(a.url, "/v1/me", b.member)).status).toBe(401);
				expect((await api(a.url, "/admin/api/health", b.owner)).status).toBe(401);
			}
			const me = async ({ url, member }: typeof first) => {
				const response = await api(url, "/v1/me", member);
				expect(response.status).toBe(200);
				return (await response.json()) as {
					spend: { caps: { spentUsd: number }[] };
					activity: { requestId: string; model: string; status: string }[];
				};
			};
			async function turn({ url, member, model }: typeof first, answer: string) {
				const response = await api(url, "/v1/chat/completions", member, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: "user", content: "hello" }] }),
				});
				const text = await response.text();
				expect(response.status, text).toBe(200);
				expect(text).toContain(answer);
				return response.headers.get("x-request-id");
			}
			const homeRequest = await turn(first, "personal reply");
			const homeAfter = await me(first);
			expect(homeAfter.spend.caps[0]?.spentUsd ?? 0).toBeGreaterThan(0);
			expect(homeAfter.activity).toMatchObject([
				{ requestId: homeRequest, model: first.model, status: "succeeded" },
			]);
			expect(await me(second)).toMatchObject({ spend: { caps: [{ spentUsd: 0 }] }, activity: [] });
			const officeRequest = await turn(second, "office reply");
			const officeAfter = await me(second);
			expect(officeAfter.spend.caps[0]?.spentUsd ?? 0).toBeGreaterThan(0);
			expect(officeAfter.activity).toMatchObject([
				{ requestId: officeRequest, model: second.model, status: "succeeded" },
			]);
			const homeAfterOffice = await me(first);
			expect(homeAfterOffice.spend.caps).toEqual(homeAfter.spend.caps);
			expect(homeAfterOffice.activity).toEqual(homeAfter.activity);
			expect(calls).toEqual([MODEL, "gpt-4.1-mini"]);
			expect(homeAfter.spend.caps[0]?.spentUsd).not.toBe(officeAfter.spend.caps[0]?.spentUsd);

			await stopGateways(gateways);
			const restarted = startGateways();
			const [newHomeUrl, newOfficeUrl] = await Promise.all(restarted.map(gateway => gateway.url));
			for (const [member, url, prior] of [
				[first, newHomeUrl, homeAfter],
				[second, newOfficeUrl, officeAfter],
			] as const) {
				const recovered = await me({ ...member, url });
				expect(recovered.spend.caps).toEqual(prior.spend.caps);
				expect(recovered.activity).toEqual(prior.activity);
			}
			await stopGateways(restarted);
		} finally {
			for (const proc of running) if (proc.exitCode === null && proc.signalCode === null) proc.kill();
			await Promise.all(running.map(proc => proc.exited));
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);

test(
	"stop cancels stalled discovery and durably settles the interrupted provider stream",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "npi-proxy-stream-"));
		const broker = mockBroker("stream", ["anthropic"]);
		const providerCancelled = Promise.withResolvers<void>();
		const discoveryOpened = Promise.withResolvers<void>();
		const discoveryCancelled = Promise.withResolvers<void>();
		let holdDiscovery = false;
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (new URL(req.url).pathname === "/v1/models") {
					if (!holdDiscovery) return Response.json({ data: [] });
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('{"data":['));
								discoveryOpened.resolve();
							},
							cancel() {
								discoveryCancelled.resolve();
							},
						}),
						{ headers: { "Content-Type": "application/json" } },
					);
				}
				if (
					new URL(req.url).pathname !== "/v1/messages" ||
					req.headers.get("x-api-key") !== "stream-provider-secret"
				) {
					return new Response(null, { status: 401 });
				}
				await req.json();
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						const events: Array<{ type: string; [key: string]: unknown }> = [
							{
								type: "message_start",
								message: {
									id: "msg_live",
									type: "message",
									role: "assistant",
									model: MODEL,
									content: [],
									usage: { input_tokens: 20, output_tokens: 0 },
								},
							},
							{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
							{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "before shutdown" } },
						];
						controller.enqueue(
							new TextEncoder().encode(
								events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
							),
						);
					},
					cancel() {
						providerCancelled.resolve();
					},
				});
				return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
			},
		});
		const client = profile(home, "stream", broker, { ANTHROPIC_BASE_URL: upstream.url.origin }, NETWORK_GUARD);
		await restrictDiscovery(client.root, "anthropic");
		const runtime = Bun.file(path.join(client.root, "auth-gateway.runtime.json"));
		const published = (async () => {
			for await (const _ of fs.watch(client.root, { signal: AbortSignal.timeout(12_000) })) {
				if (await runtime.exists()) return;
			}
			throw new Error("Runtime watcher stopped before proxy startup.");
		})();
		const proc = client.spawn(["auth-gateway", "serve", "--bind=127.0.0.1:0"]);
		const stderr = proc.stderr.text();
		const stdout = proc.stdout.text();
		try {
			await Promise.race([
				published,
				proc.exited.then(async exit => {
					throw new Error(`Foreground proxy exited with ${exit}: ${await stderr}`);
				}),
			]);
			const live = await status(client);
			expect(live).toMatchObject({ running: true, ready: true, broker: { credentialCount: 1 } });
			const issued = await client.cmd(
				"proxy",
				"key",
				"create",
				"stream",
				`--models=anthropic/${MODEL}`,
				"--cap-usd=10",
			);
			expect(issued.exit, issued.stderr).toBe(0);
			const token = issued.stdout.trim();
			const message: RequestInit = {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: `anthropic/${MODEL}`,
					stream: true,
					max_tokens: 256,
					messages: [{ role: "user", content: "hello" }],
				}),
			};
			// No earlier turn can seed the ledger: only this interrupted turn may be persisted.
			const response = await api(live.listener.url, "/v1/messages", token, message);
			if (response.status !== 200) throw new Error(`Proxy returned ${response.status}: ${await response.text()}`);
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			let partial = "";
			while (!partial.includes("before shutdown")) {
				const { value, done } = await reader.read();
				if (done) throw new Error(`Proxy stopped the stream without content: ${partial}`);
				partial += decoder.decode(value, { stream: true });
			}
			holdDiscovery = true;
			const owner = (await Bun.file(path.join(client.root, "auth-gateway.token")).text()).trim();
			const refresh = api(live.listener.url, "/v1/models/refresh", owner, {
				method: "POST",
				body: JSON.stringify({ provider: "anthropic" }),
			}).then(
				async reply => {
					await reply.body?.cancel();
				},
				() => {},
			);
			await raceWithSignal(discoveryOpened.promise, AbortSignal.timeout(7_000));
			const closed = (async () => {
				try {
					while (!(await reader.read()).done) {
						/* Drain until the listener closes. */
					}
				} catch (error) {
					if (error instanceof Error && error.name === "TimeoutError") throw error;
				}
			})();
			const stopped = await client.cmd("proxy", "stop");
			expect(stopped.exit, stopped.stderr).toBe(0);
			expect(await proc.exited, await stderr).toBe(0);
			await Promise.all([
				closed,
				refresh,
				raceWithSignal(providerCancelled.promise, AbortSignal.timeout(2_000)),
				raceWithSignal(discoveryCancelled.promise, AbortSignal.timeout(2_000)),
			]);
			expect(await Bun.file(path.join(client.root, "auth-gateway.runtime.json")).exists()).toBe(false);
			const spend = (await Bun.file(path.join(client.root, "auth-gateway.spend.json")).json()) as {
				windows: { period: string; client: string; enforcedTotalUsd: number }[];
			};
			const month = spend.windows.find(record => record.period === "month");
			expect(month?.client).toBe("stream");
			expect(month?.enforcedTotalUsd ?? 0).toBeGreaterThan(0);
			const drain = await Bun.file(path.join(client.root, "auth-gateway.drain.json")).json();
			// The loopback base URL replaces the resolved official Anthropic route.
			// Save the interrupted attempt's coverage without attributing it to an account.
			expect(drain).toMatchObject({
				series: [],
				unbound: [{ provider: "anthropic", spans: [[expect.any(Number), expect.any(Number)]] }],
			});
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			await Promise.all([proc.exited, upstream.stop(true), broker.server.stop(true), stdout]);
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	DEADLINE,
);
