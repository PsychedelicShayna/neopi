import { Duplex } from "node:stream";
import {
	getStreamingPartialJson,
	kStreamingPartialJson,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { readRpcInputFrames } from "../../modes/rpc/rpc-input";
import type { RpcEndpoint, RpcFrame } from "../../thread/rpc";

// Extensions can supply arbitrary string keys; protocol metadata must not masquerade as content.
const TAG = "__neocorePublish";
type WireTag =
	| { [TAG]: "undefined" }
	| { [TAG]: "record"; value: Array<[string, unknown]>; partialJson?: string }
	| { [TAG]: "partial"; value: object; partialJson: string };

/** Private wire codec for the JSON data subset plus the preview symbol and explicit undefined. */
function encodePublication(frame: RpcFrame, preservePreviews: boolean): string {
	return JSON.stringify(frame, (_key, value: unknown): unknown => {
		if (value === undefined) return { [TAG]: "undefined" } satisfies WireTag;
		if (value === null || typeof value !== "object") return value;
		const partialJson = preservePreviews ? getStreamingPartialJson(value) : undefined;
		if (Object.hasOwn(value, TAG)) {
			return { [TAG]: "record", value: Object.entries(value), partialJson } satisfies WireTag;
		}
		if (partialJson !== undefined) {
			const body = { ...value };
			Reflect.deleteProperty(body, kStreamingPartialJson);
			return { [TAG]: "partial", value: body, partialJson } satisfies WireTag;
		}
		return value;
	});
}

function restore(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Object.hasOwn(value, TAG)) {
		const tagged = value as WireTag;
		switch (tagged[TAG]) {
			case "undefined":
				return undefined;
			case "partial": {
				const block = restore(tagged.value) as object;
				setStreamingPartialJson(block, tagged.partialJson);
				return block;
			}
			case "record": {
				const record = Object.fromEntries(tagged.value.map(([key, field]) => [key, restore(field)]));
				if (typeof tagged.partialJson === "string") setStreamingPartialJson(record, tagged.partialJson);
				return record;
			}
		}
	}
	const fields = value as Record<string, unknown>;
	for (const key of Object.keys(value)) fields[key] = restore(fields[key]);
	return value;
}

/** Read one private LF-delimited JSON channel. The socket owns delivery and backpressure. */
export function readJsonFrames(socket: Duplex, onFrame: (frame: unknown) => void): Promise<void> {
	return readRpcInputFrames(Duplex.toWeb(socket).readable, onFrame, message => {
		throw new Error(message);
	});
}

/** Socket adapter for the asynchronous half of RpcLink; no MessagePort or shared memory. */
export function publicationEndpoint(socket: Duplex, preservePreviews = true): RpcEndpoint {
	return {
		send: frame => void socket.write(`${encodePublication(frame, preservePreviews)}\n`),
		listen(handler) {
			let attached = true;
			void readJsonFrames(socket, value => {
				if (attached) handler(restore(value) as RpcFrame);
			}).catch(() => socket.destroy());
			return () => {
				attached = false;
			};
		},
	};
}
