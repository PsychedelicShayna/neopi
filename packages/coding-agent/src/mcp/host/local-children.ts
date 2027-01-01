import { isSameProcess, spawnManagedChild } from "../../daemon/children";
import type { ChildSpawn, ManagedChild } from "../../daemon/module";

/** Only local probes and endpoints belong to the exiting CLI. Daemon children can serve other clients. */
export class LocalMcpChildren {
	readonly #live = new Set<ManagedChild>();

	readonly spawn = (spec: ChildSpawn): ManagedChild => {
		const child = spawnManagedChild(spec);
		this.#live.add(child);
		const forget = () => this.#live.delete(child);
		void child.exited.then(forget, forget);
		return child;
	};

	/** Parent-death deadline: no time remains for normal close escalation. */
	killRemaining(): void {
		for (const child of this.#live) {
			// Output draining can keep the handle alive after the leader has been reaped.
			if (isSameProcess(child.pid, child.state().startedAt)) child.kill("SIGKILL");
		}
		this.#live.clear();
	}
}

export const localMcpChildren = new LocalMcpChildren();
