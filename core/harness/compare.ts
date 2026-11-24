import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Capture, Run } from "./reference";

type Rewrite = (value: unknown) => unknown;

/** Dot-separated object keys, with `*` allowed only as an array index. */
export interface Mask {
	paths: string[];
	rewrite: Rewrite;
}

function apply(node: unknown, path: string[], index: number, rewrite: Rewrite): number {
	const key = path[index];
	if (key === "*") {
		if (!Array.isArray(node)) return 0;
		if (index === path.length - 1) {
			for (const [i, item] of node.entries()) node[i] = rewrite(item);
			return node.length;
		}
		return node.reduce((sum: number, item: unknown) => sum + apply(item, path, index + 1, rewrite), 0);
	}
	if (!isRecord(node) || !Object.hasOwn(node, key)) return 0;
	if (index !== path.length - 1) return apply(node[key], path, index + 1, rewrite);
	node[key] = rewrite(node[key]);
	return 1;
}

/** No regex over names, recursive wildcard, event sort, or blanket field removal. */
export function applyMasks(capture: Capture, masks: Mask[]): void {
	for (const { paths, rewrite } of masks) {
		let matched = 0;
		for (const path of paths) matched += apply(capture, path.split("."), 0, rewrite);
		if (matched === 0) throw new Error(`stale mask (no match): ${paths.join(", ")}`);
	}
}

function ids(prefix: string): Rewrite {
	const seen = new Map<string, string>();
	return value => {
		if (value === null) return value;
		if (typeof value !== "string" || !value) throw new Error(`invalid ${prefix} identity`);
		let name = seen.get(value);
		if (!name) {
			name = `${prefix}:${seen.size + 1}`;
			seen.set(value, name);
		}
		return name;
	};
}

function millis(value: unknown): number {
	const number = typeof value === "string" ? Date.parse(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number) || number < 0) throw new Error("invalid time in capture");
	return number;
}

const entries = ["journal.*", "events.*.entry"];
const messages = [
	"journal.*.message",
	"events.*.entry.message",
	"events.*.message",
	"events.*.messages.*",
	"events.*.toolResults.*",
];
const details = [...messages.map(p => `${p}.details`), "events.*.result.details", "events.*.partialResult.details"];

