import * as fs from "node:fs";
import { expect, test } from "bun:test";
import {
	AgentTranscriptViewerModel,
	type ViewerAgentRef,
} from "../../../../src/ui/overlays/panels/agent-transcript-viewer-model";

test("a viewed transcript cannot dispatch remote, withdrawn or read-only turns into the host", () => {
	const sent: string[] = [];
	let ref: ViewerAgentRef | undefined = { kind: "sub", status: "running" };
	const viewer = (remote: boolean) =>
		new AgentTranscriptViewerModel({
			agentId: "worker",
			registry: { get: () => ref },
			transcript: { fs, parseEntries: () => [] },
			actions: { prompt: act => sent.push(act), reply: act => sent.push(act) },
			remote: remote
				? {
						chat: async () => {
							throw new Error("unexpected chat");
						},
						kill: async () => {
							throw new Error("unexpected kill");
						},
						revive: async () => {
							throw new Error("unexpected revive");
						},
						readTranscript: async () => null,
					}
				: undefined,
			terminalRows: () => 24,
			expandKeys: [],
			hubKeys: [],
			onClose: () => {
				throw new Error("unexpected close");
			},
			onHubClose: () => {
				throw new Error("unexpected hub close");
			},
		});
	const local = viewer(false);
	const remote = viewer(true);
	try {
		const dispatch = () =>
			local.transcriptActions?.prompt("rewind", { text: "turn", richText: ["turn"], images: [], timestamp: 1 });
		dispatch();
		expect(remote.transcriptActions).toBeUndefined();
		ref = { kind: "sub", status: "parked", history: { readOnly: true } };
		dispatch();
		ref = { kind: "advisor", status: "running" };
		dispatch();
		ref = { kind: "sub", status: "aborted" };
		dispatch();
		ref = undefined;
		dispatch();
		expect(sent).toEqual(["rewind"]);
	} finally {
		local.dispose();
		remote.dispose();
	}
});

test("a rejected guest send restores only its own cleared draft", async () => {
	const pending = Promise.withResolvers<void>();
	const ref = { kind: "sub", status: "running" as const };
	const model = new AgentTranscriptViewerModel({
		agentId: "worker",
		registry: { get: () => ref },
		transcript: { fs, parseEntries: () => [] },
		remote: { chat: () => pending.promise, readTranscript: async () => null, kill() {}, revive() {} },
		terminalRows: () => 24,
		expandKeys: [],
		hubKeys: [],
		onClose() {},
		onHubClose() {},
	});
	try {
		model.draft = { text: "first", cursor: 5 };
		model.submit();
		expect(model.draft.text).toBe("");
		model.draft = { text: "next", cursor: 4 };
		pending.reject(new Error("owner disconnected"));
		await Promise.resolve();
		expect(model.draft.text).toBe("next");
		expect(model.notice).toBe("owner disconnected");
	} finally {
		model.dispose();
	}
});

test("only the original paste span expands after editing a restored viewer draft", () => {
	const sent: string[] = [];
	const ref = { kind: "sub", status: "running" as const };
	const model = new AgentTranscriptViewerModel({
		agentId: "worker",
		registry: { get: () => ref },
		transcript: { fs, parseEntries: () => [] },
		remote: {
			chat: async (_, text) => {
				sent.push(text);
			},
			readTranscript: async () => null,
			kill() {},
			revive() {},
		},
		terminalRows: () => 24,
		expandKeys: [],
		hubKeys: [],
		onClose() {},
		onHubClose() {},
	});
	try {
		const privateText = "p".repeat(1500);
		model.editDraft({ from: 0, to: 0, text: privateText, cursor: 1500, len: 0, paste: true });
		const saved = model.draft;
		const label = saved.text;
		expect(label).toBe("[Paste #1, 1500 chars]");
		model.editDraft({ from: 0, to: 0, text: label, cursor: label.length, len: label.length });
		model.submit();
		expect(sent).toEqual([label + privateText]);
		model.draft = saved;
		model.editDraft({ from: 0, to: 1, text: "[", cursor: 1, len: label.length });
		model.submit();
		expect(sent.at(-1)).toBe(label);
		model.draft = saved;
		model.submit();
		expect(sent.at(-1)).toBe(privateText);
	} finally {
		model.dispose();
	}
});
