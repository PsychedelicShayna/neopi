import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddons,
	pruneStaleEmbeddedAddons,
} from "../native/loader-state.js";

// A fork ships many builds under one upstream version, so the per-version
// cache can hold a same-size addon from a different build. Each build extracts
// to a path named by its content hash, so neither can load the other's bytes.
describe("embedded addon cache", () => {
	const filename = "pi_natives.linux-x64-modern.node";
	let testDir: string;
	let targetDir: string;
	let files: EmbeddedAddonFile[];

	async function embed(name: string, bytes: Buffer): Promise<EmbeddedAddonFile> {
		const zstdPath = path.join(testDir, `${name}.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(bytes));
		return {
			variant: "modern",
			filename,
			size: bytes.length,
			hash: Bun.CryptoHasher.hash("sha256", bytes, "hex"),
			zstdPath,
		};
	}

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-cache-"));
		targetDir = path.join(testDir, "cache");
		await fs.mkdir(targetDir);
		files = [await embed("ours", Buffer.from("new!"))];
	});

	afterEach(async () => {
		await fs.rm(testDir, { recursive: true, force: true });
	});

	it("extracts to a content-addressed path, never loading another build's same-size addon", async () => {
		const canonical = path.join(targetDir, filename);
		await Bun.write(canonical, "old!");

		const [extracted] = extractEmbeddedAddons({ files, targetDir });
		expect(extracted).not.toBe(canonical);
		expect(await fs.readFile(extracted!, "utf8")).toBe("new!");
		expect(await fs.readFile(canonical, "utf8")).toBe("old!");
		expect(extractEmbeddedAddons({ files, targetDir })).toEqual([]);
	});

	it("keeps two builds of one version in separate files", async () => {
		const otherFiles = [await embed("theirs", Buffer.from("odd!"))];

		const [ours] = extractEmbeddedAddons({ files, targetDir });
		const [theirs] = extractEmbeddedAddons({ files: otherFiles, targetDir });
		expect(theirs).not.toBe(ours);
		expect(await fs.readFile(ours!, "utf8")).toBe("new!");
		expect(await fs.readFile(theirs!, "utf8")).toBe("odd!");
	});

	it("rejects same-size archive bytes that do not match the manifest", async () => {
		await Bun.write(files[0].zstdPath, Bun.zstdCompressSync(Buffer.from("old!")));
		expect(() => extractEmbeddedAddons({ files, targetDir })).toThrow("Embedded addon hash mismatch");
		expect(await Bun.file(embeddedAddonPath(targetDir, files[0])).exists()).toBe(false);
	});

	it.skipIf(process.platform === "win32")("keeps an idle mapped build until its holder dies", async () => {
		const [addon] = extractEmbeddedAddons({ files, targetDir });
		const versionDir = path.dirname(addon);
		const other = await embed("other", Buffer.from("old!"));
		const [active] = extractEmbeddedAddons({ files: [other], targetDir });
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
		const input = { targetDir, keepHashes: [other.hash] };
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
