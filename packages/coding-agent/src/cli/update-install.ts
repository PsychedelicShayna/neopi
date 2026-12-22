// Recovery route: use only Bun, built-ins and native-free profile paths;
// importing the ordinary settings graph here would initialize the app.
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getBaseConfigRoot } from "@oh-my-pi/pi-utils/dirs";
import { DEFINITION_LAYOUT, definitionLayoutFloor } from "./definition-layout";
import { WINDOWS_RECOVERY_HELPER } from "./update-recovery-helper";

export interface ReleaseAsset {
	name: string;
	browser_download_url: string;
	size: number;
}

export interface InstallRelease {
	tag_name: string;
	assets: ReleaseAsset[];
}

interface InstalledRelease {
	previousPath: string;
	sha256: string;
}

interface InstallOptions {
	agentDir?: string;
	baseConfigRoot?: string;
	executablePath?: string;
	fetcher?: typeof fetch;
	platform?: NodeJS.Platform;
	arch?: string;
	libc?: "glibc" | "musl";
	onInstalled?: (result: InstalledRelease) => Promise<void>;
}

interface Transaction {
	// v2 fences older standalone helpers that cannot enforce the layout floor.
	version: 1 | 2;
	target: string;
	platform: NodeJS.Platform;
	phase: "staging" | "replace" | "promote" | "committed" | "rolled-back" | "retained";
	hadPrevious: boolean;
	// Probed while the original was installed. Never execute a journal image.
	layout?: {
		agentDir: string;
		baseConfigRoot?: string;
		originalSha256: string;
		originalSupport: number;
		installed?: { sha256: string; support: number };
	};
	windows?: { sha256: string; originalSha256: string; previousSha256?: string; detached?: boolean };
}

const ASSETS: Readonly<Record<string, string>> = {
	"darwin-x64": "npi-darwin-x64",
	"darwin-arm64": "npi-darwin-arm64",
	"linux-x64-glibc": "npi-linux-x64",
	"linux-arm64-glibc": "npi-linux-arm64",
	"linux-x64-musl": "npi-linux-musl-x64",
	"linux-arm64-musl": "npi-linux-musl-arm64",
	"win32-x64": "npi-windows-x64.exe",
	"win32-arm64": "npi-windows-arm64.exe",
};
const MAX_CHECKSUM_BYTES = 1024 * 1024;
const PROBE_TIMEOUT_MS = 15_000;

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

