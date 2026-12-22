import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DEFINITION_LAYOUT } from "../src/cli/definition-layout";
import {
	claimDefinitionLayout,
	claimDefinitionPublication,
	type InstallRelease,
	installRelease,
	recoverPendingUpdate,
	withUpdateLock,
} from "../src/cli/update-install";
import { WINDOWS_RECOVERY_HELPER } from "../src/cli/update-recovery-helper";

const VERSION = "18.18.8";
const ORIGINAL = "#!/bin/sh\nprintf '18.18.7\\n'\n";
const PREVIOUS = "#!/bin/sh\nprintf '18.18.6\\n'\n";
const BINARY = `#!/bin/sh\n[ "$PI_CODING_AGENT_DIR" = "$HOME/agent" ] || exit 9\nprintf '${VERSION}\\n'\n`;
const COMPATIBLE = `#!/bin/sh\nif [ "$1" = --definition-layout-version ]; then echo ${DEFINITION_LAYOUT}; else echo ${VERSION}; fi\n`;
const encoder = new TextEncoder();

interface Fixture {
	release: InstallRelease;
	fetcher: typeof fetch;
	requests: string[];
}

function fixture(name = "npi-linux-x64", binary = BINARY, checksumRows?: string): Fixture {
	const bytes = encoder.encode(binary);
	const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const sums = checksumRows ?? `${sha256}  ${name}\n`;
	const assets = [
		{
			name,
			browser_download_url: `https://github.com/PsychedelicShayna/neopi/releases/download/v${VERSION}/${name}`,
			size: bytes.byteLength,
		},
		{
			name: "SHA256SUMS.txt",
			browser_download_url: `https://github.com/PsychedelicShayna/neopi/releases/download/v${VERSION}/SHA256SUMS.txt`,
			size: encoder.encode(sums).byteLength,
		},
	];
	const requests: string[] = [];
	const fetcher = (async input => {
		const url = String(input);
		requests.push(url);
		if (url === assets[1]!.browser_download_url) return new Response(sums);
		if (url !== assets[0]!.browser_download_url) throw new Error(`Unexpected fetch: ${url}`);
		let offset = 0;
		return new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					if (offset === bytes.length) return controller.close();
					const end = Math.min(offset + 7, bytes.length);
					controller.enqueue(bytes.subarray(offset, end));
					offset = end;
				},
			}),
		);
	}) as typeof fetch;
	return { release: { tag_name: `v${VERSION}`, assets }, fetcher, requests };
}

function failure(message: string, code = "EPERM"): Error {
	return Object.assign(new Error(message), { code });
}

