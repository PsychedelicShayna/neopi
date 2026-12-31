import { afterEach, beforeEach, expect, it } from "bun:test";
import { processFileArguments } from "@oh-my-pi/pi-coding-agent/cli/file-processor";
import { extractFileMentions } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

let dir: TempDir;

beforeEach(async () => {
	dir = await TempDir.create("@file-processor-audio-");
});
afterEach(async () => {
	await dir.remove();
});

it("leaves a recording as a mention instead of decoding it as text", async () => {
	const recording = dir.join("two voices.wav");
	await Bun.write(recording, new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xff, 0xfe]));
	const { text, images } = await processFileArguments([recording]);
	expect(images).toEqual([]);
	expect(text).not.toContain("RIFF");
	expect(extractFileMentions(`${text}Who speaks first?`)).toEqual([recording]);
});
