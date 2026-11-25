/**
 * The daemon service's listener: the pi-native model route on a Unix socket,
 * answering streams in the slim encoding. One per neocored.
 *
 * Only what neocored uses is reachable. The router behind it also knows the
 * usage, credential and foreign-wire routes; they stay closed here until a
 * package needs one.
 */
import * as fs from "node:fs/promises";
import { type AuthGatewayRouteOptions, createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { isAuthorized, json } from "@oh-my-pi/pi-ai/auth-gateway/http";
import { createSlimEncoder, DEFAULT_SLIM_LIMITS, newSlimStats, type SlimLimits, type SlimStats } from "./slim";

export interface ServiceOptions extends Pick<
	AuthGatewayRouteOptions,
	"storage" | "resolveModel" | "listModels" | "fetch"
> {
	/** Path of the Unix socket to listen on. Its directory must be private to the owner. */
	socket: string;
	/** Bearer every request must carry. */
	token: string;
	version: string;
	limits?: Partial<SlimLimits>;
	/** Extra fields for `/healthz`. */
	health?: () => Record<string, unknown>;
}

export interface ServiceHandle {
	readonly stats: SlimStats;
	close(): Promise<void>;
}

/** Name the router logs requests under. */
const PEER = "neocored";
/** Seconds of silence before the listener gives a connection up; the listener's largest value. */
const STREAM_IDLE_SECONDS = 255;

export async function startService(options: ServiceOptions): Promise<ServiceHandle> {
	if (options.token.length === 0) throw new Error("neocore service: refusing to listen without a token");
	const stats = newSlimStats();
	const router = createAuthGatewayRouter({
		storage: options.storage,
		resolveModel: options.resolveModel,
		listModels: options.listModels,
		fetch: options.fetch,
		encodePiNative: createSlimEncoder({ ...DEFAULT_SLIM_LIMITS, ...options.limits }, stats),
	});
	const tokens = new Set([options.token]);
	// The socket is born private; the chmod below covers a looser inherited umask.
	const umask = process.umask(0o077);
	await fs.rm(options.socket, { force: true });
	let server: Bun.Server<undefined>;
	try {
		const listen = {
			unix: options.socket,
			// Bun's types leave `idleTimeout` off the Unix-socket variant, but the listener honours it there and
			// `server.timeout()` does not (measured on Bun 1.4.4: without it a silent stream is closed after
			// about 12 s). The encoder's keepalive comments fall well inside this; it only ends a peer that
			// vanished without closing its socket.
			idleTimeout: STREAM_IDLE_SECONDS,
			fetch: async (req: Request): Promise<Response> => {
				if (!isAuthorized(req, tokens)) return json(401, { error: "unauthorized" });
				const pathname = new URL(req.url).pathname;
				if (req.method === "GET" && pathname === "/healthz") {
					return json(200, {
						ok: true,
						version: options.version,
						pid: process.pid,
						slim: stats,
						...options.health?.(),
					});
				}
				if (
					(req.method === "POST" && pathname === "/v1/pi/stream") ||
					(req.method === "GET" && pathname === "/v1/models")
				) {
					return router.route(req, PEER);
				}
				return json(404, { error: `No route: ${req.method} ${pathname}` });
			},
		};
		server = Bun.serve(listen as Bun.Serve.UnixServeOptions<undefined> & Pick<typeof listen, "fetch">);
	} finally {
		process.umask(umask);
	}
	await fs.chmod(options.socket, 0o600);
	return {
		stats,
		close: async () => {
			await server.stop(true);
			router.close();
			await fs.rm(options.socket, { force: true });
		},
	};
}
