import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { canonicalProjectDir } from "../daemon/paths";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { cfgTaskCrossInstance } from "../task/settings";
import { IrcBus } from "./bus";
import { SessionIrcTransport } from "./session-transport";

/** Publish just this interactive root, only while its operator has opted in. */
export function bindSessionIrc(session: AgentSession, settings: Settings): () => void {
	const registry = AgentRegistry.global();
	const primaryId = session.getAgentId();
	const root = primaryId ? registry.get(primaryId) : undefined;
	if (!root || root.kind !== "main" || root.session !== session) return () => {};
	const bus = IrcBus.global();
	if (!(bus instanceof IrcBus)) throw new Error("Session IRC endpoints belong to the main thread");
	let transport: SessionIrcTransport | undefined;
	let generation = 0;
	let settingsCwd = settings.getCwd();

	const detach = () => {
		if (!transport) return;
		bus.setSessionTransport(root, null);
		void transport.close();
		transport = undefined;
	};

	const refresh = () => {
		const expected = ++generation;
		detach();
		if (!cfgTaskCrossInstance.get(settings)) return;
		const active = () =>
			generation === expected &&
			!session.isDisposed &&
			registry.get(root.id) === root &&
			root.session === session &&
			cfgTaskCrossInstance.get(settings);
		void (async () => {
			await session.waitForSessionTransition();
			if (!active()) return;
			const sessionId = session.sessionManager.getSessionId();
			const cwd = session.sessionManager.getCwd();
			const scopedSettingsCwd = settings.getCwd();
			const isCurrent = () =>
				active() &&
				!session.isSessionTransitioning &&
				session.sessionManager.getSessionId() === sessionId &&
				session.sessionManager.getCwd() === cwd &&
				settings.getCwd() === scopedSettingsCwd;
			const scope = await canonicalProjectDir(cwd);
			if (cwd !== scopedSettingsCwd && scope !== (await canonicalProjectDir(scopedSettingsCwd))) return;
			if (session.isSessionTransitioning) await session.waitForSessionTransition();
			if (!isCurrent()) return;
			const next = await SessionIrcTransport.open({
				identity: { sessionId, title: session.sessionName, primaryId: root.id },
				scope,
				isCurrent,
				canSendFrom: id => bus.canSendFromSession(root, id),
				receive: (origin, payload, reserveWakes) => bus.receiveSessionMessage(root, origin, payload, reserveWakes),
			});
			if (session.isSessionTransitioning) await session.waitForSessionTransition();
			if (!isCurrent()) {
				await next.close();
				return;
			}
			transport = next;
			bus.setSessionTransport(root, next);
			next.updateTitle(session.sessionName);
		})().catch(error => logger.debug("session IRC: publication unavailable", { error: String(error) }));
	};

	const unlistenSettings = cfgTaskCrossInstance.listen(settings, refresh);
	const unlistenScope = settings.onLayersChange(() => {
		const cwd = settings.getCwd();
		if (settingsCwd === cwd) return;
		settingsCwd = cwd;
		refresh();
	});
	const unlistenIdentity = session.registerSessionChangeCallback(refresh);
	const unlistenTitle = session.sessionManager.onSessionNameChanged(() => {
		if (!session.isSessionTransitioning) transport?.updateTitle(session.sessionName);
		else void session.waitForSessionTransition().then(() => transport?.updateTitle(session.sessionName));
	});
	refresh();
	return () => {
		++generation;
		unlistenSettings();
		unlistenScope();
		unlistenIdentity();
		unlistenTitle();
		detach();
	};
}
