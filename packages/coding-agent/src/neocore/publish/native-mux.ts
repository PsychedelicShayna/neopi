import type { Duplex } from "node:stream";
import { type RpcModeOptions, runRpcFramedSession } from "../../modes/rpc/rpc-mode";
import type { AgentSession } from "../../session/agent-session";
import { readJsonFrames } from "./json-link";

export interface KeyedRpcSession {
	session: AgentSession;
	options?: Omit<RpcModeOptions, "input" | "exitOnInputClosed">;
}

/** Attach one route for as long as the outer session (not a viewer) owns it. */
export function bindNativeRpcSession(
	{ session, options }: KeyedRpcSession,
	output: Parameters<typeof runRpcFramedSession>[1]["output"],
): { receive(frame: unknown): void; close(): Promise<void>; done: Promise<void> } {
	const closed = Promise.withResolvers<void>();
	let receive: ((frame: unknown) => void) | undefined;
	const done = runRpcFramedSession(
		session,
		{
			readInput(onFrame) {
				receive = onFrame;
				return closed.promise;
			},
			output,
			async finish(failure) {
				if (failure) throw failure;
			},
		},
		options,
	).finally(() => {
		receive = undefined;
	});
	return {
		receive: frame => receive?.(frame),
		close() {
			closed.resolve();
			return done;
		},
		done,
	};
}

/** The outer socket routes already-framed native RPC input/output; session binding owns no shared stdio. */
export async function runNativeMux(socket: Duplex, sessions: ReadonlyMap<string, KeyedRpcSession>): Promise<void> {
	const routes = new Map(
		[...sessions].map(([key, session]) => [
			key,
			bindNativeRpcSession(session, frame => void socket.write(`${JSON.stringify({ key, frame })}\n`)),
		]),
	);
	try {
		await Promise.all([
			...[...routes.values()].map(route => route.done),
			readJsonFrames(socket, input => {
				if (!input || typeof input !== "object" || !("key" in input) || !("frame" in input)) return;
				if (typeof input.key === "string") routes.get(input.key)?.receive(input.frame);
			}).finally(async () => {
				await Promise.allSettled([...routes.values()].map(route => route.close()));
			}),
		]);
	} finally {
		await Promise.allSettled([...routes.values()].map(route => route.close()));
		socket.end();
	}
}
