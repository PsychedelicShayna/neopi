import type { Duplex } from "node:stream";
import { type RpcModeOptions, runRpcFramedSession } from "../../modes/rpc/rpc-mode";
import type { AgentSession } from "../../session/agent-session";
import { readJsonFrames } from "./json-link";

export interface KeyedRpcSession {
	session: AgentSession;
	options?: Omit<RpcModeOptions, "input" | "exitOnInputClosed">;
}

/** The outer socket routes already-framed native RPC input/output; session binding owns no shared stdio. */
export async function runNativeMux(socket: Duplex, sessions: ReadonlyMap<string, KeyedRpcSession>): Promise<void> {
	const routes = new Map<string, (frame: unknown) => void>();
	const eof = new Map<string, () => void>();
	const running = [...sessions].map(([key, { session, options }]) => {
		const closed = Promise.withResolvers<void>();
		eof.set(key, closed.resolve);
		return runRpcFramedSession(
			session,
			{
				readInput(onFrame) {
					routes.set(key, onFrame);
					return closed.promise;
				},
				output: frame => void socket.write(`${JSON.stringify({ key, frame })}\n`),
				async finish(failure) {
					routes.delete(key);
					closed.resolve();
					if (failure) throw failure;
				},
			},
			options,
		);
	});
	try {
		await Promise.all([
			...running,
			readJsonFrames(socket, input => {
				if (!input || typeof input !== "object" || !("key" in input) || !("frame" in input)) return;
				if (typeof input.key === "string") routes.get(input.key)?.(input.frame);
			}).finally(() => {
				for (const close of eof.values()) close();
			}),
		]);
	} finally {
		for (const close of eof.values()) close();
		await Promise.allSettled(running);
		socket.end();
	}
}