async function regularFile(file: string): Promise<Stats | undefined> {
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Updater refuses non-regular file: ${file}`);
		return stat;
	} catch (error) {
		if (hasCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

async function canonicalTarget(requested: string): Promise<string> {
	if (!path.isAbsolute(requested)) throw new Error("Updater requires an absolute executable path");
	// Resolve directory aliases, never a final-component symlink that an installer
	// could redirect to a different executable between checking and publishing.
	const target = path.join(await fs.realpath(path.dirname(requested)), path.basename(requested));
	await regularFile(target);
	return target;
}

function sameFile(before: Stats, after: Stats | undefined): boolean {
	return (
		after !== undefined &&
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.size === after.size &&
		before.mtimeMs === after.mtimeMs
	);
}

async function nativeLibc(): Promise<"glibc" | "musl"> {
	// Bun implements process.report itself; no pi-natives loader or libc dlopen is
	// needed. Do not assume that an absent glibc field means musl.
	const report: unknown = process.report?.getReport();
	if (report && typeof report === "object") {
		if (
			"header" in report &&
			report.header &&
			typeof report.header === "object" &&
			"glibcVersionRuntime" in report.header &&
			typeof report.header.glibcVersionRuntime === "string" &&
			report.header.glibcVersionRuntime.length > 0
		)
			return "glibc";
		if (
			"sharedObjects" in report &&
			Array.isArray(report.sharedObjects) &&
			report.sharedObjects.some(item => typeof item === "string" && /(?:ld-musl-|libc\.musl-)/.test(item))
		)
			return "musl";
	}
	// Some Bun reports omit both fields. The kernel's own mapped-loader list is
	// preferable to spawning ldd (which can inspect/execute an unrelated binary).
	const maps = await Bun.file("/proc/self/maps").text();
	if (/(?:ld-musl-|libc\.musl-)/.test(maps)) return "musl";
	if (/(?:ld-linux[^/\s]*\.so|\/libc\.so\.6)/.test(maps)) return "glibc";
	throw new Error("Cannot determine this executable's libc; refusing to guess a Linux release asset");
}

async function platformAsset(options: InstallOptions): Promise<string> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	if (!["linux", "darwin", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
		throw new Error(`Unsupported NeoPi update target: ${platform}-${arch}`);
	}
	const key =
		platform === "linux" ? `${platform}-${arch}-${options.libc ?? (await nativeLibc())}` : `${platform}-${arch}`;
	const name = ASSETS[key];
	if (!name) throw new Error(`Unsupported NeoPi update target: ${key}`);
	return name;
}

function releaseAsset(release: InstallRelease, name: string): ReleaseAsset {
	const matches = release.assets.filter(asset => asset.name === name);
	if (matches.length !== 1) throw new Error(`Release must contain exactly one ${name} asset`);
	const asset = matches[0]!;
	if (!Number.isSafeInteger(asset.size) || asset.size <= 0) throw new Error(`Invalid release asset size: ${name}`);
	const url = new URL(asset.browser_download_url);
	const parts = url.pathname
		.split("/")
		.slice(1)
		.map(part => decodeURIComponent(part));
	if (
		url.protocol !== "https:" ||
		url.hostname !== "github.com" ||
		url.port ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		parts.length !== 6 ||
		parts[0]?.toLowerCase() !== "psychedelicshayna" ||
		parts[1]?.toLowerCase() !== "neopi" ||
		parts[2] !== "releases" ||
		parts[3] !== "download" ||
		parts[4] !== release.tag_name ||
		parts[5] !== name
	) {
		throw new Error(`Refusing non-NeoPi GitHub release asset URL: ${name}`);
	}
	return asset;
}

async function fetchAsset(asset: ReleaseAsset, fetcher: typeof fetch): Promise<Response> {
	const response = await fetcher(asset.browser_download_url, { signal: AbortSignal.timeout(120_000) });
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new Error(`Downloading ${asset.name} failed: HTTP ${response.status}`);
	}
	return response;
}

async function boundedText(stream: ReadableStream<Uint8Array>, limit: number): Promise<{ text: string; size: number }> {
	let size = 0;
	let text = "";
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		size += chunk.byteLength;
		if (size > limit) throw new Error(`Updater response exceeds ${limit} bytes`);
		text += decoder.decode(chunk, { stream: true });
	}
	return { text: text + decoder.decode(), size };
}

async function expectedHash(release: InstallRelease, binaryName: string, fetcher: typeof fetch): Promise<string> {
	const sums = releaseAsset(release, "SHA256SUMS.txt");
	if (sums.size > MAX_CHECKSUM_BYTES) throw new Error("Release checksum manifest is too large");
	const response = await fetchAsset(sums, fetcher);
	const { text, size } = await boundedText(response.body!, sums.size);
	if (size !== sums.size) throw new Error("Release checksum manifest size does not match release metadata");
	const matches: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line) continue;
		const match = /^([a-fA-F0-9]{64}) [ *]([^/\\\0]+)$/.exec(line);
		if (!match) throw new Error("Malformed SHA256SUMS.txt row");
		if (match[2] === binaryName) matches.push(match[1]!.toLowerCase());
	}
	if (matches.length !== 1) throw new Error(`SHA256SUMS.txt must contain exactly one row for ${binaryName}`);
	return matches[0]!;
}

async function downloadBinary(
	asset: ReleaseAsset,
	destination: string,
	sha256: string,
	fetcher: typeof fetch,
): Promise<void> {
	const file = await fs.open(destination, "wx", 0o700);
	try {
		const response = await fetchAsset(asset, fetcher);
		const hasher = new Bun.CryptoHasher("sha256");
		let size = 0;
		// This loop is intentional: hash and bound each network chunk while writing
		// it, without buffering a several-hundred-MB executable in memory.
		for await (const chunk of response.body!) {
			size += chunk.byteLength;
			if (size > asset.size) throw new Error(`Downloaded ${asset.name} exceeds its release asset size`);
			hasher.update(chunk);
			let offset = 0;
			while (offset < chunk.byteLength) {
				const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
				if (bytesWritten === 0) throw new Error(`Unable to finish writing ${asset.name}`);
				offset += bytesWritten;
			}
		}
		if (size !== asset.size) throw new Error(`Downloaded ${asset.name} size does not match release metadata`);
		if (hasher.digest("hex") !== sha256) throw new Error(`SHA256 mismatch for ${asset.name}`);
		await file.sync();
	} finally {
		await file.close();
	}
}

function baseVersion(value: string): string | undefined {
	return /^(?:npi[ /])?v?(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.+-]+)?$/.exec(value.trim())?.[1];
}

async function probe(executable: string, flag: string, home: string): Promise<string> {
	const child = Bun.spawn([executable, flag], {
		cwd: home,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		// Deliberately do not inherit profiles, runtime injection, or user config.
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			WINDIR: process.env.WINDIR,
			HOME: home,
			USERPROFILE: home,
			APPDATA: home,
			LOCALAPPDATA: home,
			TMP: home,
			TEMP: home,
			TMPDIR: home,
			XDG_CONFIG_HOME: home,
			XDG_CACHE_HOME: home,
			XDG_DATA_HOME: home,
			XDG_STATE_HOME: home,
			PI_CONFIG_DIR: ".omp",
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
			NO_COLOR: "1",
		},
	});
	// A descendant can retain stdout even after the candidate exits.
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => timeout.reject(new Error(`NeoPi ${flag} startup check timed out`)), PROBE_TIMEOUT_MS);
	try {
		const [exitCode, output] = await Promise.race([
			Promise.all([child.exited, boundedText(child.stdout, 4096)]),
			timeout.promise,
		]);
		if (exitCode !== 0) throw new Error(`NeoPi ${flag} startup check failed for ${executable}`);
		return output.text.trim();
	} finally {
		clearTimeout(timer);
		if (child.exitCode === null) child.kill("SIGKILL");
	}
}

async function probeVersion(executable: string, release: InstallRelease, home: string): Promise<void> {
	const expected = baseVersion(release.tag_name);
	if (!expected) throw new Error(`Release tag has no supported version: ${release.tag_name}`);
	if (baseVersion(await probe(executable, "--version", home)) !== expected)
		throw new Error(`NeoPi --version startup check failed for ${executable}`);
}

async function highestLayoutFloor(agentDir: string, baseConfigRoot?: string): Promise<number> {
	// Profiles share the executable, even when rollback is invoked from a fresh profile.
	const agents = new Set([agentDir]);
	if (baseConfigRoot) {
		agents.add(path.join(baseConfigRoot, "agent"));
		const profiles = path.join(baseConfigRoot, "profiles");
		const entries = await fs.readdir(profiles, { withFileTypes: true }).catch(error => {
			if (hasCode(error, "ENOENT")) return [];
			throw error;
		});
		for (const entry of entries) {
			if (entry.isDirectory() || entry.isSymbolicLink()) agents.add(path.join(profiles, entry.name, "agent"));
		}
	}
	let floor = 0;
	for (const dir of agents) floor = Math.max(floor, await definitionLayoutFloor(dir));
	return floor;
}

async function layoutSupport(executable: string, home: string): Promise<number> {
	const support = await probe(executable, "--definition-layout-version", home).catch(() => "");
	return /^[1-9]\d*$/.test(support) && Number.isSafeInteger(Number(support)) ? Number(support) : 0;
}

export async function checkDefinitionLayout(
	executable: string,
	agentDir: string,
	home: string,
	baseConfigRoot?: string,
): Promise<number> {
	const floor = await highestLayoutFloor(agentDir, baseConfigRoot);
	// Record the checked reader even at floor zero: another channel can
	// publish a floor between replacement and interrupted-update replay.
	const support = await layoutSupport(executable, home);
	if (support < floor)
		throw new Error(
			`Refusing update or rollback: a profile requires definition layout ${floor}. Choose a newer NeoPi build; the existing binary was not replaced.`,
		);
	return support;
}

async function saveTransaction(directory: string, transaction: Transaction): Promise<void> {
	const temporary = path.join(directory, "manifest.tmp");
	const file = await fs.open(temporary, "w", 0o600);
	try {
		await file.writeFile(JSON.stringify(transaction));
		await file.sync();
	} finally {
		await file.close();
	}
	await fs.rename(temporary, path.join(directory, "manifest.json"));
}

async function fileHash(file: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

async function verifiedImage(file: string, sha256: string): Promise<boolean> {
	return (await regularFile(file)) !== undefined && (await fileHash(file)) === sha256;
}

async function cleanupWindowsTransaction(directory: string, transaction: Transaction): Promise<void> {
	if (transaction.phase === "rolled-back" || transaction.windows!.detached) {
		await cleanupTransaction(directory);
		return;
	}
	// Free the stable name even when Windows still maps this old image. The
	// cleanup journal owns the retired file until a later launch can delete it.
	const old = `${transaction.target}.old`;
	const retired = path.join(directory, "original");
	if (!(await regularFile(retired)) && (await regularFile(old))) {
		if (!(await verifiedImage(old, transaction.windows!.originalSha256)))
			throw new Error(`Recovery image changed; retain ${old}`);
		await fs.rename(old, retired);
	}
	// Older cleanup journals must never touch a later swap's stable names.
	const detached = { ...transaction, windows: { ...transaction.windows!, detached: true } };
	await saveTransaction(directory, detached);
	transaction.windows = detached.windows;
	await cleanupTransaction(directory);
}

async function restoreWindowsTransaction(directory: string, transaction: Transaction): Promise<string | undefined> {
	const windows = transaction.windows!;
	const target = transaction.target;
	const old = `${target}.old`;
	if (transaction.phase === "staging") {
		await cleanupTransaction(directory);
		return;
	}
	if (transaction.phase === "committed" || transaction.phase === "rolled-back") {
		try {
			await cleanupWindowsTransaction(directory, transaction);
		} catch {}
		return;
	}
	if (await verifiedImage(old, windows.originalSha256)) {
		const decision = await guardRestoration(directory, transaction, old);
		if (typeof decision === "string") return decision;
		await using _guard = decision;
		if (await regularFile(target)) {
			if (!(await verifiedImage(target, windows.sha256)) && !(await verifiedImage(target, windows.originalSha256)))
				throw new Error(`Refusing to replace changed executable: ${target}`);
			await fs.rename(target, path.join(directory, `discard-${crypto.randomUUID()}`));
		}
		// Replay restores the stable old generation without consuming a copy.
		await fs.rename(old, target);
	} else if ((await regularFile(old)) || !(await verifiedImage(target, windows.originalSha256))) {
		throw new Error(`No verified original executable; retain recovery files at ${directory}`);
	}
	const previous = `${target}.previous`;
	const saved = path.join(directory, "previous");
	if (await regularFile(saved)) {
		if (!windows.previousSha256 || !(await verifiedImage(saved, windows.previousSha256)))
			throw new Error(`Previous recovery image changed; retain ${directory}`);
		if (await regularFile(previous))
			await fs.rename(previous, path.join(directory, `discard-${crypto.randomUUID()}`));
		// Copy/link rather than consume the recovery image: replay remains
		// safe if journal persistence fails immediately after restoration.
		await publishRecovery(saved, previous, directory, "win32");
	} else if (!transaction.hadPrevious && (await regularFile(previous))) {
		if (!(await verifiedImage(previous, windows.originalSha256)))
			throw new Error(`Previous image changed; retain ${previous}`);
		await fs.rename(previous, path.join(directory, `discard-${crypto.randomUUID()}`));
	}
	const staged = `${target}.new`;
	if (await regularFile(staged)) {
		if (!(await verifiedImage(staged, windows.sha256)))
			throw new Error(`Unverified staged image; retain ${staged} and ${directory}`);
		await fs.rename(staged, path.join(directory, "staged-leftover"));
	}
	await saveTransaction(directory, { ...transaction, phase: "rolled-back" });
	transaction.phase = "rolled-back";
	await cleanupWindowsTransaction(directory, transaction);
}

async function cleanupTransaction(directory: string): Promise<void> {
	try {
		// Keep the cleanup-only journal until every possibly mapped executable is
		// gone. Recursive rm can delete the manifest first, then fail on Windows.
		for (const entry of await fs.readdir(directory)) {
			if (entry !== "manifest.json") await fs.rm(path.join(directory, entry), { recursive: true, force: true });
		}
		await fs.rm(path.join(directory, "manifest.json"), { force: true });
		await fs.rmdir(directory);
	} catch {
		// Cleanup is best-effort, never an installation failure after committing.
		// Windows may still map an old executable; retry on the next update.
	}
}

async function linkRecovery(source: string, destination: string): Promise<void> {
	try {
		await fs.link(source, destination);
	} catch (error) {
		if (!["EXDEV", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"].some(code => hasCode(error, code))) throw error;
		// Hard links are unavailable on some Windows/removable filesystems. Only
		// then pay for a copy; never overwrite an existing recovery image.
		await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
	}
}

async function publishRecovery(
	source: string,
	target: string,
	directory: string,
	platform: NodeJS.Platform,
	transaction?: Transaction,
): Promise<string | undefined> {
	const pending = path.join(directory, `restore-${crypto.randomUUID()}`);
	await linkRecovery(source, pending);
	try {
		const decision = transaction && (await guardRestoration(directory, transaction, pending));
		if (typeof decision === "string") return decision;
		await using _guard = decision;
		if (platform === "win32" && (await regularFile(target))) {
			await fs.rename(target, path.join(directory, `discard-${crypto.randomUUID()}`));
		}
		await fs.rename(pending, target);
	} catch (error) {
		// A refused replay must not accumulate a full copy on every retry.
		await fs.rm(pending, { force: true });
		throw error;
	}
}

/** A verified, compatible release may keep running when the rollback image
 * is too old. Keep all evidence outside the replay namespace and free the
 * stable Windows slot for forward updates. The retained checkpoint makes a
 * crash between detaching .old and moving the directory replayable. */
async function retainInstalled(directory: string, transaction: Transaction, floor: number): Promise<string> {
	const { target, layout, windows } = transaction;
	const installed = layout?.installed;
	// A crash between the Windows renames may leave no installed image. Only
	// the verified staged generation may fill that hole, never a changed file.
	if (
		windows &&
		installed &&
		installed.support >= floor &&
		installed.sha256 === windows.sha256 &&
		!(await regularFile(target)) &&
		(await verifiedImage(`${target}.new`, windows.sha256))
	) {
		await fs.rename(`${target}.new`, target);
	}
	if (
		!installed ||
		installed.support < floor ||
		(windows && windows.sha256 !== installed.sha256) ||
		!(await verifiedImage(target, installed.sha256))
	)
		throw new Error(
			`Refusing recovery: a profile requires definition layout ${floor}. No verified compatible installed image; retain ${directory}.`,
		);
	if (transaction.phase !== "retained") {
		await saveTransaction(directory, { ...transaction, version: 2, phase: "retained" });
		transaction.phase = "retained";
	}
	if (windows) {
		const retired = path.join(directory, "original");
		if (!(await regularFile(retired))) {
			const old = `${target}.old`;
			if (!(await verifiedImage(old, windows.originalSha256)))
				throw new Error(`Unverified recovery image; retain ${directory}`);
			await fs.rename(old, retired);
		} else if (!(await verifiedImage(retired, windows.originalSha256))) {
			throw new Error(`Changed recovery image; retain ${directory}`);
		}
	}
	const retained = `${target}.retained-update-${crypto.randomUUID()}`;
	await fs.rename(directory, retained);
	return retained;
}

// Replay may run under a different profile or home than the writer. Hold
// both namespaces through the rename, including external agent overrides.
async function claimRecoveryLayout(layout: Transaction["layout"]) {
	const agentDir = getAgentDir();
	const baseConfigRoot = getBaseConfigRoot();
	const guard = await claimLayoutRoots(agentDir, baseConfigRoot, layout);
	try {
		let floor = await highestLayoutFloor(agentDir, baseConfigRoot);
		if (layout && (layout.agentDir !== agentDir || layout.baseConfigRoot !== baseConfigRoot))
			floor = Math.max(floor, await highestLayoutFloor(layout.agentDir, layout.baseConfigRoot));
		return { agentDir, baseConfigRoot, floor, ...guard };
	} catch (error) {
		await guard[Symbol.asyncDispose]();
		throw error;
	}
}

async function guardRestoration(
	directory: string,
	transaction: Transaction,
	image: string,
): Promise<AsyncDisposable | string> {
	const layout = transaction.layout;
	const verified = layout && (await verifiedImage(image, layout.originalSha256));
	const guard = await claimRecoveryLayout(layout);
	try {
		const { floor } = guard;
		if (floor && (!verified || layout.originalSupport < floor)) {
			// A pre-layout Windows writer knew the replacement SHA but not its
			// reader level. Only the running compiled replacement can attest to
			// that capability; never probe a path supplied by the journal.
			const { windows, target } = transaction;
			if (
				!layout &&
				windows &&
				/(?:\$bunfs|~BUN|%7EBUN)/.test(Bun.main) &&
				target === (await canonicalTarget(process.execPath)) &&
				(await verifiedImage(target, windows.sha256))
			) {
				transaction.layout = {
					agentDir: guard.agentDir,
					baseConfigRoot: guard.baseConfigRoot,
					originalSupport: 0,
					originalSha256: windows.originalSha256,
					installed: { sha256: windows.sha256, support: DEFINITION_LAYOUT },
				};
			}
			// Fence legacy helpers before refusing even when the target is missing.
			if (transaction.version === 1) {
				await saveTransaction(directory, { ...transaction, version: 2 });
				transaction.version = 2;
			}
			if (!transaction.windows) await fs.unlink(image); // disposable restore link/copy, never the original
			const retained = await retainInstalled(directory, transaction, floor);
			await guard[Symbol.asyncDispose]();
			return retained;
		}
		return guard;
	} catch (error) {
		await guard[Symbol.asyncDispose]();
		throw error;
	}
}

async function restoreTransaction(directory: string, transaction: Transaction): Promise<string | undefined> {
	if (transaction.phase === "retained") {
		const layout = transaction.layout;
		if (!layout) throw new Error(`Missing retained image identity; retain ${directory}`);
		await using guard = await claimRecoveryLayout(layout);
		return await retainInstalled(directory, transaction, guard.floor);
	}
	if (transaction.windows) return restoreWindowsTransaction(directory, transaction);
	const target = transaction.target;
	const original = path.join(directory, "original");
	const previous = `${target}.previous`;
	const savedPrevious = path.join(directory, "previous");
	if (transaction.phase === "staging" || transaction.phase === "committed") {
		await cleanupTransaction(directory);
		return;
	}
	if (await regularFile(original)) {
		// Recovery originals remain immutable until restoration AND its journal
		// update succeed. A second interruption can replay these steps safely.
		const retained = await publishRecovery(original, target, directory, transaction.platform, transaction);
		if (retained) return retained;
	} else if (transaction.phase === "promote" || !(await regularFile(target))) {
		throw new Error(`Interrupted update has no executable to restore; retain recovery directory ${directory}`);
	}
	if (await regularFile(savedPrevious)) {
		await publishRecovery(savedPrevious, previous, directory, transaction.platform);
	} else if (!transaction.hadPrevious && (await regularFile(previous))) {
		await fs.rename(previous, path.join(directory, `discard-${crypto.randomUUID()}`));
	}
	// Persist a cleanup-only state before deleting anything. A partial rm must
	// never cause a later invocation to mistake an older .previous for current.
	await saveTransaction(directory, { ...transaction, phase: "staging" });
	transaction.phase = "staging";
	await cleanupTransaction(directory);
}

async function readJournal(directory: string): Promise<Transaction | undefined> {
	const manifest = path.join(directory, "manifest.json");
	if (!(await regularFile(manifest))) {
		// Initial manifest creation precedes all downloads and executable moves.
		const files = await fs.readdir(directory);
		if (files.some(file => file !== "manifest.tmp"))
			throw new Error(`Missing updater recovery manifest; retain ${directory}`);
		return undefined;
	}
	let transaction: unknown;
	try {
		transaction = await Bun.file(manifest).json();
	} catch (cause) {
		throw new Error(`Cannot read updater recovery manifest: ${manifest}`, { cause });
	}
	if (
		!transaction ||
		typeof transaction !== "object" ||
		!("version" in transaction) ||
		(transaction.version !== 1 && transaction.version !== 2) ||
		!("phase" in transaction) ||
		!["staging", "replace", "promote", "committed", "rolled-back", "retained"].includes(String(transaction.phase)) ||
		!("platform" in transaction) ||
		!["linux", "darwin", "win32"].includes(String(transaction.platform))
	)
		throw new Error(`Invalid updater recovery manifest; retain ${directory}`);
	return transaction as Transaction;
}

async function recoverTransactions(target: string): Promise<string[]> {
	const messages: string[] = [];
	const parent = path.dirname(target);
	const prefix = `${path.basename(target)}.update-transaction-`;
	for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
		if (!entry.name.startsWith(prefix)) continue;
		const directory = path.join(parent, entry.name);
		if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Unsafe updater recovery path: ${directory}`);
		const transaction = await readJournal(directory);
		if (!transaction) {
			await cleanupTransaction(directory);
			messages.push(`Recovered interrupted update initialization at ${target}.`);
			continue;
		}
		if (transaction.target !== target || typeof transaction.hadPrevious !== "boolean") {
			throw new Error(`Invalid updater recovery manifest; retain ${directory}`);
		}
		const layout = transaction.layout;
		if (
			layout !== undefined &&
			(!layout ||
				typeof layout.agentDir !== "string" ||
				!path.isAbsolute(layout.agentDir) ||
				(layout.baseConfigRoot !== undefined &&
					(typeof layout.baseConfigRoot !== "string" || !path.isAbsolute(layout.baseConfigRoot))) ||
				!Number.isSafeInteger(layout.originalSupport) ||
				layout.originalSupport < 0 ||
				(layout.installed !== undefined &&
					(!layout.installed ||
						!Number.isSafeInteger(layout.installed.support) ||
						layout.installed.support < 0 ||
						typeof layout.installed.sha256 !== "string" ||
						!/^[a-f0-9]{64}$/.test(layout.installed.sha256))) ||
				typeof layout.originalSha256 !== "string" ||
				!/^[a-f0-9]{64}$/.test(layout.originalSha256))
		)
			throw new Error(`Invalid definition layout recovery manifest; retain ${directory}`);
		const windows = transaction.windows;
		if (
			windows &&
			(transaction.platform !== "win32" ||
				!/^[a-f0-9]{64}$/.test(windows.sha256) ||
				!/^[a-f0-9]{64}$/.test(windows.originalSha256) ||
				(transaction.hadPrevious && !/^[a-f0-9]{64}$/.test(windows.previousSha256 ?? "")) ||
				(windows.detached !== undefined && typeof windows.detached !== "boolean"))
		)
			throw new Error(`Invalid Windows recovery manifest; retain ${directory}`);
		const interruptedPhase = transaction.phase;
		const retained = await restoreTransaction(directory, transaction);
		if (retained) {
			messages.push(
				`Kept the verified compatible installed image; the previous reader is too old. Recovery files: ${retained}.`,
			);
			continue;
		}
		messages.push(
			`Recovered interrupted update journal (${interruptedPhase}) at ${target}; retained cleanup is retried on later launches.`,
		);
	}
	return messages;
}

