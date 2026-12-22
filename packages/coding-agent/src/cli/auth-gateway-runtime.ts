import { timingSafeEqual } from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import * as stream from "node:stream";
import { hashAuthGatewayToken, isWildcardHost } from "@oh-my-pi/pi-ai/auth-gateway";
import { FileLock } from "@oh-my-pi/pi-natives";
import { APP_NAME, getConfigRootDir, isEnoent, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import * as bun from "bun";
import { spawnDetached } from "../subprocess/detached";
import { resolveCliEntryCmd, workerEnvFromParent } from "../subprocess/worker-client";
import { generateToken } from "./token-file";

/** Public fields of the private auth-gateway.runtime.json record. */
export interface AuthGatewayRuntime {
	pid: number;
	hostname: string;
	port: number;
	auth: "token" | "none";
	startedAt: number;
	version: string;
}

interface RuntimeRecord extends AuthGatewayRuntime {
	control?: { port: number; nonce: string };
}

export interface GatewayBrokerHealth {
	ready: boolean;
	credentialCount?: number;
}

interface ListenerControl {
	hostname: string;
	port: number;
	ownerToken: string | null;
	catalogSize(): number;
	brokerHealth(signal: AbortSignal): Promise<GatewayBrokerHealth>;
}

const CONTROL_HOST = "127.0.0.1";
const CONTROL_TIMEOUT_MS = 4_000;
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 30_000;
export const GATEWAY_KEYS_PATH = "/admin/api/keys";

function runtimeFile(): string {
	return path.join(getConfigRootDir(), "auth-gateway.runtime.json");
}

export function gatewayLocalUrl({ hostname, port }: Pick<AuthGatewayRuntime, "hostname" | "port">): string {
	let host = hostname.replace(/^\[(.*)\]$/, "$1");
	if (isWildcardHost(host)) host = host.includes(":") ? "::1" : "127.0.0.1";
	return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function validPort(port: unknown): port is number {
	return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535;
}

async function readRuntimeRecord(): Promise<RuntimeRecord | null> {
	try {
		const record = (await Bun.file(runtimeFile()).json()) as Partial<RuntimeRecord> | null;
		if (
			!record ||
			typeof record.hostname !== "string" ||
			!validPort(record.port) ||
			!Number.isSafeInteger(record.pid)
		) {
			return null;
		}
		return record as RuntimeRecord;
	} catch (err) {
		if (isEnoent(err) || err instanceof SyntaxError) return null;
		throw err;
	}
}

/** Best-effort discovery for legacy pairing; managed commands require the private record. */
export async function readGatewayRuntime(): Promise<AuthGatewayRuntime | null> {
	const record = await readRuntimeRecord().catch(() => null);
	if (!record) return null;
	const { control: _control, ...runtime } = record;
	return runtime;
}

function controlAuthorization(root: string, nonce: string): string {
	// A stale runtime record copied into another profile cannot authorize that profile's client.
	return `Bearer ${hashAuthGatewayToken(`${root}\0${nonce}`)}`;
}

async function gatewayLeaseKey(canonicalRoot: string): Promise<string> {
	// Linux and Windows use kernel-owned names: no file is written at the key.
	const platform = process.platform;
	if (platform === "linux" || platform === "win32") {
		return path.join(canonicalRoot, "auth-gateway.runtime.json.lock");
	}
	// macOS flock needs a writable sidecar even for read-only legacy profiles.
	// The OS may purge temporary files while the gateway still locks their inode.
	// Use its private cache directory instead, independent of the caller's TMPDIR.
	let dir: string;
	if (platform === "darwin") {
		const userCache = (await bun.$`/usr/bin/getconf DARWIN_USER_CACHE_DIR`.quiet()).text().trim();
		if (!path.isAbsolute(userCache)) throw new Error("Could not locate the per-user proxy lease directory.");
		dir = await fs.realpath(userCache);
	} else {
		dir = path.join(canonicalRoot, ".auth-gateway-locks");
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	}
	const uid = process.getuid!();
	const stat = await fs.lstat(dir);
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
		throw new Error(`Not a private proxy lease directory: ${dir}`);
	}
	return path.join(dir, `npi-proxy-${hashAuthGatewayToken(canonicalRoot)}.lock`);
}

export interface GatewayControlRequest {
	method?: string;
	body?: string;
}

/** Do not send local control or owner bearer tokens through an ambient HTTP proxy. */
function directRequest(
	url: string,
	authorization: string,
	init: GatewayControlRequest | undefined,
	signal: AbortSignal,
): Promise<Response> {
	const result = Promise.withResolvers<Response>();
	const req = http.request(
		url,
		{
			agent: false,
			method: init?.method,
			headers: {
				Authorization: authorization,
				...(init?.body !== undefined && {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(init.body),
				}),
			},
			signal,
		},
		res => {
			const status = res.statusCode ?? 502;
			const hasBody = status !== 204 && status !== 304 && init?.method !== "HEAD";
			if (!hasBody) res.resume();
			result.resolve(
				new Response(hasBody ? stream.Readable.toWeb(res) : null, {
					status,
					headers: {
						"Content-Type": res.headers["content-type"] ?? "application/json",
						"Cache-Control": "no-store",
					},
				}),
			);
		},
	);
	req.on("error", result.reject);
	req.end(init?.body);
	return result.promise;
}

export interface LiveGateway {
	runtime: AuthGatewayRuntime;
	catalogSize: number | null;
	request(target: string, init?: GatewayControlRequest, timeoutMs?: number): Promise<Response>;
}

/** Verify the service over its private listener. A PID or a public /healthz reply is not proof of ownership. */
export async function findLiveGateway(): Promise<LiveGateway | null> {
	const record = await readRuntimeRecord();
	if (!record) return null;
	const { control, ...runtime } = record;
	if (!validPort(control?.port) || typeof control.nonce !== "string" || control.nonce.length < 32) return null;
	const authorization = controlAuthorization(await fs.realpath(getConfigRootDir()), control.nonce);
	const request: LiveGateway["request"] = (target, init, timeoutMs = CONTROL_TIMEOUT_MS) =>
		directRequest(
			`http://${CONTROL_HOST}:${control.port}${target}`,
			authorization,
			init,
			AbortSignal.timeout(timeoutMs),
		);
	try {
		const response = await request("/listener");
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		const live = (await response.json()) as Partial<AuthGatewayRuntime> & { catalogSize?: number };
		if (
			live.pid !== runtime.pid ||
			live.startedAt !== runtime.startedAt ||
			live.port !== runtime.port ||
			live.hostname !== runtime.hostname ||
			live.auth !== runtime.auth ||
			live.version !== runtime.version
		)
			return null;
		return { runtime, catalogSize: live.catalogSize ?? null, request };
	} catch {
		return null;
	}
}

/** The listener itself checks its configured broker's authenticated snapshot. */
export async function checkGatewayBroker(live: LiveGateway): Promise<GatewayBrokerHealth> {
	const response = await live.request("/broker");
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error("Proxy stopped responding while checking broker readiness.");
	}
	return (await response.json()) as GatewayBrokerHealth;
}

