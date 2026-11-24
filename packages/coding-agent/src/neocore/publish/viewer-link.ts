import type { Duplex } from "node:stream";
import type { ModelRegistry } from "../../config/model-registry";
import type { AgentSession } from "../../session/agent-session";
import { RemoteAgentSession, SessionHostClient } from "../../thread/remote-agent-session";
import { RpcLink } from "../../thread/rpc";
import {
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
	type SessionViewState,
} from "../../thread/session-mirror";
import { SESSION_HOST_SERVE, SessionPublisher } from "../../thread/session-publisher";
import { publicationEndpoint } from "./json-link";

const HOST = "agent-session-host";
const NO_RESTORE = { steering: [], followUp: [] } satisfies SessionViewState["restorableQueue"];
const ATTACHED = new WeakSet<AgentSession>();

type NoMethods = Record<never, never>;

/** One attachment gets a fresh publisher and therefore its own entry/message baseline. */
export function publishSession(session: AgentSession, socket: Duplex, preservePreviews = true): () => void {
	if (ATTACHED.has(session)) throw new Error("Session already has a publication attachment");
	const link = new RpcLink<NoMethods, SessionBridgeProtocol>(publicationEndpoint(socket, preservePreviews), {
		name: "hosted-publisher",
	});
	link.exportClass<SessionPublisher, SessionHostProtocol>(
		HOST,
		value => value instanceof SessionPublisher,
		SESSION_HOST_SERVE,
	);
	const bridge = new SessionBridgeClient({
		id: 0,
		notify: (method, ...args) => link.notify(method, ...args),
		call: (method, ...args) => link.call(method, ...args),
		callSync: (method, ...args) => link.callSync(method, ...args),
	});
	const previousGate = session.agent.queuedMessageGate;
	const publisher = new SessionPublisher(session, bridge);
	// SessionPublisher's normal worker bridge arbitrates optimistic queue restoration using
	// synchronous RPC. A hosted viewer cannot own that decision: keep the host's existing gate
	// and suppress the mirror's restorable entries, not the display-only queue chips.
	session.agent.queuedMessageGate = previousGate;
	ATTACHED.add(session);
	let detached = false;
	const detach = () => {
		if (detached) return;
		detached = true;
		if (!socket.destroyed) socket.end();
		link.close("publication detached");
		publisher.close();
		ATTACHED.delete(session);
		socket.off("close", detach);
	};
	socket.once("close", detach);
	return detach;
}

export interface ViewerAttachment {
	opened: Promise<RemoteAgentSession>;
	/** First watch snapshot, including its entry delta, has been applied. */
	viewReady: Promise<void>;
}

/** Wire bridge for a viewer process without an AgentSession, worker, or session directory. */
export function attachViewer(socket: Duplex, modelRegistry?: ModelRegistry): ViewerAttachment {
	const link = new RpcLink<SessionBridgeProtocol, NoMethods>(publicationEndpoint(socket), { name: "hosted-viewer" });
	const opened = Promise.withResolvers<RemoteAgentSession>();
	const viewReady = Promise.withResolvers<void>();
	// Watching is optional; disconnect still rejects a caller waiting for a snapshot.
	void viewReady.promise.catch(() => {});
	let mirror: RemoteAgentSession | undefined;
	link.importClass<SessionHostClient, SessionHostProtocol>(HOST, remote => new SessionHostClient(remote));
	link.onNotify("opened", frame => {
		if (mirror || !(frame.host instanceof SessionHostClient)) throw new Error("Unexpected publication open frame");
		mirror = new RemoteAgentSession({ ...frame, home: "w1", host: frame.host, modelRegistry });
		opened.resolve(mirror);
	});
	const get = (key: string): RemoteAgentSession | undefined => (mirror?.instanceKey === key ? mirror : undefined);
	link.onNotify("patch", (key, patch) => get(key)?.applyPatch(patch));
	link.onNotify("messages", (key, delta) => get(key)?.applyMessages(delta));
	link.onNotify("event", (key, event) => get(key)?.applyEvent(event));
	link.onNotify("runState", (key, state) => get(key)?.applyRunState(state));
	link.onNotify("view", (key, state, entries) => {
		const viewer = get(key);
		if (!viewer) return;
		viewer.applyView({ ...state, restorableQueue: NO_RESTORE }, entries);
		viewReady.resolve();
	});
	link.onNotify("viewPatch", (key, patch) =>
		get(key)?.applyViewPatch(patch.restorableQueue ? { ...patch, restorableQueue: NO_RESTORE } : patch),
	);
	link.onNotify("entries", (key, delta) => get(key)?.applyEntries(delta));
	link.onNotify("closed", key => {
		const viewer = get(key);
		if (!viewer) return;
		const reason = "hosted publisher closed";
		viewer.close(reason);
		viewReady.reject(new Error(reason));
	});
	socket.once("close", () => {
		const reason = "publication socket closed";
		link.close(reason);
		mirror?.close(reason);
		opened.reject(new Error(reason));
		viewReady.reject(new Error(reason));
	});
	return { opened: opened.promise, viewReady: viewReady.promise };
}
