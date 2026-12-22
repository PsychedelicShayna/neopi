#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { partitionPath } from "../src/cli/flash-cli";

if (process.getuid?.() !== 0) throw new Error("flash-loop-smoke must run as root");
if (process.env.NPI_FLASH_SMOKE_DISPOSABLE_VM !== "1") {
	throw new Error("This destructive image test requires NPI_FLASH_SMOKE_DISPOSABLE_VM=1 inside a disposable VM");
}
const username = `npi-fixture-${process.pid}`;

const repoRoot = path.resolve(import.meta.dir, "../../..");
const bundle = path.join(repoRoot, "packages/coding-agent/dist/portable");
const binary = path.join(bundle, "npi");
if (!(await Bun.file(binary).exists())) throw new Error("run bun run build:portable first");
const passphrase = process.env.NPI_FLASH_TEST_PASSPHRASE || "npi-loop-smoke";
const work = await fs.mkdtemp(path.join(os.tmpdir(), "npi-flash-loop-"));
const image = path.join(work, "stick.img");
let loop = "";
let mapper = "";
let mountRoot = "";
let userCreated = false;

async function run(argv: string[], stdinData?: string): Promise<string> {
	process.stderr.write(`$ ${argv.join(" ")}\n`);
	const child = Bun.spawn(argv, {
		stdin: stdinData === undefined ? "ignore" : "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	if (stdinData !== undefined) {
		child.stdin?.write(stdinData);
		child.stdin?.end();
	}
	const stdout = await new Response(child.stdout).text();
	const code = await child.exited;
	if (code !== 0) throw new Error(`${argv[0]} exited with ${code}`);
	return stdout.trim();
}

async function requireFile(relative: string): Promise<void> {
	if (!(await Bun.file(path.join(mountRoot, relative)).exists())) throw new Error(`missing target file: ${relative}`);
}

try {
	await run(["systemd-detect-virt", "--vm"]);
	const home = path.join(work, "home");
	await fs.mkdir(path.join(home, ".omp", "agent", "sessions"), { recursive: true });
	const database = new Database(path.join(home, ".omp", "agent", "agent.db"));
	database.exec("CREATE TABLE synthetic_state (value TEXT); INSERT INTO synthetic_state VALUES ('fixture-only')");
	database.close();
	await Bun.write(path.join(home, ".omp", "agent", "sessions", "fixture.jsonl"), '{"synthetic":true}\n');
	await run(["useradd", "--no-create-home", "--home-dir", home, username]);
	userCreated = true;
	await run(["chown", "-R", `${username}:${username}`, home]);
	await run(["truncate", "-s", "16G", image]);
	loop = await run(["losetup", "--find", "--show", "--partscan", image]);
	const common = [binary, "flash", "--force", "--user", username, loop];
	await run(common, `${loop}\nTRANSFER\n${passphrase}\n${passphrase}\n`);
	const esp = partitionPath(loop, 2);
	const luks = partitionPath(loop, 3);
	const espUuid = await run(["blkid", "-o", "value", "-s", "UUID", esp]);
	const luksUuid = await run(["blkid", "-o", "value", "-s", "UUID", luks]);

	const stateMount = path.join(work, "state");
	await fs.mkdir(stateMount);
	await run(["mount", esp, stateMount]);
	const statePath = path.join(stateMount, "npi-flash-state.json");
	const state = JSON.parse(await fs.readFile(statePath, "utf8")) as { completedPhases: string[] };
	state.completedPhases = state.completedPhases.slice(0, -2);
	await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
	await run(["umount", stateMount]);

	await run([binary, "flash", "--resume", "--force", "--user", username, loop], `${loop}\nTRANSFER\n${passphrase}\n`);
	if ((await run(["blkid", "-o", "value", "-s", "UUID", esp])) !== espUuid)
		throw new Error("ESP UUID changed on resume");
	if ((await run(["blkid", "-o", "value", "-s", "UUID", luks])) !== luksUuid)
		throw new Error("LUKS UUID changed on resume");

	mapper = `npi-loop-${process.pid}`;
	await run(["cryptsetup", "open", "--key-file=-", luks, mapper], passphrase);
	mountRoot = path.join(work, "mounted");
	await fs.mkdir(mountRoot);
	await run(["mount", `/dev/mapper/${mapper}`, mountRoot]);
	await run(["mount", esp, path.join(mountRoot, "boot")]);
	for (const relative of [
		"boot/grub/grub.cfg",
		"boot/npi-flash-state.json",
		"etc/mkinitcpio.conf",
		"etc/systemd/system/getty@tty1.service.d/autologin.conf",
		"usr/local/lib/npi-portable/manifest.json",
		"usr/local/lib/npi-portable/pi_natives.linux-x64-baseline.node",
		"usr/local/lib/npi-portable/ram-filter.rules",
		"usr/local/bin/npi",
		"usr/local/bin/npi-system",
		"etc/npi-system.json",
		".npi-system/core.squashfs",
		".npi-system/modules/recovery.raw",
		".npi-system/modules/network.raw",
		".npi-system/modules/filesystems.raw",
		".npi-system/modules/development.raw",
	]) {
		await requireFile(relative);
	}
	const hooks = await fs.readFile(path.join(mountRoot, "etc/mkinitcpio.conf"), "utf8");
	if (
		!hooks.includes(
			"HOOKS=(base udev microcode modconf keyboard keymap consolefont block encrypt filesystems npi_ram)",
		)
	) {
		throw new Error("mkinitcpio HOOKS differ from the pinned set");
	}
	const grub = await fs.readFile(path.join(mountRoot, "boot/grub/grub.cfg"), "utf8");
	if (!grub.includes(`cryptdevice=UUID=${luksUuid}:omproot`))
		throw new Error("GRUB lacks the recorded cryptdevice UUID");
	for (const command of ["sqlite3", "rsync", "flock", "tmux", "realpath", "sha256sum"]) {
		await requireFile(`usr/bin/${command}`);
	}
	process.stdout.write(`flash-loop-smoke: ok (${loop}, ESP ${espUuid}, LUKS ${luksUuid})\n`);
} finally {
	if (mountRoot) await Bun.$`umount -R ${mountRoot}`.quiet().nothrow();
	if (mapper) await Bun.$`cryptsetup close ${mapper}`.quiet().nothrow();
	if (loop) await Bun.$`losetup -d ${loop}`.quiet().nothrow();
	if (userCreated) await run(["userdel", username]);
	await fs.rm(work, { recursive: true, force: true });
}