export function normalize(run: Run): Capture {
	const capture = structuredClone(run.capture);
	let previous = -Infinity;
	for (const entry of capture.journal) {
		const t = millis(entry.type === "title" ? entry.updatedAt : entry.timestamp);
		if (t < previous) throw new Error("journal timestamps moved backwards");
		previous = t;
	}
	const session = ids("session");
	const entry = ids("entry");
	const rootPath: Rewrite = value => {
		if (typeof value !== "string" || !value.startsWith(`${run.root}/`))
			throw new Error("unexpected path outside fixture root");
		return `<fixture>${value.slice(run.root.length)}`;
	};
	const reminder: Rewrite = value => {
		if (typeof value !== "string") throw new Error("invalid fixture reminder");
		if (!value.startsWith("<system-reminder>\nToday: ")) return value;
		return value.replace(
			/^(<system-reminder>\nToday: )\d{4}-\d{2}-\d{2}(; current working directory: ')([^']+)(')/,
			(_, before, middle, directory, after) => `${before}<date>${middle}${rootPath(directory)}${after}`,
		);
	};
	const timing: Rewrite = value => {
		millis(value);
		return typeof value === "string" ? "<time>" : 0;
	};
	// The session header is the only entry with id but without an entry parent.
	const header = capture.journal.find(row => row.type === "session");
	if (!header) throw new Error("missing journal header");
	const sessionId = header.id;
	const masks: Mask[] = [
		{
			paths: [
				...entries.map(p => `${p}.id`),
				...entries.map(p => `${p}.parentId`),
				"events.*.leafId",
				"events.*.entryId",
			],
			rewrite: value => (value === sessionId ? session(value) : entry(value)),
		},
		{ paths: ["events.*.sessionId"], rewrite: session },
		{ paths: ["events.*.messageId"], rewrite: ids("message") },
		{
			paths: ["events.*.sessionFile"],
			rewrite: value => {
				if (value !== run.sessionFile) throw new Error("event refers to unexpected session file");
				return "<session-file>";
			},
		},
		{ paths: ["journal.*.cwd"], rewrite: rootPath },
		{
			paths: entries.map(p => `${p}.runtime`),
			rewrite: value => {
				if (!isRecord(value)) throw new Error("invalid runtime object");
				return "<runtime>";
			},
		},
		{
			paths: [
				...entries.flatMap(p => [
					`${p}.updatedAt`,
					`${p}.timestamp`,
					`${p}.data.recordedAt`,
					`${p}.data.startedAt`,
				]),
				...messages.flatMap(p => [
					`${p}.timestamp`,
					`${p}.completedAt`,
					`${p}.duration`,
					`${p}.ttft`,
					`${p}.prunedAt`,
				]),
			],
			rewrite: timing,
		},
		{ paths: entries.flatMap(p => [`${p}.data.conversation`, `${p}.data.turn`]), rewrite: ids("turn") },
		{
			paths: [...entries.map(p => `${p}.data.reminder`), "requests.*.body.messages.*.content.*.text"],
			rewrite: reminder,
		},
	];
	if (capture.scenario === "http-retry") {
		masks.push({
			paths: ["requests.*.body.metadata.user_id"],
			rewrite: value => {
				if (typeof value !== "string") throw new Error("invalid Anthropic user id envelope");
				const metadata: unknown = JSON.parse(value);
				if (!isRecord(metadata) || metadata.session_id !== sessionId) throw new Error("wrong Anthropic session id");
				return JSON.stringify({ ...metadata, session_id: session(metadata.session_id) });
			},
		});
	}
	// These IDs are generated by the out-of-band RPC adapters, not the model.
	// Keep the frames and their arrival order; normalize only the typed correlation IDs.
	const rpcId = ids("rpc-frame");
	if (capture.scenario === "parallel-shared" || capture.scenario === "plain" || capture.scenario === "http-retry") {
		const type = capture.scenario === "parallel-shared" ? "host_uri_request" : "extension_ui_request";
		applyMasks({ ...capture, events: capture.events.filter(event => event.type === type) }, [
			{ paths: ["events.*.id"], rewrite: rpcId },
		]);
	}
	if (["read-edit-bash", "exclusive"].includes(capture.scenario)) {
		masks.push({ paths: details.map(p => `${p}.meta.source.value`), rewrite: rootPath });
		masks.push({ paths: details.map(p => `${p}.path`), rewrite: rootPath });
	}
	if (capture.scenario === "read-edit-bash") {
		masks.push({ paths: details.map(p => `${p}.wallTimeMs`), rewrite: timing });
	}
	applyMasks(capture, masks);
	return capture;
}

function firstDifference(left: unknown, right: unknown, at = ""): string {
	if (isDeepStrictEqual(left, right)) return "";
	if (Array.isArray(left) && Array.isArray(right)) {
		for (let i = 0; i < Math.min(left.length, right.length); i++) {
			const diff = firstDifference(left[i], right[i], `${at}/${i}`);
			if (diff) return diff;
		}
		return `${at}/length: ${left.length} vs ${right.length}`;
	}
	if (isRecord(left) && isRecord(right)) {
		for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
			const diff = firstDifference(left[key], right[key], `${at}/${key}`);
			if (diff) return diff;
		}
	}
	return `${at}: ${JSON.stringify(left)?.slice(0, 200)} vs ${JSON.stringify(right)?.slice(0, 200)}`;
}

export function compare(left: Run, right: Run): void {
	const diff = firstDifference(normalize(left), normalize(right));
	if (diff) throw new Error(`${left.capture.scenario} capture differs at ${diff}`);
}

if (import.meta.main) {
	const [left, right] = process.argv.slice(2);
	if (!left || !right) throw new Error("usage: compare.ts <reference.json> <candidate.json>");
	compare(await Bun.file(left).json(), await Bun.file(right).json());
}
