import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import {
	assessDevice,
	buildRamFilter,
	confirmationMatches,
	copySelected,
	FLASH_PHASES,
	type FlashState,
	forceAsciiSymbolPreset,
	missingHostTools,
	nextIncompletePhase,
	partitionPath,
	partitionTypeMatches,
	parseFlashState,
	PORTABLE_AGENT_MANIFEST,
	readFlashState,
	rewriteGrubDefaults,
	rewriteMkinitcpioHooks,
	STICK_PACKAGES,
	stagePayload,
	verifyPayload,
} from "../src/cli/flash-cli";
import { Settings } from "../src/config/settings";
import { resolveSelectedLivePersona } from "../src/live/personas";
import { migrateDefinitions } from "../src/neopi/definition-migration";

const temps: string[] = [];
afterEach(async () => Promise.all(temps.splice(0).map(temp => fs.rm(temp, { recursive: true, force: true }))));

describe("flash device policy", () => {
	const disk = { path: "/dev/sdc", type: "disk", removable: true, sizeBytes: 16e9, model: "USB" };

	test("uses p before partition numbers for digit-ending devices", () => {
		expect(partitionPath("/dev/sdc", 3)).toBe("/dev/sdc3");
		expect(partitionPath("/dev/nvme0n1", 2)).toBe("/dev/nvme0n1p2");
		expect(partitionPath("/dev/loop0", 1)).toBe("/dev/loop0p1");
	});

	test("requires a whole removable disk unless forced", () => {
		expect(assessDevice(disk, false)).toEqual({ ok: true });
		expect(assessDevice({ ...disk, type: "part" }, true).ok).toBe(false);
		expect(assessDevice({ ...disk, removable: false }, false).ok).toBe(false);
		expect(assessDevice({ ...disk, removable: false }, true)).toEqual({ ok: true });
		expect(assessDevice({ ...disk, type: "loop", removable: false }, true)).toEqual({ ok: true });
		expect(assessDevice({ ...disk, unsafeUsers: ["/dev/sdc1 mounted at /mnt"] }, true).ok).toBe(false);
	});

	test("requires the exact canonical device confirmation", () => {
		expect(confirmationMatches("/dev/sdc\n", "/dev/sdc")).toBe(true);
		expect(confirmationMatches("/dev/sdc1", "/dev/sdc")).toBe(false);
	});

	test("matches the GUID text emitted by sgdisk", () => {
		expect(
			partitionTypeMatches("Partition GUID code: 21686148-6449-6E6F-744E-656564454649 (BIOS boot partition)", 1),
		).toBe(true);
		expect(partitionTypeMatches("Partition GUID code: C12A7328-F81F-11D2-BA4B-00A0C93EC93B", 2)).toBe(true);
		expect(partitionTypeMatches("Partition GUID code: CA7D7CCB-63ED-4C53-861C-1742536059CC", 3)).toBe(true);
		expect(partitionTypeMatches("Partition GUID code: C12A7328-F81F-11D2-BA4B-00A0C93EC93B", 1)).toBe(false);
	});

	test("skips special files and dereferences portable symlinks", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "portable-copy-"));
		temps.push(root);
		const source = path.join(root, "source");
		const destination = path.join(root, "destination");
		await fs.mkdir(source);
		await fs.writeFile(path.join(root, "target"), "portable");
		await fs.symlink(path.join(root, "target"), path.join(source, "extension"));
		const fifo = path.join(source, "agent.sock");
		const mkfifo = Bun.spawn(["mkfifo", fifo], { stdout: "ignore", stderr: "pipe" });
		expect(await mkfifo.exited).toBe(0);
		const skipped: string[] = [];
		await copySelected(source, destination, skipped);
		expect(await fs.readFile(path.join(destination, "extension"), "utf8")).toBe("portable");
		expect(skipped.join(" ")).toContain("agent.sock (special file)");
		await expect(fs.access(path.join(destination, "agent.sock"))).rejects.toThrow();
	});
	test("reports missing host tools with owning packages", () => {
		const missing = missingHostTools(tool => (tool === "pacstrap" || tool === "sgdisk" ? null : "/bin/x"));
		expect(missing.map(([tool]) => tool).sort()).toEqual(["pacstrap", "sgdisk"]);
	});
});

describe("boot configuration", () => {
	const hooks = "HOOKS=(base udev microcode modconf keyboard keymap consolefont block encrypt filesystems npi_ram)";

	test("replaces systemd initramfs hooks with the pinned udev encrypt set", () => {
		const output = rewriteMkinitcpioHooks("MODULES=()\nHOOKS=(base systemd autodetect block filesystems)\n");
		expect(output).toContain(hooks);
		expect(output).not.toContain("systemd");
		expect(rewriteMkinitcpioHooks(output)).toBe(output);
	});

	test("writes the exact cryptdevice command line", () => {
		const output = rewriteGrubDefaults('GRUB_CMDLINE_LINUX=""\n', "abcd");
		expect(output).toContain('GRUB_CMDLINE_LINUX="cryptdevice=UUID=abcd:omproot root=/dev/mapper/omproot rw"');
	});

	test("carries boot, field, database, and P2V packages", () => {
		for (const pkg of [
			"grub",
			"networkmanager",
			"usbmuxd",
			"terminus-font",
			"opus",
			"sqlite",
			"python",
			"neovim",
			"tmux",
			"arch-install-scripts",
			"squashfs-tools",
			"qemu-img",
		]) {
			expect(STICK_PACKAGES).toContain(pkg);
		}
	});
});

