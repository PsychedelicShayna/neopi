import { expect, it } from "bun:test";
import { withoutRecordingsJson, withoutRecordingsJsonl } from "@oh-my-pi/pi-coding-agent/export/without-recordings";

const DATA = "UklGRg==";

it("removes recordings from every place a message keeps them, and nothing else", () => {
	const entry = {
		type: "message",
		message: {
			role: "toolResult",
			content: [
				{ type: "text", text: "Sound" },
				{ type: "audio", data: DATA, mimeType: "audio/wav" },
				{ type: "image", data: "aW1n", mimeType: "image/png" },
			],
			files: [{ path: "a.wav", content: "note", audio: { type: "audio", data: DATA, mimeType: "audio/wav" } }],
			providerPayload: { items: [{ type: "input_audio", input_audio: { data: DATA } }] },
		},
	};
	const clean = withoutRecordingsJson(JSON.stringify(entry));
	expect(clean).not.toContain(DATA);
	expect(clean).toContain("aW1n");
	expect(JSON.parse(clean).message.files).toEqual([{ path: "a.wav", content: "note" }]);

	const plain = JSON.stringify({ text: 'he said "type":"audio" out loud' });
	expect(withoutRecordingsJson(plain)).toBe(plain);
});

it("cleans a session file slice and holds back an unfinished line", () => {
	const plain = JSON.stringify({ type: "message", text: "é" });
	const heard = JSON.stringify({ content: [{ type: "audio", data: DATA, mimeType: "audio/wav" }] });
	const unfinished = `{"content":[{"data":"${DATA}é`;
	const slice = withoutRecordingsJsonl(`${plain}\n${heard}\n${unfinished}`);
	expect(slice.text).not.toContain(DATA);
	expect(slice.text.split("\n")).toHaveLength(3);
	expect(slice.text.startsWith(`${plain}\n`)).toBe(true);
	expect(slice.heldFrom).toBe(plain.length + heard.length + 2);

	// A reader that starts inside the recording gets none of that line, and the next one intact.
	const inside = heard.slice(heard.indexOf(DATA));
	expect(withoutRecordingsJsonl(`${inside}\n${plain}\n`).text).toBe(`\n${plain}\n`);

	const whole = `${plain}\n`;
	expect(withoutRecordingsJsonl(whole)).toEqual({ text: whole, heldFrom: undefined });
	expect(withoutRecordingsJsonl(plain)).toEqual({ text: plain, heldFrom: undefined });
});