// These execute the real installer, probes and filesystem on POSIX. The win32
// option plus narrow syscall failures exercise Windows sequencing, NOT Windows
// loader/share semantics; a real Windows canary remains required.
describe.skipIf(process.platform === "win32")("release executable installation", () => {
	let directory: string;
	let target: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "npi-update-install-"));
		target = path.join(directory, "npi");
		await Bun.write(target, ORIGINAL);
		await fs.chmod(target, 0o755);
		await Bun.write(`${target}.previous`, PREVIOUS);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(directory, { recursive: true, force: true });
	});

	async function unchanged(): Promise<void> {
		expect(await Bun.file(target).text()).toBe(ORIGINAL);
		expect(await Bun.file(`${target}.previous`).text()).toBe(PREVIOUS);
	}

	async function transactions(): Promise<string[]> {
		return (await fs.readdir(directory)).filter(name => name.startsWith("npi.update-transaction-"));
	}

	it("canonicalizes aliased profile roots and waits for a live publisher to release", async () => {
		const alias = path.join(directory, "alias");
		const base = path.join(directory, "config");
		await fs.mkdir(base);
		await fs.symlink(base, alias);
		const holder = await claimDefinitionLayout(path.join(alias, "agent"), base);
		const contended = Promise.withResolvers<void>();
		const signal = process.kill;
		const observer = spyOn(process, "kill").mockImplementation((pid, sig) => {
			if (pid === process.pid && sig === 0) contended.resolve();
			return signal(pid, sig);
		});
		const waiting = claimDefinitionLayout(path.join(base, "profiles", "p", "agent"));
		try {
			expect(await Promise.race([waiting.then(() => "acquired"), contended.promise.then(() => "waiting")])).toBe(
				"waiting",
			);
		} finally {
			observer.mockRestore();
			await holder[Symbol.asyncDispose]();
		}
		await using _second = await waiting;
	});

	it("recovers dead and aged empty layout claims, but not a fresh incomplete claim", async () => {
		const child = Bun.spawn([process.execPath, "-e", ""], {
			env: { BUN_BE_BUN: "1" },
			stdout: "ignore",
			stderr: "ignore",
		});
		await child.exited;
		const lock = path.join(directory, ".definition-layout-lock");
		await fs.mkdir(lock);
		await Bun.write(path.join(lock, `${child.pid}-${crypto.randomUUID()}.owner`), "{}");
		{
			await using _owner = await claimDefinitionLayout(directory);
			expect((await fs.readdir(lock))[0]).toStartWith(`${process.pid}-`);
		}
		await fs.mkdir(lock);
		await expect(claimDefinitionLayout(directory)).rejects.toThrow("Timed out");
		await fs.utimes(lock, 0, 0);
		await using _owner = await claimDefinitionLayout(directory);
		expect((await fs.readdir(lock))[0]).toStartWith(`${process.pid}-`);
	});

	it("a default-profile swap blocks publication through a final agent-directory symlink", async () => {
		const agent = path.join(directory, "agent");
		const alias = path.join(directory, "profile-link");
		await fs.mkdir(agent);
		await fs.symlink(agent, alias);
		await using _swap = await claimDefinitionLayout(agent, directory);
		await expect(claimDefinitionPublication(alias, undefined, directory)).rejects.toThrow(
			"Timed out waiting for definition layout",
		);
	});

	it("a launch reaching publication after a floor-zero rollback checks the installed reader", async () => {
		await expect(claimDefinitionPublication(directory, target)).rejects.toThrow("installed NeoPi binary");
		await Bun.write(target, COMPATIBLE);
		await using _publisher = await claimDefinitionPublication(directory, target);
	});

	it.each(["linux", "win32"] as const)(
		"retains an interrupted %s upgrade when a floor appears before recovery",
		async platform => {
			const agentDir = path.join(directory, "agent");
			const named = path.join(directory, "profiles", "new", "agent");
			const { release, fetcher } = fixture(platform === "win32" ? "npi-windows-x64.exe" : "npi-linux-x64");
			const marker = path.join(named, "definition-layout-version");
			await expect(
				installRelease(release, {
					executablePath: target,
					agentDir,
					baseConfigRoot: directory,
					fetcher,
					platform,
					arch: "x64",
					libc: "glibc",
					onInstalled: async () => {
						await using _publication = await claimDefinitionLayout(named);
						await Bun.write(marker, `${DEFINITION_LAYOUT}\n`);
						throw new Error("interrupted after publication");
					},
				}),
			).rejects.toThrow("Refusing recovery");
			const pending = await transactions();
			expect(pending).toHaveLength(1);
			const manifest = path.join(directory, pending[0]!, "manifest.json");
			expect(await Bun.file(manifest).json()).toMatchObject({ version: 2 });
			const images = await fs.readdir(path.join(directory, pending[0]!));
			const spawn = spyOn(Bun, "spawn");
			try {
				await expect(recoverPendingUpdate(target)).rejects.toThrow(
					`requires definition layout ${DEFINITION_LAYOUT}`,
				);
				expect(spawn).not.toHaveBeenCalled();
			} finally {
				spawn.mockRestore();
			}
			expect(await transactions()).toEqual(pending);
			expect(await fs.readdir(path.join(directory, pending[0]!))).toEqual(images);
			expect(await Bun.file(target).text()).toBe(BINARY);
			expect(await Bun.file(`${target}.previous`).text()).toBe(ORIGINAL);
		},
	);

	it.each(["linux", "win32"] as const)(
		"retains a verified %s upgrade outside replay and permits a forward update",
		async platform => {
			const agentDir = path.join(directory, "agent");
			const name = platform === "win32" ? "npi-windows-x64.exe" : "npi-linux-x64";
			const install = async (binary: string, onInstalled?: () => Promise<void>) => {
				const { release, fetcher } = fixture(name, binary);
				await installRelease(release, {
					executablePath: target,
					agentDir,
					baseConfigRoot: directory,
					fetcher,
					platform,
					arch: "x64",
					libc: "glibc",
					onInstalled,
				});
			};
			// Interrupt before the refusal checkpoint so the next launch performs replay.
			const rename = fs.rename;
			const injection = spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (
					path.basename(String(from)) === "manifest.tmp" &&
					(await Bun.file(String(from)).json()).phase === "retained"
				)
					throw failure("checkpoint interrupted");
				await rename(from, to);
			});
			await expect(
				install(COMPATIBLE, async () => {
					await Bun.write(path.join(agentDir, "definition-layout-version"), `${DEFINITION_LAYOUT}\n`);
					throw new Error("after replacement");
				}),
			).rejects.toThrow("checkpoint interrupted");
			injection.mockRestore();
			const spawn = spyOn(Bun, "spawn");
			try {
				expect((await recoverPendingUpdate(target)).join(" ")).toContain("Kept the verified compatible");
				expect(spawn).not.toHaveBeenCalled();
			} finally {
				spawn.mockRestore();
			}
			expect(await transactions()).toEqual([]);
			expect(await recoverPendingUpdate(target)).toEqual([]);
			const retained = (await fs.readdir(directory)).find(file => file.startsWith("npi.retained-update-"))!;
			expect(await Bun.file(path.join(directory, retained, "original")).text()).toBe(ORIGINAL);
			expect(await Bun.file(path.join(directory, retained, "manifest.json")).json()).toMatchObject({
				version: 2,
				phase: "retained",
			});
			expect(await Bun.file(`${target}.old`).exists()).toBe(false);
			expect(await Bun.file(target).text()).toBe(COMPATIBLE);
			await install(`${COMPATIBLE}# forward\n`);
			expect(await Bun.file(target).text()).toBe(`${COMPATIBLE}# forward\n`);
		},
	);

	it("allows a verified compatible original to recover after first floor publication", async () => {
		const original = COMPATIBLE;
		await Bun.write(target, original);
		const { release, fetcher } = fixture();
		await expect(
			installRelease(release, {
				executablePath: target,
				agentDir: directory,
				fetcher,
				platform: "linux",
				arch: "x64",
				libc: "glibc",
				onInstalled: async () => {
					await Bun.write(path.join(directory, "definition-layout-version"), `${DEFINITION_LAYOUT}\n`);
					throw new Error("persistence failed");
				},
			}),
		).rejects.toThrow("persistence failed");
		expect(await Bun.file(target).text()).toBe(original);
		expect(await Bun.file(`${target}.previous`).text()).toBe(PREVIOUS);
		expect(await transactions()).toEqual([]);
	});

	it("excludes a first named-profile publication through the final rename even with no prior floor", async () => {
		const { release, fetcher } = fixture();
		const named = path.join(directory, "profiles", "later", "agent");
		const rename = fs.rename;
		let attempted = false;
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (to === target && path.basename(String(from)) === "staged") {
				attempted = true;
				await expect(claimDefinitionLayout(named)).rejects.toThrow("definition layout");
			}
			await rename(from, to);
		});
		await installRelease(release, {
			executablePath: target,
			agentDir: path.join(directory, "custom"),
			baseConfigRoot: directory,
			fetcher,
			platform: "linux",
			arch: "x64",
			libc: "glibc",
		});
		expect(attempted).toBe(true);
		await using _published = await claimDefinitionLayout(named);
	});

	it.each(["1", "2", "0", "bogus"])(
		"checks layout capability %s independently of the package version",
		async support => {
			await Bun.write(path.join(directory, "definition-layout-version"), "1\n");
			const binary = `#!/bin/sh\nif [ "$1" = --definition-layout-version ]; then echo ${support}; else echo ${VERSION}; fi\n`;
			const { release, fetcher } = fixture("npi-linux-x64", binary);
			const result = installRelease(release, {
				executablePath: target,
				agentDir: directory,
				fetcher,
				platform: "linux",
				arch: "x64",
				libc: "glibc",
			});
			if (support === "1" || support === "2") {
				await result;
				expect(await Bun.file(target).text()).toBe(binary);
			} else {
				await expect(result).rejects.toThrow("definition layout");
				await unchanged();
			}
		},
	);

	it.each([
		["linux", "x64", "glibc", "npi-linux-x64"],
		["linux", "arm64", "glibc", "npi-linux-arm64"],
		["linux", "x64", "musl", "npi-linux-musl-x64"],
		["linux", "arm64", "musl", "npi-linux-musl-arm64"],
		["darwin", "x64", undefined, "npi-darwin-x64"],
		["darwin", "arm64", undefined, "npi-darwin-arm64"],
		["win32", "x64", undefined, "npi-windows-x64.exe"],
		["win32", "arm64", undefined, "npi-windows-arm64.exe"],
	] as const)("selects only the exact %s-%s-%s asset", async (platform, arch, libc, name) => {
		const { release, fetcher, requests } = fixture(name);
		const result = await installRelease(release, { executablePath: target, fetcher, platform, arch, libc });
		expect(await Bun.file(target).text()).toBe(BINARY);
		expect(await Bun.file(result.previousPath).text()).toBe(ORIGINAL);
		expect(result.previousPath).toBe(`${await fs.realpath(target)}.previous`);
		expect(result.sha256).toBe(new Bun.CryptoHasher("sha256").update(BINARY).digest("hex"));
		expect(requests).toEqual([release.assets[1]!.browser_download_url, release.assets[0]!.browser_download_url]);
		expect(await transactions()).toEqual([]);
	});

	it("refuses source-mode default replacement before fetching", async () => {
		const { release, fetcher, requests } = fixture();
		await expect(installRelease(release, { fetcher, platform: "linux", arch: "x64", libc: "glibc" })).rejects.toThrow(
			"compiled npi",
		);
		expect(requests).toEqual([]);
		await unchanged();
	});

	it("refuses unsupported platforms, duplicate assets and foreign URLs before downloading", async () => {
		const test = fixture();
		await expect(
			installRelease(test.release, { executablePath: target, fetcher: test.fetcher, platform: "freebsd" }),
		).rejects.toThrow("Unsupported");
		test.release.assets.push(test.release.assets[0]!);
		await expect(
			installRelease(test.release, {
				executablePath: target,
				fetcher: test.fetcher,
				libc: "glibc",
				platform: "linux",
				arch: "x64",
			}),
		).rejects.toThrow("exactly one");
		test.release.assets.pop();
		test.release.assets[0]!.browser_download_url =
			"https://github.com/oh-my-pi/oh-my-pi/releases/download/v18.18.8/npi-linux-x64";
		await expect(
			installRelease(test.release, {
				executablePath: target,
				fetcher: test.fetcher,
				libc: "glibc",
				platform: "linux",
				arch: "x64",
			}),
		).rejects.toThrow("non-NeoPi");
		expect(test.requests).toEqual([]);
		await unchanged();
	});

	it("refuses a final-component symlink rather than replacing its target", async () => {
		const alias = path.join(directory, "alias");
		await fs.symlink(target, alias);
		const { release, fetcher } = fixture();
		await expect(
			installRelease(release, { executablePath: alias, fetcher, platform: "linux", arch: "x64", libc: "glibc" }),
		).rejects.toThrow("non-regular");
		await unchanged();
	});

	it.each(["mismatch", "duplicate", "wrong-name", "malformed"] as const)(
		"refuses %s checksum rows without touching either recovery image",
		async kind => {
			const hash = new Bun.CryptoHasher("sha256").update(BINARY).digest("hex");
			const row = `${hash}  npi-linux-x64\n`;
			const rows =
				kind === "mismatch"
					? `${"0".repeat(64)}  npi-linux-x64\n`
					: kind === "duplicate"
						? row + row
						: kind === "wrong-name"
							? `${hash}  npi-linux-arm64\n`
							: "not a checksum\n";
			const { release, fetcher } = fixture("npi-linux-x64", BINARY, rows);
			await expect(
				installRelease(release, { executablePath: target, fetcher, platform: "linux", arch: "x64", libc: "glibc" }),
			).rejects.toThrow();
			await unchanged();
			expect(await transactions()).toEqual([]);
		},
	);

	it.each([-1, 1])("rejects a streamed binary whose size differs from metadata by %s", async difference => {
		const { release, fetcher } = fixture();
		release.assets[0]!.size += difference;
		await expect(
			installRelease(release, { executablePath: target, fetcher, platform: "linux", arch: "x64", libc: "glibc" }),
		).rejects.toThrow("size");
		await unchanged();
	});

	it.each(["SHA256SUMS.txt", "npi-linux-x64"])("refuses HTTP errors fetching %s", async asset => {
		const test = fixture();
		const fetcher = (async (input, init) =>
			String(input).endsWith(`/${asset}`)
				? new Response("missing", { status: 404 })
				: test.fetcher(input, init)) as typeof fetch;
		await expect(
			installRelease(test.release, {
				executablePath: target,
				fetcher,
				platform: "linux",
				arch: "x64",
				libc: "glibc",
			}),
		).rejects.toThrow("HTTP 404");
		await unchanged();
	});

	it("rejects wrong-version startup before replacing current or previous", async () => {
		const { release, fetcher } = fixture("npi-linux-x64", "#!/bin/sh\nprintf '19.0.0\\n'\n");
		await expect(
			installRelease(release, { executablePath: target, fetcher, platform: "linux", arch: "x64", libc: "glibc" }),
		).rejects.toThrow("startup check failed");
		await unchanged();
	});

	it("rolls back if startup fails only after publishing", async () => {
		const binary = `#!/bin/sh\ncase "$0" in */staged) ;; *) exit 8 ;; esac\nprintf '${VERSION}\\n'\n`;
		const { release, fetcher } = fixture("npi-linux-x64", binary);
		await expect(
			installRelease(release, { executablePath: target, fetcher, platform: "linux", arch: "x64", libc: "glibc" }),
		).rejects.toThrow("startup check failed");
		await unchanged();
	});

	it.each(["stage", "move-current", "publish", "save-previous", "publish-previous"] as const)(
		"restores both images when Windows sequencing fails at %s",
		async step => {
			const { release, fetcher } = fixture("npi-windows-x64.exe");
			const rename = fs.rename;
			const link = fs.link;
			const renames: [string, string][] = [];
			let injected = false;
			spyOn(fs, "rename").mockImplementation(async (from, to) => {
				const source = String(from);
				const destination = String(to);
				renames.push([source, destination]);
				if (source === target && destination === `${target}.old`)
					expect(await Bun.file(`${target}.recover.ps1`).exists()).toBe(true);
				if (
					!injected &&
					((step === "stage" && destination === `${target}.new`) ||
						(step === "move-current" && source === target && destination === `${target}.old`) ||
						(step === "publish" && source === `${target}.new` && destination === target) ||
						(step === "save-previous" && source === `${target}.previous`))
				) {
					injected = true;
					throw failure(`injected ${step}`);
				}
				await rename(from, to);
			});
			spyOn(fs, "link").mockImplementation(async (from, to) => {
				if (
					!injected &&
					step === "publish-previous" &&
					String(from) === `${target}.old` &&
					String(to) === `${target}.previous`
				) {
					injected = true;
					throw failure(`injected ${step}`, "EIO");
				}
				await link(from, to);
			});
			await expect(
				installRelease(release, { executablePath: target, fetcher, platform: "win32", arch: "x64" }),
			).rejects.toThrow(`injected ${step}`);
			expect(injected).toBe(true);
			if (step === "publish") {
				const publication = renames.findIndex(([from, to]) => from === `${target}.new` && to === target);
				expect(renames[publication + 1]).toEqual([`${target}.old`, target]);
			}
			await unchanged();
			expect(await transactions()).toEqual([]);
		},
	);

	it.each(["linux", "win32"] as const)(
		"does not invent a previous image when the first %s installation rolls back",
		async platform => {
			await fs.unlink(`${target}.previous`);
			const { release, fetcher } = fixture(platform === "win32" ? "npi-windows-x64.exe" : "npi-linux-x64");
			await expect(
				installRelease(release, {
					executablePath: target,
					fetcher,
					platform,
					arch: "x64",
					libc: "glibc",
					onInstalled: async () => {
						throw new Error("first persistence failed");
					},
				}),
			).rejects.toThrow("first persistence failed");
			expect(await Bun.file(target).text()).toBe(ORIGINAL);
			expect(await Bun.file(`${target}.previous`).exists()).toBe(false);
			expect(await transactions()).toEqual([]);
		},
	);

	it.each(["linux", "win32"] as const)(
		"uses a real %s copy fallback when hard links are unavailable",
		async platform => {
			const { release, fetcher } = fixture(platform === "win32" ? "npi-windows-x64.exe" : "npi-linux-x64");
			const copy = fs.copyFile;
			let copies = 0;
			spyOn(fs, "copyFile").mockImplementation(async (from, to, flags) => {
				await using _publication = await claimDefinitionLayout(directory);
				copies++;
				await copy(from, to, flags);
			});
			spyOn(fs, "link").mockImplementation(async () => {
				throw failure("hard links unavailable");
			});
			await expect(
				installRelease(release, {
					executablePath: target,
					agentDir: directory,
					fetcher,
					platform,
					libc: "glibc",
					arch: "x64",
					onInstalled: async () => {
						throw new Error("copy-backed persistence failed");
					},
				}),
			).rejects.toThrow("copy-backed persistence failed");
			await unchanged();
			expect(copies).toBeGreaterThan(0);
			expect(await transactions()).toEqual([]);
		},
	);

	it.each(["linux", "win32"] as const)(
		"restores both images when %s state persistence fails after verified installation",
		async platform => {
			const { release, fetcher } = fixture(platform === "win32" ? "npi-windows-x64.exe" : "npi-linux-x64");
			let persisted = false;
			await expect(
				installRelease(release, {
					executablePath: target,
					fetcher,
					platform,
					arch: "x64",
					libc: "glibc",
					onInstalled: async result => {
						persisted = true;
						expect(await Bun.file(target).text()).toBe(BINARY);
						expect(await Bun.file(result.previousPath).text()).toBe(ORIGINAL);
						throw new Error("state persistence failed");
					},
				}),
			).rejects.toThrow("state persistence failed");
			expect(persisted).toBe(true);
			await unchanged();
		},
	);

	it("keeps the only old executable if Windows publication AND restoration fail, then recovers it under the next lock", async () => {
		const { release, fetcher } = fixture("npi-windows-x64.exe");
		const rename = fs.rename;
		const injection = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === target && (String(from) === `${target}.new` || String(from) === `${target}.old`))
				throw failure("publication unavailable");
			await rename(from, to);
		});
		await expect(
			installRelease(release, { executablePath: target, fetcher, platform: "win32", arch: "x64" }),
		).rejects.toThrow("Recovery files:");
		expect(await Bun.file(target).exists()).toBe(false);
		const pending = await transactions();
		expect(pending).toHaveLength(1);
		expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
		expect(await Bun.file(`${target}.previous`).text()).toBe(PREVIOUS);
		injection.mockRestore();
		await withUpdateLock(target, unchanged);
		expect(await transactions()).toEqual([]);
	});

	it("retains a cleanup journal while Windows still maps an old executable and retries deletion later", async () => {
		const { release, fetcher } = fixture("npi-windows-x64.exe");
		const rm = fs.rm;
		let mapped = true;
		spyOn(fs, "rm").mockImplementation(async (file, options) => {
			if (mapped && String(file).endsWith("/original")) throw failure("image still mapped");
			await rm(file, options);
		});
		await installRelease(release, { executablePath: target, fetcher, platform: "win32", arch: "x64" });
		expect(await transactions()).toHaveLength(1);
		const pending = (await transactions())[0]!;
		expect(await Bun.file(path.join(directory, pending, "manifest.json")).json()).toMatchObject({
			phase: "committed",
		});
		await withUpdateLock(target, async () => expect(await Bun.file(target).text()).toBe(BINARY));
		expect(await transactions()).toHaveLength(1);
		mapped = false;
		await withUpdateLock(target, async () => expect(await Bun.file(`${target}.previous`).text()).toBe(ORIGINAL));
		expect(await transactions()).toEqual([]);
		expect(await Bun.file(`${target}.old`).exists()).toBe(false);
	});

	it("does not replay a completed rollback from a partially cleaned transaction", async () => {
		const { release, fetcher } = fixture("npi-windows-x64.exe");
		const rm = fs.rm;
		const injection = spyOn(fs, "rm").mockImplementation(async (file, options) => {
			if (path.basename(String(file)).startsWith("discard-")) throw failure("cleanup denied");
			await rm(file, options);
		});
		await expect(
			installRelease(release, {
				executablePath: target,
				fetcher,
				platform: "win32",
				arch: "x64",
				onInstalled: async () => {
					throw new Error("persistence failed");
				},
			}),
		).rejects.toThrow("persistence failed");
		await unchanged();
		expect(await transactions()).toHaveLength(1);
		injection.mockRestore();
		await withUpdateLock(target, unchanged);
		expect(await transactions()).toEqual([]);
	});

	it.each(["promote", "committed"] as const)(
		"restores both images if the Windows %s journal cannot persist",
		async phase => {
			const { release, fetcher } = fixture("npi-windows-x64.exe");
			const rename = fs.rename;
			let injected = false;
			spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (!injected && path.basename(String(from)) === "manifest.tmp") {
					const journal = await Bun.file(String(from)).json();
					if (journal.phase === phase) {
						injected = true;
						throw failure(`cannot persist ${phase}`, "EIO");
					}
				}
				await rename(from, to);
			});
			await expect(
				installRelease(release, {
					executablePath: target,
					fetcher,
					platform: "win32",
					arch: "x64",
				}),
			).rejects.toThrow(`cannot persist ${phase}`);
			expect(injected).toBe(true);
			await unchanged();
			expect(await transactions()).toEqual([]);
		},
	);

	it("replays rollback when its final Windows checkpoint could not persist", async () => {
		const { release, fetcher } = fixture("npi-windows-x64.exe");
		const rename = fs.rename;
		const injection = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (path.basename(String(from)) === "manifest.tmp") {
				const journal = await Bun.file(String(from)).json();
				if (journal.phase === "rolled-back") throw failure("rollback checkpoint unavailable", "EIO");
			}
			await rename(from, to);
		});
		await expect(
			installRelease(release, {
				executablePath: target,
				fetcher,
				platform: "win32",
				arch: "x64",
				onInstalled: async () => {
					throw new Error("state persistence failed");
				},
			}),
		).rejects.toThrow("rollback checkpoint unavailable");
		await unchanged();
		expect(await transactions()).toHaveLength(1);
		injection.mockRestore();
		expect(await recoverPendingUpdate(target)).toHaveLength(1);
		await unchanged();
		expect(await transactions()).toEqual([]);
	});

	it("verifies the Windows download without moving current when its checksum is wrong", async () => {
		const { release, fetcher } = fixture("npi-windows-x64.exe", BINARY, `${"0".repeat(64)}  npi-windows-x64.exe\n`);
		const rename = fs.rename;
		let movedCurrent = false;
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(from) === target) movedCurrent = true;
			await rename(from, to);
		});
		await expect(
			installRelease(release, {
				executablePath: target,
				fetcher,
				platform: "win32",
				arch: "x64",
			}),
		).rejects.toThrow("SHA256");
		expect(movedCurrent).toBe(false);
		await unchanged();
		expect(await transactions()).toEqual([]);
	});

	it.each([".new", ".old"] as const)("never deletes an unowned adjacent %s image", async suffix => {
		const unrelated = `unrelated ${suffix}`;
		await Bun.write(`${target}${suffix}`, unrelated);
		const { release, fetcher } = fixture("npi-windows-x64.exe");
		await expect(
			installRelease(release, {
				executablePath: target,
				fetcher,
				platform: "win32",
				arch: "x64",
			}),
		).rejects.toThrow("Unowned");
		await unchanged();
		expect(await Bun.file(`${target}${suffix}`).text()).toBe(unrelated);
		expect(await transactions()).toEqual([]);
	});

	it("retires mapped cleanup images so a subsequent Windows update can use stable names", async () => {
		const { release, fetcher } = fixture("npi-windows-x64.exe");
		const rm = fs.rm;
		const injection = spyOn(fs, "rm").mockImplementation(async (file, options) => {
			if (String(file).endsWith("/original")) throw failure("old image still mapped");
			await rm(file, options);
		});
		await withUpdateLock(target, () =>
			installRelease(release, {
				executablePath: target,
				fetcher,
				platform: "win32",
				arch: "x64",
			}),
		);
		expect(await transactions()).toHaveLength(1);
		expect(await Bun.file(`${target}.old`).exists()).toBe(false);
		await withUpdateLock(target, () =>
			installRelease(release, {
				executablePath: target,
				fetcher,
				platform: "win32",
				arch: "x64",
			}),
		);
		expect(await Bun.file(target).text()).toBe(BINARY);
		expect(await Bun.file(`${target}.previous`).text()).toBe(BINARY);
		expect(await transactions()).toHaveLength(2);
		injection.mockRestore();
		expect(await recoverPendingUpdate(target)).toHaveLength(2);
		expect(await transactions()).toEqual([]);
	});

	const crashSteps = [
		"initializing",
		"partial-download",
		"staging",
		"replace-checkpoint",
		"new-ready",
		"old-moved",
		"published",
		"promote",
		"previous-saved",
		"previous-published",
		"callback",
		"committed",
		"cleanup-retired",
		"cleanup-detached",
		"rollback-current",
		"rollback-previous",
		"rollback-checkpoint",
	] as const;
	type CrashStep = (typeof crashSteps)[number];

	// The child terminates without running installer catch/finally handlers.
	// These real on-disk journal snapshots model each durable syscall boundary,
	// not Windows loader behavior. The helper runner never launches target.
	async function terminateAt(step: CrashStep, replacement = BINARY): Promise<void> {
		const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
		const script = `
			import * as fs from "node:fs/promises";
			import * as path from "node:path";
			const target = ${JSON.stringify(target)};
			const step = ${JSON.stringify(step)};
			const tx = await fs.mkdtemp(target + ".update-transaction-");
			const journal = {
				version: 1, target, platform: "win32", phase: "staging", hadPrevious: true,
				windows: {
					sha256: ${JSON.stringify(hash(replacement))},
					originalSha256: ${JSON.stringify(hash(ORIGINAL))},
					previousSha256: ${JSON.stringify(hash(PREVIOUS))}
				}
			};
			async function save() {
				const f = await fs.open(path.join(tx, "manifest.tmp"), "w");
				try { await f.writeFile(JSON.stringify(journal)); await f.sync(); }
				finally { await f.close(); }
				await fs.rename(path.join(tx, "manifest.tmp"), path.join(tx, "manifest.json"));
			}
			function crash(at) { if (step === at) process.exit(77); }
			await fs.mkdir(target + ".update-lock");
			await fs.writeFile(path.join(target + ".update-lock", process.pid + "-dead.owner"), "{}");
			crash("initializing");
			await save();
			if (step === "partial-download") {
				await fs.writeFile(path.join(tx, "staged"), "incomplete binary");
				process.exit(77);
			}
			await fs.writeFile(path.join(tx, "staged"), ${JSON.stringify(replacement)}, {mode: 0o755});
			crash("staging");
			journal.phase = "replace"; await save(); crash("replace-checkpoint");
			await fs.rename(path.join(tx, "staged"), target + ".new"); crash("new-ready");
			await fs.rename(target, target + ".old"); crash("old-moved");
			await fs.rename(target + ".new", target); crash("published");
			journal.phase = "promote"; await save(); crash("promote");
			await fs.rename(target + ".previous", path.join(tx, "previous")); crash("previous-saved");
			await fs.copyFile(target + ".old", target + ".previous"); crash("previous-published");
			crash("callback");
			if (step.startsWith("rollback-")) {
				await fs.rename(target, path.join(tx, "discard-new"));
				await fs.rename(target + ".old", target); crash("rollback-current");
				await fs.unlink(target + ".previous");
				await fs.copyFile(path.join(tx, "previous"), target + ".previous"); crash("rollback-previous");
				journal.phase = "rolled-back"; await save(); crash("rollback-checkpoint");
			}
			journal.phase = "committed"; await save(); crash("committed");
			await fs.rename(target + ".old", path.join(tx, "original")); crash("cleanup-retired");
			journal.windows.detached = true; await save(); crash("cleanup-detached");
			throw new Error("unknown crash step");
		`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			env: { ...process.env, BUN_BE_BUN: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = new Response(child.stderr).text();
		expect({ code: await child.exited, stderr: await stderr }).toEqual({ code: 77, stderr: "" });
	}

	function committedCrash(step: CrashStep): boolean {
		return step === "committed" || step.startsWith("cleanup-");
	}

	it.each([...crashSteps])(
		"recovers a terminated Windows transaction at %s without requiring target presence",
		async step => {
			await terminateAt(step);
			if (step === "old-moved") expect(await Bun.file(target).exists()).toBe(false);
			expect(await recoverPendingUpdate(target)).toHaveLength(1);
			expect(await Bun.file(target).text()).toBe(committedCrash(step) ? BINARY : ORIGINAL);
			expect(await Bun.file(`${target}.previous`).text()).toBe(committedCrash(step) ? ORIGINAL : PREVIOUS);
			expect(await Bun.file(`${target}.old`).exists()).toBe(false);
			expect(await Bun.file(`${target}.new`).exists()).toBe(false);
			expect(await transactions()).toEqual([]);
			expect(await recoverPendingUpdate(target)).toEqual([]);
		},
	);

	// Give the legacy writer an isolated profile and simulate the running
	// compiled process identity, never running any of its journal images.
	function legacyChild(script: string, overrides: NodeJS.ProcessEnv = {}) {
		const module = path.resolve(import.meta.dir, "../src/cli/update-install.ts");
		return Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
			import { claimDefinitionPublication, recoverPendingUpdate } from ${JSON.stringify(module)};
			const target = ${JSON.stringify(target)};
			Bun.spawn = () => { throw new Error("unexpected recovery probe"); };
			${script}
		`,
			],
			{
				env: {
					...process.env,
					HOME: directory,
					PI_CONFIG_DIR: ".omp",
					PI_CODING_AGENT_DIR: path.join(directory, ".omp", "agent"),
					NPI_DEST: "",
					OMP_PROFILE: "",
					PI_PROFILE: "",
					PI_INSTALL_DIR: "",
					LOCALAPPDATA: "",
					...overrides,
					BUN_BE_BUN: "1",
				},
			},
		);
	}

	function publish(overrides: NodeJS.ProcessEnv = { NPI_DEST: target }) {
		return legacyChild(
			"await using guard = await claimDefinitionPublication(process.env.PI_CODING_AGENT_DIR);",
			overrides,
		);
	}

	it.each(["custom/npi", "custom/npi.exe", "local/omp/npi", "local/omp/npi.exe"])(
		"blocks first publication while %s owns the updater lock before journaling",
		async relative => {
			const executable = path.join(directory, relative);
			await Bun.write(executable, ORIGINAL);
			const env = {
				PI_INSTALL_DIR: path.join(directory, "custom"),
				LOCALAPPDATA: path.join(directory, "local"),
			};
			await withUpdateLock(executable, async () => {
				const result = publish(env);
				expect(result.exitCode).toBe(1);
				expect(result.stderr.toString()).toContain(`${executable}.update-lock`);
				expect(result.stderr.toString()).toContain("Old builds must not update after migration");
			});
			expect(publish(env).exitCode).toBe(0);
		},
	);

	it.each(["replace", "promote"])("reconciles a v1 POSIX %s with npi update before publication", async phase => {
		const tx = await fs.mkdtemp(`${target}.update-transaction-`);
		await Bun.write(
			path.join(tx, "manifest.json"),
			JSON.stringify({
				version: 1,
				target,
				platform: "linux",
				phase,
				hadPrevious: true,
			}),
		);
		await fs.rename(target, path.join(tx, "original"));
		await Bun.write(target, COMPATIBLE);
		const blocked = publish();
		expect(blocked.exitCode).toBe(1);
		expect(blocked.stderr.toString()).toContain("Run npi update");
		expect(blocked.stderr.toString()).not.toContain("Windows");
		expect(await Bun.file(target).text()).toBe(COMPATIBLE);
		const updater = path.resolve(import.meta.dir, "../src/cli/neopi-updater.ts");
		const result = legacyChild(`
			import { runNeoPiUpdate } from ${JSON.stringify(updater)};
			await runNeoPiUpdate([], { executablePath: target });
		`);
		expect({ code: result.exitCode, error: result.stderr.toString() }).toEqual({ code: 0, error: "" });
		expect(result.stdout.toString()).toContain(`Recovered interrupted update journal (${phase})`);
		await unchanged();
		expect(await transactions()).toEqual([]);
		expect(publish().exitCode).toBe(0);
	});

	it("ignores only initializing journals and identifies missing or corrupt manifests", async () => {
		const tx = await fs.mkdtemp(`${target}.update-transaction-`);
		const manifest = path.join(tx, "manifest.json");
		expect(publish().exitCode).toBe(0);
		await Bun.write(path.join(tx, "manifest.tmp"), "{");
		expect(publish().exitCode).toBe(0);
		await Bun.write(path.join(tx, "original"), ORIGINAL);
		expect(publish().stderr.toString()).toContain(`Missing updater recovery manifest; retain ${tx}`);
		await Bun.write(manifest, "{");
		expect(publish().stderr.toString()).toContain(manifest);
		await expect(recoverPendingUpdate(target)).rejects.toThrow(manifest);
		await unchanged();
	});

	it.each(["bin", "lib/npi-nightly"])("blocks first publication before standalone v1 replay in %s", async location => {
		const destination = path.join(directory, ".local", location, "npi.exe");
		await fs.mkdir(path.dirname(destination), { recursive: true });
		await fs.rename(target, destination);
		target = destination;
		await terminateAt("published", COMPATIBLE);
		const result = legacyChild(`await claimDefinitionPublication(process.env.PI_CODING_AGENT_DIR);`);
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("Resolve the interrupted Windows update");
		expect(await Bun.file(path.join(directory, ".omp", "agent", "definition-layout-version")).exists()).toBe(false);
		expect(await Bun.file(target).text()).toBe(COMPATIBLE);
		expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
	});

	it.each(["running", "other", "changed"])(
		"checks identity and SHA for a metadata-free v1 replacement: %s",
		async identity => {
			await terminateAt("published", COMPATIBLE);
			const manifest = path.join(directory, (await transactions())[0]!, "manifest.json");
			const legacy = await Bun.file(manifest).json();
			expect(legacy.version).toBe(1);
			expect(legacy.layout).toBeUndefined();
			await Bun.write(path.join(directory, ".omp", "agent", "definition-layout-version"), `${DEFINITION_LAYOUT}\n`);
			if (identity === "changed") await Bun.write(target, ORIGINAL);
			const result = legacyChild(`
			Bun.main = "/$bunfs/root/npi";
			${identity === "other" ? "" : "process.execPath = target;"}
			console.log(await recoverPendingUpdate(target));
		`);
			if (identity !== "running") {
				expect(result.exitCode).toBe(1);
				expect(result.stderr.toString()).toContain("No verified compatible installed image");
				expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
				return;
			}
			expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
			expect(result.stdout.toString()).toContain("Kept the verified compatible");
			expect(await Bun.file(target).text()).toBe(COMPATIBLE);
			expect(await transactions()).toEqual([]);
			expect(await Bun.file(`${target}.old`).exists()).toBe(false);
			const { release, fetcher } = fixture("npi-windows-x64.exe", `${COMPATIBLE}# forward\n`);
			await installRelease(release, {
				executablePath: target,
				platform: "win32",
				arch: "x64",
				fetcher,
				agentDir: path.join(directory, ".omp", "agent"),
			});
			expect(await Bun.file(target).text()).toBe(`${COMPATIBLE}# forward\n`);
		},
	);

	async function interruptBelowFloor(compatible: boolean): Promise<string> {
		await terminateAt("old-moved");
		const manifest = path.join(directory, (await transactions())[0]!, "manifest.json");
		const journal = await Bun.file(manifest).json();
		const agentDir = path.join(directory, "agent");
		await Bun.write(
			path.join(directory, "profiles", "named", "agent", "definition-layout-version"),
			`${DEFINITION_LAYOUT}\n`,
		);
		journal.layout = {
			agentDir,
			baseConfigRoot: directory,
			originalSupport: 0,
			originalSha256: journal.windows.originalSha256,
		};
		if (compatible) {
			await Bun.write(`${target}.new`, COMPATIBLE);
			journal.windows.sha256 = new Bun.CryptoHasher("sha256").update(COMPATIBLE).digest("hex");
			journal.layout.installed = { sha256: journal.windows.sha256, support: DEFINITION_LAYOUT };
		}
		await Bun.write(manifest, JSON.stringify(journal));
		return manifest;
	}

	it("rechecks the current root before finishing a retained checkpoint", async () => {
		const manifest = await interruptBelowFloor(true);
		const journal = await Bun.file(manifest).json();
		await Bun.write(manifest, JSON.stringify({ ...journal, version: 2, phase: "retained" }));
		await Bun.write(path.join(directory, ".omp", "agent", "definition-layout-version"), `${DEFINITION_LAYOUT + 1}\n`);
		const result = legacyChild("await recoverPendingUpdate(target);");
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain(`definition layout ${DEFINITION_LAYOUT + 1}`);
		expect(await Bun.file(target).exists()).toBe(false);
		expect(await Bun.file(`${target}.new`).text()).toBe(COMPATIBLE);
	});

	for (const engine of ["JS", "PowerShell"]) {
		it
			.skipIf(engine === "PowerShell" && !process.env.NPI_TEST_PWSH)
			.each(["current profile", "current override", "recorded override"])(
			`${engine} replay checks the %s outside the other configuration root`,
			async location => {
				const manifest = await interruptBelowFloor(false);
				await fs.unlink(path.join(directory, "profiles", "named", "agent", "definition-layout-version"));
				const journal = await Bun.file(manifest).json();
				journal.layout.agentDir = path.join(directory, "writer");
				await Bun.write(manifest, JSON.stringify(journal));
				const current = path.join(directory, "reader");
				const marked =
					location === "current profile"
						? path.join(directory, ".other", "profiles", "p", "agent")
						: location === "current override"
							? current
							: journal.layout.agentDir;
				await Bun.write(path.join(marked, "definition-layout-version"), `${DEFINITION_LAYOUT}\n`);
				const env = { PI_CONFIG_DIR: ".other", PI_CODING_AGENT_DIR: current };
				const helper = `${target}.recover.ps1`;
				if (engine === "PowerShell") await Bun.write(helper, WINDOWS_RECOVERY_HELPER);
				const result =
					engine === "JS"
						? legacyChild("await recoverPendingUpdate(target);", env)
						: Bun.spawnSync([process.env.NPI_TEST_PWSH!, "-NoProfile", "-NonInteractive", "-File", helper], {
								cwd: directory,
								env: { ...process.env, HOME: directory, USERPROFILE: directory, ...env },
							});
				expect(result.exitCode).toBe(1);
				expect(result.stderr.toString()).toContain(`definition layout ${DEFINITION_LAYOUT}`);
				expect(await Bun.file(target).exists()).toBe(false);
				expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
				expect(await Bun.file(manifest).json()).toMatchObject({ version: 2 });
			},
		);
	}

	it("fences legacy Windows replay when neither image proves layout support", async () => {
		const manifest = await interruptBelowFloor(false);
		await expect(recoverPendingUpdate(target)).rejects.toThrow("No verified compatible installed image");
		expect(await Bun.file(manifest).json()).toMatchObject({ version: 2 });
		expect(await Bun.file(target).exists()).toBe(false);
		expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
		expect(await Bun.file(`${target}.new`).text()).toBe(BINARY);
	});

	it("fills a missing Windows target with only the verified compatible staged image", async () => {
		await interruptBelowFloor(true);
		expect((await recoverPendingUpdate(target)).join(" ")).toContain("Kept the verified compatible");
		expect(await Bun.file(target).text()).toBe(COMPATIBLE);
		expect(await transactions()).toEqual([]);
	});

	it.skipIf(!process.env.NPI_TEST_PWSH)("independent recovery claims aliased layout roots only once", async () => {
		const manifest = await interruptBelowFloor(true);
		const journal = await Bun.file(manifest).json();
		const base = path.join(directory, "config");
		await fs.mkdir(base);
		await fs.rename(path.join(directory, "profiles"), path.join(base, "profiles"));
		await fs.symlink(".", path.join(directory, "alias"));
		await fs.symlink("alias/config", path.join(directory, "linked"));
		journal.layout.baseConfigRoot = base;
		journal.layout.agentDir = path.join(base, "agent");
		await Bun.write(manifest, JSON.stringify(journal));
		const helper = `${target}.recover.ps1`;
		await Bun.write(helper, WINDOWS_RECOVERY_HELPER);
		const child = Bun.spawnSync([process.env.NPI_TEST_PWSH!, "-NoProfile", "-NonInteractive", "-File", helper], {
			cwd: directory,
			env: {
				...process.env,
				HOME: directory,
				USERPROFILE: directory,
				PI_CONFIG_DIR: "linked",
				PI_CODING_AGENT_DIR: path.join(directory, "alias", "config", "agent"),
			},
		});
		expect({ code: child.exitCode, stderr: child.stderr.toString() }).toEqual({ code: 0, stderr: "" });
		expect(await Bun.file(target).text()).toBe(COMPATIBLE);
		expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
		expect(await fs.readdir(base)).toEqual(["profiles"]);
	});

	it.skipIf(!process.env.NPI_TEST_PWSH).each([false, true])(
		"independent recovery never restores below the named floor (compatible staged image: %s)",
		async compatible => {
			const manifest = await interruptBelowFloor(compatible);
			const helper = `${target}.recover.ps1`;
			await Bun.write(helper, WINDOWS_RECOVERY_HELPER);
			const child = Bun.spawnSync([process.env.NPI_TEST_PWSH!, "-NoProfile", "-NonInteractive", "-File", helper], {
				cwd: directory,
				env: {
					...process.env,
					HOME: directory,
					USERPROFILE: directory,
					PI_CODING_AGENT_DIR: path.join(directory, "agent"),
				},
			});
			expect(child.exitCode).toBe(compatible ? 0 : 1);
			expect(await Bun.file(manifest).json()).toMatchObject({ version: 2 });
			expect(await Bun.file(`${target}.old`).text()).toBe(ORIGINAL);
			if (compatible) expect(await Bun.file(target).text()).toBe(COMPATIBLE);
			else expect(await Bun.file(target).exists()).toBe(false);
		},
	);

	async function verifyIndependentHelper(step: CrashStep): Promise<void> {
		const helper = `${target}.recover.ps1`;
		const powershell = process.env.NPI_TEST_PWSH!;
		expect(path.isAbsolute(powershell)).toBe(true);
		const child = Bun.spawn([powershell, "-NoProfile", "-NonInteractive", "-File", helper], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = new Response(child.stdout).text();
		const errors = new Response(child.stderr).text();
		expect({ code: await child.exited, stderr: await errors }).toEqual({ code: 0, stderr: "" });
		expect(await output).toContain("Recovered Windows update journal");
		expect(await Bun.file(target).text()).toBe(committedCrash(step) ? BINARY : ORIGINAL);
		expect(await Bun.file(`${target}.previous`).text()).toBe(committedCrash(step) ? ORIGINAL : PREVIOUS);
		expect(await transactions()).toEqual([]);
		expect(await Bun.file(helper).exists()).toBe(true);
	}

	// These initialization snapshots precede the first executable move. The
	// independent script can also repair them when installed by an earlier update.
	// PowerShell 7 on Linux is not Windows PowerShell 5.1 or loader/share proof.
	it.skipIf(!process.env.NPI_TEST_PWSH).each(crashSteps.slice(0, 4))(
		"runs the independent helper against an initialization journal at %s",
		async step => {
			await terminateAt(step);
			await Bun.write(`${target}.recover.ps1`, WINDOWS_RECOVERY_HELPER);
			await verifyIndependentHelper(step);
		},
	);

	async function terminateInstallerAt(step: CrashStep): Promise<void> {
		const { release } = fixture("npi-windows-x64.exe");
		const installer = path.resolve(import.meta.dir, "../src/cli/update-install.ts");
		const scriptPath = path.join(directory, "terminate-installer.test.ts");
		await Bun.write(
			scriptPath,
			`
			import { test, spyOn } from "bun:test";
			import * as fs from "node:fs/promises";
			import * as path from "node:path";
			import { installRelease, withUpdateLock } from ${JSON.stringify(installer)};
			test("terminate the production installer", async () => {
				const target = ${JSON.stringify(target)};
				const step = ${JSON.stringify(step)};
				const release = ${JSON.stringify(release)};
				const binary = ${JSON.stringify(BINARY)};
				const hash = new Bun.CryptoHasher("sha256").update(binary).digest("hex");
				const fetcher = async input => new Response(String(input).endsWith("/SHA256SUMS.txt")
					? hash + "  npi-windows-x64.exe\\n" : binary);
				const terminate = at => { if (step === at) process.kill(process.pid, "SIGKILL"); };
				const rename = fs.rename;
				spyOn(fs, "rename").mockImplementation(async (from, to) => {
					await rename(from, to);
					const source = String(from), destination = String(to);
					if (destination === target + ".new") terminate("new-ready");
					if (source === target && destination === target + ".old") terminate("old-moved");
					if (source === target + ".new" && destination === target) terminate("published");
					if (source === target + ".previous") terminate("previous-saved");
					if (source === target + ".old" && destination.endsWith("/original")) terminate("cleanup-retired");
					if (source === target + ".old" && destination === target) terminate("rollback-current");
					if (path.basename(source).startsWith("restore-") && destination === target + ".previous") terminate("rollback-previous");
					if (destination.endsWith("/manifest.json")) {
						const journal = JSON.parse(await fs.readFile(destination, "utf8"));
						if (journal.phase === "promote") terminate("promote");
						if (journal.phase === "committed") terminate(journal.windows?.detached ? "cleanup-detached" : "committed");
						if (journal.phase === "rolled-back") terminate("rollback-checkpoint");
					}
				});
				const link = fs.link;
				spyOn(fs, "link").mockImplementation(async (from, to) => {
					await link(from, to);
					if (String(from) === target + ".old" && String(to) === target + ".previous") terminate("previous-published");
				});
				await withUpdateLock(target, () => installRelease(release, {
					executablePath: target, fetcher, platform: "win32", arch: "x64",
					onInstalled: async () => {
						terminate("callback");
						if (step.startsWith("rollback-")) throw new Error("force production rollback before termination");
					},
				}));
				throw new Error("Requested termination boundary was not reached: " + step);
			});
		`,
		);
		const child = Bun.spawn([process.execPath, "test", scriptPath], {
			cwd: directory,
			env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, BUN_BE_BUN: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ code, signal: child.signalCode, stdout, stderr }).toMatchObject({ signal: "SIGKILL" });
	}

	// Unlike the projected replay snapshots above, these kill the real installer
	// after its actual syscalls. The helper must have been installed BEFORE death.
	it.skipIf(!process.env.NPI_TEST_PWSH).each(crashSteps.slice(4))(
		"runs the already-installed independent helper after killing the real installer at %s",
		async step => {
			await terminateInstallerAt(step);
			expect(await Bun.file(`${target}.recover.ps1`).exists()).toBe(true);
			if (step === "old-moved") expect(await Bun.file(target).exists()).toBe(false);
			await verifyIndependentHelper(step);
		},
	);

	it("rejects a concurrent updater, releases a failed action, and returns the action result", async () => {
		let secondRan = false;
		await expect(
			withUpdateLock(target, async () => {
				await expect(
					withUpdateLock(target, async () => {
						secondRan = true;
					}),
				).rejects.toThrow("Another updater");
				throw new Error("selection failed");
			}),
		).rejects.toThrow("selection failed");
		expect(secondRan).toBe(false);
		expect(await withUpdateLock(target, async () => 42)).toBe(42);
	});

	it("reclaims only a verifiably dead PID owner, not an incomplete lock", async () => {
		const child = Bun.spawn([process.execPath, "-e", ""], {
			env: { BUN_BE_BUN: "1" },
			stdout: "ignore",
			stderr: "ignore",
		});
		await child.exited;
		const lock = `${target}.update-lock`;
		await fs.mkdir(lock);
		await Bun.write(path.join(lock, `${child.pid}-${crypto.randomUUID()}.owner`), JSON.stringify({ pid: child.pid }));
		expect(await withUpdateLock(target, async () => "reclaimed")).toBe("reclaimed");
		await fs.mkdir(lock);
		await expect(withUpdateLock(target, async () => {})).rejects.toThrow("only after confirming");
		await fs.rmdir(lock);
		expect(await withUpdateLock(target, async () => "released")).toBe("released");
	});
});