describe("resumable phases", () => {
	test("selects the first incomplete phase and never repeats completed phases", () => {
		expect(nextIncompletePhase([])).toBe("partitioned");
		expect(nextIncompletePhase(["partitioned", "formatted"])).toBe("base-installed");
		expect(nextIncompletePhase(FLASH_PHASES)).toBeNull();
	});

	test("accepts only a prefix of the declared phase order", () => {
		const base = {
			schemaVersion: 2,
			devicePath: "/dev/sdc",
			diskModel: "USB",
			diskSizeBytes: 16e9,
			espUuid: "esp",
			luksUuid: "luks",
			username: "shayna",
			portableVersion: "18.1.2",
			binarySha256: "a".repeat(64),
			nativeSha256: "b".repeat(64),
			completedPhases: ["partitioned", "formatted"],
			warnings: [],
			updatedAt: "2026-09-02T00:00:00.000Z",
		};
		expect(parseFlashState(base).completedPhases).toEqual(["partitioned", "formatted"]);
		expect(() => parseFlashState({ ...base, completedPhases: ["partitioned", "base-installed"] })).toThrow(
			"Invalid NeoPi flash state schema",
		);
		const beforeImages = FLASH_PHASES.slice(0, -2);
		expect(() => parseFlashState({ ...base, completedPhases: [...beforeImages, "complete"] })).toThrow(
			"Invalid NeoPi flash state schema",
		);
		expect(parseFlashState({ ...base, completedPhases: FLASH_PHASES }).completedPhases).toEqual([...FLASH_PHASES]);
	});

	test("reads legacy state without mutating it and refuses ambiguous or corrupt state", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "flash-state-"));
		temps.push(root);
		const legacy = path.join(root, "omomp-flash-state.json");
		const current = path.join(root, "npi-flash-state.json");
		const state: FlashState = {
			schemaVersion: 1,
			devicePath: "/dev/sdc",
			diskModel: "USB",
			diskSizeBytes: 16e9,
			espUuid: "esp",
			luksUuid: "luks",
			username: "shayna",
			portableVersion: "18.1.2",
			binarySha256: "a".repeat(64),
			nativeSha256: "b".repeat(64),
			completedPhases: FLASH_PHASES.filter(phase => phase !== "system-images-installed"),
			warnings: [],
			updatedAt: "2026-09-02T00:00:00.000Z",
		};
		const serialized = JSON.stringify(state);
		expect(await readFlashState(root)).toBeNull();
		await fs.writeFile(legacy, serialized);
		expect(await readFlashState(root)).toEqual({ state, path: legacy });
		expect(await fs.readFile(legacy, "utf8")).toBe(serialized);
		await expect(fs.access(current)).rejects.toMatchObject({ code: "ENOENT" });
		await fs.writeFile(current, serialized);
		await expect(readFlashState(root)).rejects.toThrow("refusing ambiguous flash state");
		expect(await fs.readFile(current, "utf8")).toBe(serialized);
		expect(await fs.readFile(legacy, "utf8")).toBe(serialized);
		await fs.unlink(legacy);
		expect(await readFlashState(root)).toEqual({ state, path: current });
		await fs.writeFile(current, "{");
		await expect(readFlashState(root)).rejects.toThrow("Cannot read flash state");
	});
});

