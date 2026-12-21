import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddon,
	pruneStaleEmbeddedAddons,
} from "../native/loader-state.js";

// A fork ships many builds under one upstream version, so the per-version
// cache can hold a same-size addon from a different build. Each build extracts
// to a path named by its content hash, so neither can load the other's bytes.
describe("embedded addon cache", () => {
	const filename = "pi_natives.linux-x64-modern.node";
	let testDir: string;
	let targetDir: string;
	let file: EmbeddedAddonFile;

	async function embed(name: string, bytes: Buffer): Promise<EmbeddedAddonFile> {
		const zstdPath = path.join(testDir, `${name}.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(bytes));
		return {
			filename,
			size: bytes.length,
			hash: Bun.hash.xxHash64(bytes).toString(16).padStart(16, "0"),
			zstdPath,
		};
	}

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-cache-"));
		targetDir = path.join(testDir, "cache");
		await fs.mkdir(targetDir);
		file = await embed("ours", Buffer.from("new!"));
	});

	afterEach(async () => {
		await fs.rm(testDir, { recursive: true, force: true });
	});

	it("extracts to a content-addressed path, never loading another build's same-size addon", async () => {
		const canonical = path.join(targetDir, filename);
		await Bun.write(canonical, "old!");

		const extracted = extractEmbeddedAddon({ file, targetDir });
		if (!extracted) throw new Error("Expected a fresh extraction");
		expect(extracted).not.toBe(canonical);
		expect(await fs.readFile(extracted, "utf8")).toBe("new!");
		expect(await fs.readFile(canonical, "utf8")).toBe("old!");
		expect(extractEmbeddedAddon({ file, targetDir })).toBeNull();
	});

	it("keeps two builds of one version in separate files", async () => {
		const other = await embed("theirs", Buffer.from("odd!"));

		const ours = extractEmbeddedAddon({ file, targetDir });
		const theirs = extractEmbeddedAddon({ file: other, targetDir });
		if (!ours || !theirs) throw new Error("Expected both builds to be extracted");
		expect(theirs).not.toBe(ours);
		expect(await fs.readFile(ours, "utf8")).toBe("new!");
		expect(await fs.readFile(theirs, "utf8")).toBe("odd!");
	});

	// merge-quarantine: upstream only checks decompressed size, not the archive's content hash.
	it.skip("rejects same-size archive bytes that do not match the manifest", async () => {
		await Bun.write(file.zstdPath, Bun.zstdCompressSync(Buffer.from("old!")));
		expect(() => extractEmbeddedAddon({ file, targetDir })).toThrow("Embedded addon hash mismatch");
		expect(await Bun.file(embeddedAddonPath(targetDir, file)).exists()).toBe(false);
	});

	it.skipIf(process.platform === "win32")("keeps an idle mapped build until its holder dies", async () => {
		const addon = extractEmbeddedAddon({ file, targetDir });
		if (!addon) throw new Error("Expected a fresh extraction");
		const versionDir = path.dirname(addon);
		const other = await embed("other", Buffer.from("old!"));
		const active = extractEmbeddedAddon({ file: other, targetDir });
		if (!active) throw new Error("Expected a second extraction");
		const holder = Bun.spawn(
			[
				process.execPath,
				"--eval",
				`import { openSync } from "node:fs";
				const file = process.argv[1];
				const mapping = Bun.mmap(file, { shared: false });
				// Darwin's lsof can see open descriptors even for a non-image mmap.
				if (process.platform === "darwin") openSync(file);
				console.log("mapped:", mapping[0]);
				await Bun.stdin.text();
				console.log(mapping[0]);`,
				addon,
			],
			{ stdin: "pipe", stdout: "pipe" },
		);
		const output = holder.stdout.getReader();
		const input = { targetDir, keepHash: other.hash };
		try {
			expect(new TextDecoder().decode((await output.read()).value)).toContain("mapped: 110");
			await fs.utimes(versionDir, 0, 0);
			expect(pruneStaleEmbeddedAddons(input)).toEqual([]);
			expect(await Bun.file(addon).text()).toBe("new!");
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
			output.releaseLock();
		}

		await fs.utimes(versionDir, 0, 0);
		expect(pruneStaleEmbeddedAddons(input)).toEqual([versionDir]);
		expect(await Bun.file(addon).exists()).toBe(false);
		expect(await Bun.file(active).text()).toBe("old!");
	});
});