// Only a dead PID's unique marker may be removed. A competing reclaimer
// cannot unlink a successor's marker; rmdir cannot remove a populated claim.
async function reclaimDirectory(directory: string, layout: boolean): Promise<boolean> {
	const purpose = layout ? "definition layout" : "updater";
	const stat = await fs.lstat(directory);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe ${purpose} lock: ${directory}`);
	const entries = await fs.readdir(directory);
	if (layout && entries.length === 0) {
		// Older publishers could die between mkdir and recording the owner.
		if (Date.now() - stat.mtimeMs < 30_000) return false;
		await fs.rmdir(directory);
		return true;
	}
	const pid = liveLockOwner(entries, purpose, directory);
	if (pid) {
		if (layout) return false;
		throw new Error(`Another updater operation (PID ${pid}) owns ${directory}; retry after it finishes`);
	}
	await fs.unlink(path.join(directory, entries[0]!));
	await fs.rmdir(directory);
	return true;
}

function liveLockOwner(entries: string[], purpose: string, directory: string): number | undefined {
	const owner = entries.length === 1 ? /^(\d+)-[a-f0-9-]+\.owner$/.exec(entries[0]!) : null;
	if (!owner)
		throw new Error(`Incomplete ${purpose} lock ${directory}; remove it only after confirming no owner is running`);
	const pid = Number(owner[1]);
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid ${purpose} lock owner: ${directory}`);
	try {
		process.kill(pid, 0);
		return pid;
	} catch (error) {
		if (hasCode(error, "EPERM")) return pid;
		if (!hasCode(error, "ESRCH")) throw error;
	}
}