describe("portable payload", () => {
	test("seeds synthetic history, credentials and user-level discovery without reading the owner's profile", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "portable-seed-"));
		temps.push(home);
		const agent = path.join(home, ".omp", "agent");
		await fs.mkdir(path.join(agent, "sessions"), { recursive: true });
		await fs.mkdir(path.join(agent, "blobs"));
		await fs.mkdir(path.join(home, ".agents"));
		for (const name of ["agent.db", "history.db"]) {
			const db = new Database(path.join(agent, name));
			db.exec("CREATE TABLE state (value TEXT); INSERT INTO state VALUES ('synthetic-only')");
			db.close();
		}
		await Bun.write(path.join(agent, "sessions", "session.jsonl"), '{"synthetic":true}\n');
		await Bun.write(path.join(agent, "blobs", "attachment"), "synthetic-attachment");
		await Bun.write(path.join(home, ".omp", "auth-broker.token"), "synthetic-token");
		await Bun.write(path.join(home, ".agents", "AGENTS.md"), "Synthetic fixture context.");
		const payload = await stagePayload({ name: "fixture", home });
		temps.push(payload.root);
		const seeded = path.join(payload.root, "home");
		expect(await Bun.file(path.join(seeded, ".omp", "agent", "sessions", "session.jsonl")).text()).toBe(
			'{"synthetic":true}\n',
		);
		expect(await Bun.file(path.join(seeded, ".omp", "agent", "blobs", "attachment")).text()).toBe(
			"synthetic-attachment",
		);
		expect(await Bun.file(path.join(seeded, ".omp", "auth-broker.token")).text()).toBe("synthetic-token");
		expect(await Bun.file(path.join(seeded, ".agents", "AGENTS.md")).text()).toBe("Synthetic fixture context.");
		for (const name of ["agent.db", "history.db"]) {
			const db = new Database(path.join(seeded, ".omp", "agent", name), { readonly: true });
			try {
				expect(db.query("SELECT value FROM state").get()).toEqual({ value: "synthetic-only" });
			} finally {
				db.close();
			}
		}
		expect(await verifyPayload(seeded, payload.entries)).toEqual([]);
	});

	test("seeds both pending Live inputs but never replays already imported stores", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "portable-live-"));
		temps.push(home);
		const agent = path.join(home, ".omp", "agent");
		await fs.mkdir(agent, { recursive: true });
		const db = new Database(path.join(agent, "agent.db"));
		db.exec("CREATE TABLE fixture (value TEXT)");
		db.close();
		const config = "live:\n  persona: voice\n";
		await Bun.write(path.join(agent, "config.yml"), config);
		for (const [prefix, name] of [
			["neopi", "voice"],
			["omomp", "other"],
		]) {
			await Bun.write(
				path.join(agent, `${prefix}-live-personas.json`),
				JSON.stringify({
					schemaVersion: 1,
					personas: { [name]: { instructions: name } },
				}),
			);
		}
		const payload = await stagePayload({ name: "fixture", home });
		temps.push(payload.root);
		const cwd = path.join(payload.root, "home");
		const agentDir = path.join(cwd, ".omp", "agent");
		const settings = await Settings.loadIsolated({ cwd, agentDir });
		await migrateDefinitions(settings, cwd);
		expect(resolveSelectedLivePersona(await Settings.loadReadOnly({ cwd, agentDir }))).toMatchObject({
			active: "voice",
			state: { personas: { voice: { instructions: "voice" }, other: { instructions: "other" } } },
		});
		expect(await Bun.file(path.join(agent, "config.yml")).text()).toBe(config);
		const journal = path.join(agent, "definition-migration.json");
		expect(await Bun.file(journal).exists()).toBe(false);
		await Bun.write(journal, JSON.stringify({ done: ["User live personas"] }));
		const migrated = await stagePayload({ name: "fixture", home });
		temps.push(migrated.root);
		expect(migrated.entries.some(entry => entry.path.endsWith("-live-personas.json"))).toBe(false);
		expect(migrated.entries.some(entry => entry.path.endsWith("definition-migration.json"))).toBe(false);
	});

	test("uses one manifest for seed and RAM scopes", () => {
		const names = PORTABLE_AGENT_MANIFEST.map(entry => `${entry.root}/${entry.source}`);
		for (const required of [
			"agent/agent.db",
			"agent/secret-placeholder.key",
			"agent/models.yml",
			"agent/neopi-persona.json",
			"agent/neopi-loadout.json",
			"agent/sessions",
			"agent/blobs",
			"omp/install-id",
			"omp/security",
			"omp/ssh.json",
		]) {
			expect(names).toContain(required);
		}
	});

	test("RAM filter includes session jsonl and blobs while excluding databases", () => {
		const filter = buildRamFilter();
		expect(filter).toContain("+ /sessions/***");
		expect(filter).toContain("+ /blobs/***");
		expect(filter).not.toContain("+ /agent.db");
		expect(filter).toContain("- /*.db");
		expect(filter).toContain("- /*.db-wal");
		expect(filter).toContain("- /*.db-shm");
		expect(filter.indexOf("- /*.db")).toBeLessThan(filter.indexOf("+ /sessions/***"));
		expect(filter.trimEnd().endsWith("- /***")).toBe(true);
	});

	test("forces only the top-level symbol preset", () => {
		expect(forceAsciiSymbolPreset("setupVersion: 2\nsymbolPreset: nerd\n")).toBe(
			"setupVersion: 2\nsymbolPreset: ascii\n",
		);
		expect(forceAsciiSymbolPreset("setupVersion: 2")).toBe("setupVersion: 2\nsymbolPreset: ascii\n");
	});

	test("detects missing and changed staged payload files", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "payload-verify-"));
		temps.push(root);
		await fs.writeFile(path.join(root, "one"), "value");
		await fs.chmod(path.join(root, "one"), 0o600);
		const good = "cd42404d52ad55ccfa9aca4adc828aa5800ad9d385a0671fbcbf724118320619";
		expect(await verifyPayload(root, [{ path: "one", type: "file", mode: 0o600, sha256: good }])).toEqual([]);
		await fs.chmod(path.join(root, "one"), 0o644);
		expect(
			(await verifyPayload(root, [{ path: "one", type: "file", mode: 0o600, sha256: good }])).join(" "),
		).toContain("mode mismatch");
		expect(await verifyPayload(root, [{ path: "missing", type: "file", mode: 0o600, sha256: good }])).toHaveLength(1);
	});
});
