import type { FetchImpl } from "@oh-my-pi/pi-ai";

/** Check every transport attempt, including retries hidden inside providers. */
export function createDrainFetch(fetch: FetchImpl, isDraining: () => boolean): FetchImpl {
	return (input, init) => {
		if (isDraining()) throw new DOMException("NeoCore engine host is draining", "AbortError");
		return fetch(input, init);
	};
}