// Publish the already-populated directory in one rename. Contenders can
// never see a new claim without its owner, including after a process crash.
async function claimDirectory(directory: string, deadline?: number): Promise<() => Promise<void>> {
	const layout = deadline !== undefined;
	const staging = await fs.mkdtemp(`${directory}.claim-`);
	const owner = `${process.pid}-${crypto.randomUUID()}.owner`;
	try {
		await fs.writeFile(path.join(staging, owner), JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
		for (let attempt = 0; ; attempt++) {
			if (layout ? performance.now() >= deadline : attempt >= 3)
				throw new Error(
					`Timed out waiting for ${layout ? "definition layout" : "updater"} lock ${directory}; retry after the other operation finishes.`,
				);
			try {
				let free = false;
				try {
					free = await reclaimDirectory(directory, layout);
				} catch (error) {
					if (!hasCode(error, "ENOENT")) throw error;
					free = true;
				}
				if (free) {
					await fs.rename(staging, directory);
					break;
				}
			} catch (error) {
				if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOTEMPTY")) throw error;
			}
			if (layout) await Bun.sleep(25);
		}
	} catch (error) {
		await fs.rm(staging, { recursive: true, force: true });
		throw error;
	}
	return async () => {
		await fs.rename(directory, staging);
		await fs.unlink(path.join(staging, owner));
		await fs.rmdir(staging);
	};
}

/** One namespace for the default and all named profiles, including ones not
 * created yet. An explicit external agent directory also guards its own floor.
 * Only first publication and the final compatibility check/swap participate. */
export async function claimDefinitionLayout(agentDir: string, baseConfigRoot?: string): Promise<AsyncDisposable> {
	return claimLayoutRoots(agentDir, baseConfigRoot);
}

function agentLayoutRoot(agentDir: string): string {
	const agent = path.resolve(agentDir);
	const parent = path.dirname(agent);
	const profiles = path.dirname(parent);
	return path.basename(agent) !== "agent"
		? agent
		: path.basename(profiles) === "profiles"
			? path.dirname(profiles)
			: parent;
}

async function claimLayoutRoots(
	agentDir: string,
	baseConfigRoot?: string,
	recorded?: Transaction["layout"],
): Promise<AsyncDisposable> {
	const directories = new Set([agentLayoutRoot(agentDir), baseConfigRoot]);
	if (recorded) {
		directories.add(agentLayoutRoot(recorded.agentDir));
		directories.add(recorded.baseConfigRoot);
	}
	const roots = new Set<string>();
	for (const dir of directories) {
		if (!dir) continue;
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		roots.add(await fs.realpath(dir));
	}
	const releases: Array<() => Promise<void>> = [];
	const release = async () => {
		await Promise.all(releases.map(unlock => unlock()));
	};
	try {
		const deadline = performance.now() + 1500;
		for (const dir of [...roots].sort()) {
			releases.push(await claimDirectory(path.join(dir, ".definition-layout-lock"), deadline));
		}
		return { [Symbol.asyncDispose]: release };
	} catch (error) {
		await release();
		throw error;
	}
}

// Legacy updaters can hold the executable lock before creating a journal.
// They do not participate in our layout claim, so a later start is not fenced.
// Never walk PATH or follow a journal's target to another directory.
async function checkLegacyUpdates(installed?: string): Promise<void> {
	const local = path.join(os.homedir(), ".local");
	const targets = [
		installed,
		process.execPath,
		process.env.NPI_DEST,
		...[
			path.join(local, "bin"),
			path.join(local, "lib", "npi-nightly"),
			process.env.PI_INSTALL_DIR,
			process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "omp"),
		].flatMap(dir => (dir ? [path.join(dir, "npi"), path.join(dir, "npi.exe")] : [])),
	];
	const locations = new Map<string, Set<string>>();
	for (const target of targets) {
		if (!target || !path.isAbsolute(target)) continue;
		const parent = path.dirname(target);
		const prefixes = locations.get(parent) ?? new Set<string>();
		prefixes.add(path.basename(target).toLowerCase());
		locations.set(parent, prefixes);
	}
	for (const [parent, prefixes] of locations) {
		const entries = await fs.readdir(parent, { withFileTypes: true }).catch(error => {
			if (hasCode(error, "ENOENT")) return [];
			throw error;
		});
		for (const entry of entries) {
			const name = entry.name.toLowerCase();
			const suffix = ".update-lock";
			if (name.endsWith(suffix) && prefixes.has(name.slice(0, -suffix.length))) {
				const lock = path.join(parent, entry.name);
				try {
					if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Unsafe updater lock: ${lock}`);
					if (!liveLockOwner(await fs.readdir(lock), "updater", lock)) continue;
				} catch (error) {
					if (hasCode(error, "ENOENT")) continue;
					throw new Error(`${error} Old builds must not update after migration.`, { cause: error });
				}
				throw new Error(
					`Wait for the updater holding ${lock} before migrating definitions. Old builds must not update after migration.`,
				);
			}
			const separator = name.indexOf(".update-transaction-");
			if (separator < 0 || !prefixes.has(name.slice(0, separator))) continue;
			const directory = path.join(parent, entry.name);
			if (!entry.isDirectory() || entry.isSymbolicLink())
				throw new Error(`Unsafe updater recovery path: ${directory}`);
			const journal = await readJournal(directory);
			if (journal?.version !== 1) continue;
			const windows = journal.platform === "win32";
			if (journal.phase === "replace" || journal.phase === "promote" || (windows && journal.phase === "staging"))
				throw new Error(
					`Resolve the interrupted ${windows ? "Windows " : ""}update before migrating definitions. Run npi update for this installation first. Keep ${directory}. Old builds must not update after migration.`,
				);
		}
	}
}

/** A compiled process may have started just before a floor-zero downgrade.
 * Under the publication guard, probe the image now installed at its path,
 * not the running (possibly unlinked) generation. Source hosts have no image. */
export async function claimDefinitionPublication(
	agentDir: string,
	installed = /(?:\$bunfs|~BUN|%7EBUN)/.test(Bun.main) ? process.execPath : undefined,
	baseConfigRoot = getBaseConfigRoot(),
): Promise<AsyncDisposable> {
	const guard = await claimDefinitionLayout(agentDir, baseConfigRoot);
	try {
		await checkLegacyUpdates(installed);
		if (installed) {
			await using home = await fs.mkdtempDisposable(path.join(os.tmpdir(), "npi-layout-launch-"));
			if ((await layoutSupport(installed, home.path)) < DEFINITION_LAYOUT)
				throw new Error(
					"The installed NeoPi binary changed or cannot read the new definition layout. Update and restart before migrating.",
				);
		}
		return guard;
	} catch (error) {
		await guard[Symbol.asyncDispose]();
		throw error;
	}
}

/** Lightweight recovery entry: target may be missing between Windows renames. */
export async function recoverPendingUpdate(executablePath = process.execPath): Promise<string[]> {
	const target = await canonicalTarget(executablePath);
	const prefix = `${path.basename(target)}.update-transaction-`;
	if (!(await fs.readdir(path.dirname(target))).some(entry => entry.startsWith(prefix))) return [];
	let messages: string[] = [];
	await withUpdateLock(
		target,
		async () => {},
		recovered => {
			messages = recovered;
		},
	);
	return messages;
}

/** The caller keeps release/state selection and persistence inside this lock. */
export async function withUpdateLock<T>(
	executablePath: string,
	action: () => Promise<T>,
	onRecovered?: (messages: string[]) => void,
): Promise<T> {
	const target = await canonicalTarget(executablePath);
	const releaseDirectoryLock = await claimDirectory(`${target}.update-lock`);
	try {
		const recovered = await recoverTransactions(target);
		onRecovered?.(recovered);
		return await action();
	} finally {
		await releaseDirectoryLock();
	}
}

/** Called inside withUpdateLock, including the caller's onInstalled state commit. */
export async function installRelease(release: InstallRelease, options: InstallOptions = {}): Promise<InstalledRelease> {
	const name = await platformAsset(options);
	if (options.executablePath === undefined) {
		// Unlike PI_COMPILED, Bun's embedded path cannot be enabled by a source
		// caller's environment. Do not ever replace the Bun interpreter itself.
		if (!/(?:\$bunfs|~BUN|%7EBUN)/.test(Bun.main))
			throw new Error("Self-update requires a compiled npi executable, not Bun source");
	}
	const target = await canonicalTarget(options.executablePath ?? process.execPath);
	if (options.executablePath === undefined && !/^npi(?:\.exe)?$/i.test(path.basename(target))) {
		throw new Error(`Refusing to self-update an executable not named npi: ${target}`);
	}
	await recoverTransactions(target);
	const originalStat = await regularFile(target);
	if (!originalStat) throw new Error(`Installed executable does not exist: ${target}`);
	const previousPath = `${target}.previous`;
	const previousStat = await regularFile(previousPath);
	const binary = releaseAsset(release, name);
	const fetcher = options.fetcher ?? fetch;
	const sha256 = await expectedHash(release, name, fetcher);
	const directory = await fs.mkdtemp(`${target}.update-transaction-`);
	const transaction: Transaction = {
		// Distinguish layout-aware staging from a legacy writer even during download.
		version: options.agentDir ? 2 : 1,
		target,
		platform: options.platform ?? process.platform,
		phase: "staging",
		hadPrevious: previousStat !== undefined,
		...(options.platform === "win32" || (options.platform === undefined && process.platform === "win32")
			? {
					windows: {
						sha256,
						originalSha256: await fileHash(target),
						...(previousStat ? { previousSha256: await fileHash(previousPath) } : {}),
					},
				}
			: {}),
	};
	try {
		await saveTransaction(directory, transaction);
		if (transaction.windows) {
			// Upgrade only our exact pre-floor helper, never an independent script.
			const helperPath = `${target}.recover.ps1`;
			const existing = await regularFile(helperPath);
			if (!existing || (await Bun.file(helperPath).text()) !== WINDOWS_RECOVERY_HELPER) {
				if (
					existing &&
					(await fileHash(helperPath)) !== "6b646ebfd1c3724a5edfc19aa34e4d4a9bfd88c2a1940ae311656af947e4aa20"
				)
					throw new Error(`Refusing to overwrite independent recovery helper: ${helperPath}`);
				const temporaryHelper = path.join(directory, "recover.ps1");
				const helper = await fs.open(temporaryHelper, "wx", 0o700);
				try {
					await helper.writeFile(WINDOWS_RECOVERY_HELPER);
					await helper.sync();
				} finally {
					await helper.close();
				}
				await fs.rename(temporaryHelper, helperPath);
			}
			for (const file of [`${target}.new`, `${target}.old`]) {
				if (await regularFile(file)) throw new Error(`Unowned Windows update image; retain ${file}`);
			}
		}
		const staged = path.join(directory, transaction.windows ? "staged.exe" : "staged");
		await downloadBinary(binary, staged, sha256, fetcher);
		await fs.chmod(staged, originalStat.mode & 0o777);
		const home = path.join(directory, "home");
		await fs.mkdir(home, { mode: 0o700 });
		await probeVersion(staged, release, home);
		const original = transaction.windows ? `${target}.old` : path.join(directory, "original");
		// Hard-link fallback can copy a whole executable. Stage it before the
		// layout guard; the target identity is checked again before publication.
		if (!transaction.windows) await linkRecovery(target, original);
		if (options.agentDir) {
			transaction.layout = {
				agentDir: path.resolve(options.agentDir),
				baseConfigRoot: options.baseConfigRoot && path.resolve(options.baseConfigRoot),
				originalSha256: transaction.windows?.originalSha256 ?? (await fileHash(original)),
				originalSupport: await layoutSupport(target, home),
			};
		}
		{
			await using _publication = options.agentDir
				? await claimDefinitionLayout(options.agentDir, options.baseConfigRoot)
				: undefined;
			if (transaction.layout) {
				const support = await checkDefinitionLayout(
					staged,
					transaction.layout.agentDir,
					home,
					transaction.layout.baseConfigRoot,
				);
				transaction.layout.installed = { sha256, support };
			}
			if (
				(await canonicalTarget(target)) !== target ||
				!sameFile(originalStat, await regularFile(target)) ||
				(previousStat
					? !sameFile(previousStat, await regularFile(previousPath))
					: (await regularFile(previousPath)) !== undefined)
			) {
				throw new Error("Installed executable or previous image changed during download; refusing replacement");
			}
			await saveTransaction(directory, { ...transaction, phase: "replace" });
			transaction.phase = "replace";
			if (transaction.windows) {
				await fs.rename(staged, `${target}.new`);
				if (!(await verifiedImage(`${target}.new`, sha256))) throw new Error("Staged Windows SHA256 changed");
				await fs.rename(target, original);
				try {
					await fs.rename(`${target}.new`, target);
				} catch (error) {
					// Required immediate rename-back, before general journal replay.
					await fs.rename(original, target);
					throw error;
				}
			} else {
				await fs.rename(staged, target);
			}
		}
		await probeVersion(target, release, home);
		await saveTransaction(directory, { ...transaction, phase: "promote" });
		transaction.phase = "promote";
		if (previousStat) await fs.rename(previousPath, path.join(directory, "previous"));
		await linkRecovery(original, previousPath);
		const result = { previousPath, sha256 };
		await options.onInstalled?.(result);
		await saveTransaction(directory, { ...transaction, phase: "committed" });
		transaction.phase = "committed";
		// Mapped old images keep their cleanup journal, not a failed install.
		if (transaction.windows) {
			try {
				await cleanupWindowsTransaction(directory, transaction);
			} catch {}
		} else await cleanupTransaction(directory);
		return result;
	} catch (error) {
		// The in-memory phase also covers a failed journal write before a move.
		// Never clean up on rollback failure: show the surviving recovery path.
		let retained: string | undefined;
		try {
			retained = await restoreTransaction(directory, transaction);
		} catch (rollbackError) {
			throw new Error(
				`Update failed (${String(error)}); rollback failed (${String(rollbackError)}). Recovery files: ${directory}.`,
				{ cause: error },
			);
		}
		if (retained)
			throw new Error(
				`Update interrupted (${String(error)}). Kept the verified compatible executable; recovery files: ${retained}.`,
				{ cause: error },
			);
		throw error;
	}
}
