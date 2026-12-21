import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** Spread first in a session fake; keep state and behavior overrides on the fake itself. */
export function createSessionDefaults(emit?: (event: AgentSessionEvent) => void) {
	return {
		withRunOwner: <T>(owner: string | undefined, fn: () => T): T => {
			if (owner) emit?.({ type: "agent_start", runOwners: [owner] });
			return fn();
		},
		setActiveToolsByName: async (_toolNames: string[]) => {},
		getMountedToolCommandNames: () => [],
		waitForIdle: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		getToolByName: () => undefined,
		getLastAssistantMessage: () => undefined,
		isRunActive: false,
		wakeSources: undefined,
		hasQueuedSteering: () => false,
		waitForRunEnd: async () => {},
		waitForTurnObservations: async () => {},
		abort: async () => {},
		dispose: async () => {},
		setIrcWakeTurnObserver: () => {},
		holdIrcWakes: () => () => {},
		ownContinuations: () => () => {},
		isParentIrcSteer: () => false,
		isAdvisorActive: () => false,
		subscribeRunState: () => () => {},
		addDisposer: () => {},
		setProjectMoveScope: () => {},
		getWorkPoolYieldItems: () => [],
		settings: Settings.isolated(),
	} satisfies Partial<AgentSession>;
}

/** Buffer fake events until the executor has started their owning run. */
export function ownFakeSessionEvents(session: AgentSession): void {
	const subscribe = session.subscribe.bind(session);
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	let ownerStarted = false;
	const pending: AgentSessionEvent[] = [];
	session.subscribe = callback => {
		listener = callback;
		return subscribe(event => {
			if (!ownerStarted) pending.push(event);
			else callback(event);
		});
	};
	session.withRunOwner = <T>(owner: string | undefined, fn: () => T): T => {
		ownerStarted = true;
		listener?.({ type: "agent_start", runOwners: owner ? [owner] : [] });
		for (const event of pending.splice(0)) listener?.(event);
		return fn();
	};
}