export interface GatewayLifetime {
	signal: AbortSignal;
	publish(listener: ListenerControl): Promise<void>;
}

/** Own one gateway for this profile, with the same lifecycle for foreground and detached callers. */
export async function withGatewayLifetime(
	run: (lifetime: GatewayLifetime) => Promise<void>,
	publication: "required" | "best-effort",
): Promise<void> {
	const configuredRoot = getConfigRootDir();
	await fs.mkdir(configuredRoot, { recursive: true, mode: 0o700 });
	const root = await fs.realpath(configuredRoot);
	const file = path.join(root, "auth-gateway.runtime.json");
	// The OS releases this lease on crashes too, and it covers state opening, bind and shutdown.
	const lease = FileLock.tryAcquire(await gatewayLeaseKey(root));
	if (!lease.acquired) throw new Error("Proxy is already running or starting in this profile.");
	const stopping = new AbortController();
	const stopped = Promise.withResolvers<boolean>();
	const stop = () => stopping.abort(new Error("Proxy shutdown requested"));
	postmortem.exitCleanlyOnStopSignals();
	const unregister = postmortem.register(
		"auth-gateway",
		async () => {
			stop();
			await stopped.promise;
		},
		{ exitOnly: true, deadlineMs: STOP_TIMEOUT_MS },
	);
	let controlServer: Bun.Server<undefined> | undefined;
	let published = false;
	let clean = false;
	try {
		await run({
			signal: stopping.signal,
			publish: async listener => {
				try {
					const { hostname, port, ownerToken, brokerHealth, catalogSize } = listener;
					const runtime: AuthGatewayRuntime = {
						pid: process.pid,
						hostname,
						port,
						auth: ownerToken ? "token" : "none",
						startedAt: Date.now(),
						version: VERSION,
					};
					const nonce = generateToken();
					const authorization = Buffer.from(controlAuthorization(root, nonce));
					const localUrl = gatewayLocalUrl(runtime);
					stopping.signal.throwIfAborted();
					controlServer = Bun.serve({
						hostname: CONTROL_HOST,
						port: 0,
						async fetch(req, server) {
							const bearer = req.headers.get("authorization");
							if (
								bearer === null ||
								bearer.length !== authorization.length ||
								!timingSafeEqual(Buffer.from(bearer, "latin1"), authorization)
							) {
								return new Response(null, { status: 401 });
							}
							const target = new URL(req.url).pathname;
							if (target === "/stop" && req.method === "POST") {
								server.timeout(req, 0);
								stop();
								return new Response(null, { status: (await stopped.promise) ? 204 : 500 });
							}
							if (stopping.signal.aborted) return new Response(null, { status: 503 });
							if (target === "/listener" && req.method === "GET") {
								return Response.json({ ...runtime, catalogSize: catalogSize() });
							}
							if (target === "/broker" && req.method === "GET") {
								return Response.json(
									await brokerHealth(
										AbortSignal.any([req.signal, stopping.signal, AbortSignal.timeout(2_000)]),
									),
								);
							}
							if (ownerToken && (target === GATEWAY_KEYS_PATH || target.startsWith(`${GATEWAY_KEYS_PATH}/`))) {
								// The public listener's existing owner API is the only implementation of live key edits.
								return await directRequest(
									`${localUrl}${target}`,
									`Bearer ${ownerToken}`,
									{ method: req.method, body: req.body === null ? undefined : await req.text() },
									AbortSignal.any([req.signal, stopping.signal]),
								).catch(() => Response.json({ error: "Proxy admin request failed" }, { status: 502 }));
							}
							return new Response(null, { status: 404 });
						},
					});
					const record: RuntimeRecord = { ...runtime, control: { port: controlServer.port!, nonce } };
					// A directory entry can be visible even while the record itself is 0600.
					const staging = `${file}.${crypto.randomUUID()}.tmp`;
					try {
						await fs.writeFile(staging, `${JSON.stringify(record, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
						await fs.rename(staging, file);
						published = true;
					} finally {
						await fs.rm(staging, { force: true });
					}
				} catch (error) {
					if (publication === "required" || stopping.signal.aborted) throw error;
					await controlServer?.stop(true);
					controlServer = undefined;
					logger.warn("auth-gateway runtime publication failed; serving without local management", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			},
		});
		clean = true;
	} finally {
		try {
			if (published) {
				await fs.rm(file, { force: true }).catch(error => {
					if (publication === "required") {
						clean = false;
						throw error;
					}
					logger.warn("auth-gateway runtime cleanup failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		} finally {
			lease.release();
			stopped.resolve(clean);
			try {
				// Finish replying to the stop request, now that the listener and state are closed.
				await controlServer?.stop();
			} finally {
				unregister();
			}
		}
	}
}

export async function startDetachedGateway(bind?: string, clients?: string): Promise<AuthGatewayRuntime> {
	if (await findLiveGateway()) throw new Error("Proxy is already running in this profile.");
	const configuredRoot = getConfigRootDir();
	await fs.mkdir(configuredRoot, { recursive: true, mode: 0o700 });
	const root = await fs.realpath(configuredRoot);
	const logPath = path.join(root, "auth-gateway.log");
	const log = await fs.open(logPath, "a", 0o600);
	await log.close();
	const cmd = [...resolveCliEntryCmd(), "proxy", "start", "--foreground"];
	if (bind !== undefined) cmd.push(`--bind=${bind}`);
	if (clients !== undefined) cmd.push(`--clients=${path.resolve(clients)}`);
	const { proc } = spawnDetached(cmd, undefined, workerEnvFromParent(), logPath, { append: true });
	const deadline = Date.now() + START_TIMEOUT_MS;
	try {
		for (;;) {
			const live = await findLiveGateway();
			if (live?.runtime.pid === proc.pid) {
				if ((await checkGatewayBroker(live)).ready) return live.runtime;
				await live.request("/stop", { method: "POST" }, STOP_TIMEOUT_MS);
				throw new Error(`Proxy started listening but its broker is not ready; see ${logPath}.`);
			}
			if (live) throw new Error("Proxy is already running in this profile.");
			if (proc.exitCode !== null || proc.signalCode !== null) {
				const lease = FileLock.tryAcquire(await gatewayLeaseKey(root));
				if (!lease.acquired) throw new Error("Proxy is already running or starting in this profile.");
				lease.release();
				throw new Error(`Proxy failed to start; see ${logPath}.`);
			}
			if (Date.now() >= deadline) throw new Error(`Proxy did not become ready; see ${logPath}.`);
			// Keep the launcher alive until readiness even though the child was unref'd.
			await Bun.sleep(100);
		}
	} catch (error) {
		if (proc.exitCode === null && proc.signalCode === null) proc.kill();
		throw error;
	}
}

export async function stopLiveGateway(): Promise<boolean> {
	const live = await findLiveGateway();
	if (!live) {
		// Detect startup/shutdown without trusting or signaling a PID from disk.
		let root: string;
		try {
			root = await fs.realpath(getConfigRootDir());
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
		const lease = FileLock.tryAcquire(await gatewayLeaseKey(root));
		if (!lease.acquired) throw new Error("Proxy is starting or stopping in this profile; retry shortly.");
		lease.release();
		return false;
	}
	const response = await live.request("/stop", { method: "POST" }, STOP_TIMEOUT_MS);
	if (!response.ok) throw new Error("Proxy cleanup failed; check the gateway log.");
	return true;
}

export function requireLiveGateway(live: LiveGateway | null): LiveGateway {
	if (!live) throw new Error(`Proxy is not running in this profile. Start it with ${APP_NAME} proxy start.`);
	return live;
}
