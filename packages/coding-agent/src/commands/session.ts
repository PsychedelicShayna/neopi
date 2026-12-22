/**
 * Hand a session to another machine, or check who owns it.
 *
 * `omp session pack <session> <out.tar>` writes a self-contained archive,
 * `omp session unpack <archive.tar> --cwd <dir>` lands it in `<dir>`'s session
 * directory (printing the session file path as the only stdout line),
 * `omp session import-claude <transcript.jsonl> --cwd <dir>` copies the
 * conversation into `<dir>`'s session directory and prints its new path,
 * `omp session moved <session> --to <label>` marks the copy left behind stale
 * so resuming it forks instead of continuing it, and
 * `omp session lease --json -- <id>...` reports which sessions a running omp owns
 * without taking their ownership leases.
 */
import chalk from "@oh-my-pi/pi-utils/chalk";
import { isRecord } from "@oh-my-pi/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { sessionHelp as commandHelp } from "../cli/command-help";
import { resolveSessionFileArg } from "../cli/session-arg";
import { ClaudeSessionStore } from "../session/claude-session-store";
import { SessionMoveRefusedError } from "../session/session-manager";
import { probeSessionLeases } from "../session/session-storage";
import {
	markSessionMoved,
	packSession,
	SessionTransferError,
	unpackSession,
	type UnpackMode,
} from "../session/session-transfer";
import type { ControlMetadata } from "../control/registry";
import type { SessionFileLeaseIdentity } from "../session/session-lease";
import { ControlClient } from "../control/client";
import type { SessionFileLeaseReport } from "../session/session-lease";
import { inspectSessionFileLease } from "../session/session-lease";
import { readControlEntries } from "../control/registry";
import { canonicalSessionLeaseFile } from "../session/session-lease";

const ACTIONS = ["pack", "unpack", "moved", "lease", "import-claude"] as const;
type SessionAction = (typeof ACTIONS)[number];

const USAGE: Record<SessionAction, string> = {
	pack: "omp session pack <session> <out.tar>",
	unpack: "omp session unpack <archive.tar> --cwd <dir>",
	moved: "omp session moved <session> --to <label>",
	lease: "omp session lease [--json] -- <session-id>...",
	"import-claude": "omp session import-claude <transcript.jsonl> --cwd <dir>",
};

const UNPACK_NOTE: Record<UnpackMode, string> = {
	created: "cli.commands.session.unpack_created",
	replaced: "cli.commands.session.unpack_replaced",
	forked: "cli.commands.session.unpack_forked",
};

function isSessionAction(value: string): value is SessionAction {
	return ACTIONS.some(action => action === value);
}

/**
 * Probe each id's ownership lease without taking it. JSON consumers (omp-web)
 * get `{held, unknown}`; ids in neither list are free, including ids that name
 * no session.
 */
function printSessionLeases(sessionIds: string[], json: boolean): void {
	const report = probeSessionLeases(sessionIds);
	if (json) {
		process.stdout.write(`${JSON.stringify(report)}\n`);
		return;
	}
	for (const id of report.held) process.stdout.write(`held\t${id}\n`);
	for (const id of report.unknown) process.stdout.write(`unknown\t${id}\n`);
}

async function attestFileLease(
	metadata: ControlMetadata,
	sessionFile: string,
): Promise<SessionFileLeaseIdentity | undefined> {
	const { pid, instanceId, imageId } = metadata;
	const client = new ControlClient({ metadata, label: "session lease", probe: true, timeoutMs: 1_000 });
	try {
		await client.connect();
		const response = await client.request({ type: "get_session_file_lease", sessionFile });
		const data = response.data;
		if (
			response.success &&
			isRecord(data) &&
			data.status === "held" &&
			data.sessionFile === sessionFile &&
			isRecord(data.holder) &&
			data.holder.pid === pid &&
			data.holder.instanceId === instanceId &&
			data.holder.imageId === imageId
		) {
			return { pid, instanceId, imageId };
		}
	} catch {
		// An unreachable, busy, or older endpoint cannot attest this lease.
	} finally {
		client.close();
	}
}

async function querySessionFileLease(file: string): Promise<SessionFileLeaseReport> {
	const report = inspectSessionFileLease(file);
	if (report.status !== "held_unknown") return report;
	const { sessionFile } = report;
	const entries = await readControlEntries({ prune: false }).catch(() => []);
	for (const { meta } of entries) {
		if (!meta.sessionFile) continue;
		try {
			if (canonicalSessionLeaseFile(meta.sessionFile) !== sessionFile) continue;
		} catch {
			continue;
		}
		const holder = await attestFileLease(meta, sessionFile);
		if (holder) return { status: "held", sessionFile, holder };
	}
	return report;
}

export default class Session extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "pack, unpack, moved, lease, or import-claude",
			required: true,
			options: ACTIONS,
		}),
		source: Args.string({
			description: "Session path or id (pack, moved); archive (unpack); ids (lease); Claude JSONL (import-claude)",
			required: false,
		}),
		output: Args.string({
			description: "Archive file to write (pack)",
			required: false,
		}),
	};

	static flags = {
		cwd: Flags.string({ description: "Directory to continue in (unpack, import-claude)" }),
		to: Flags.string({ description: "Where the session went, e.g. a machine name (moved)" }),
		json: Flags.boolean({ description: "Print the session lease report as JSON (lease)" }),
		file: Flags.string({ description: "Inspect the lifetime lease of this exact session file (lease; always JSON)" }),
	};

	static examples = [
		"# Pack a session with its artifacts and image blobs\n  omp session pack ~/.omp/agent/sessions/<project>/<file>.jsonl /tmp/session.tar",
		"# Unpack it on another machine; prints the session file path\n  omp session unpack /tmp/session.tar --cwd ~/src/project",
		"# Mark the local copy stale; resuming it later forks it\n  omp session moved <file>.jsonl --to cloud",
		"# List which of these sessions a running omp owns, without taking ownership (`--` keeps ids starting with `-` from parsing as options)\n  omp session lease --json -- <id> <id>",
		"# Import a local Claude transcript into a specific checkout without starting a turn\n  omp session import-claude /path/to/claude-session.jsonl --cwd ~/src/project",
	];

	async run(): Promise<void> {
		const { args, flags, argv } = await this.parse(Session);
		const action = args.action ?? "";
		if (!isSessionAction(action)) throw new CliUsageError(t("cli.commands.session.unknown_action", { action }));
		const usage = USAGE[action];
		if (action === "lease") {
			if (flags.cwd !== undefined || flags.to !== undefined) {
				throw new CliUsageError(t("cli.commands.session.lease_flags", { usage }));
			}
			const sessionIds = argv.slice(1);
			if (flags.file !== undefined) {
				if (flags.file.length === 0 || sessionIds.length !== 0) {
					throw new CliUsageError(t("cli.commands.session.file_path_required", { usage }));
				}
				process.stdout.write(`${JSON.stringify(await querySessionFileLease(flags.file))}\n`);
				return;
			}
			if (sessionIds.length === 0) throw new CliUsageError(t("cli.commands.session.id_required", { usage }));
			printSessionLeases(sessionIds, flags.json === true);
			return;
		}
		if (flags.json) throw new CliUsageError(t("cli.commands.session.json_lease_only", { usage }));
		if (flags.file !== undefined) throw new CliUsageError(t("cli.commands.session.file_lease_only", { usage }));
		if (argv.length > (action === "pack" ? 3 : 2)) {
			throw new CliUsageError(
				t("cli.commands.session.unexpected_argument", { argument: String(argv.at(-1)), usage }),
			);
		}
		const source = args.source;
		if (!source) {
			const noun = action === "unpack" ? "archive" : action === "import-claude" ? "transcript" : "session";
			throw new CliUsageError(`Missing ${noun}. Usage: ${usage}`);
		}
		if (action !== "unpack" && action !== "import-claude" && flags.cwd !== undefined) {
			throw new CliUsageError(`--cwd only applies to unpack and import-claude. Usage: ${usage}`);
		}
		if (action !== "moved" && flags.to !== undefined) {
			throw new CliUsageError(t("cli.commands.session.to_moved_only", { usage }));
		}

		try {
			switch (action) {
				case "pack": {
					if (!args.output) throw new CliUsageError(t("cli.commands.session.output_required", { usage }));
					const result = await packSession(await this.#resolveSession(source), args.output);
					if (result.missingBlobs.length > 0) {
						process.stderr.write(
							`${chalk.yellow(t("cli.commands.session.blobs_missing", { count: result.missingBlobs.length }))}\n`,
						);
					}
					process.stdout.write(`${result.archivePath}\n`);
					return;
				}
				case "unpack": {
					if (!flags.cwd) throw new CliUsageError(t("cli.commands.session.cwd_required", { usage }));
					const result = await unpackSession(source, { cwd: flags.cwd });
					process.stderr.write(`${chalk.dim(t(UNPACK_NOTE[result.mode], { id: result.id }))}\n`);
					process.stdout.write(`${result.sessionFile}\n`);
					return;
				}
				case "moved": {
					if (flags.to === undefined) throw new CliUsageError(t("cli.commands.session.to_required", { usage }));
					await markSessionMoved(await this.#resolveSession(source), flags.to);
					return;
				}
				case "import-claude": {
					if (!flags.cwd) throw new CliUsageError(`Missing --cwd <dir>. Usage: ${usage}`);
					try {
						const manager = await new ClaudeSessionStore().importTranscript(source, flags.cwd, {
							suppressBreadcrumb: true,
						});
						const file = manager.getSessionFile();
						await manager.close();
						if (!file) throw new Error("Imported session was not saved");
						process.stdout.write(`${file}\n`);
					} catch (error) {
						throw new SessionTransferError(error instanceof Error ? error.message : String(error));
					}
					return;
				}
			}
		} catch (error) {
			if (error instanceof SessionTransferError || error instanceof SessionMoveRefusedError) {
				process.stderr.write(
					`${chalk.red(t("cli.commands.session.transfer_error", { message: error.message }))}\n`,
				);
				process.exitCode = 1;
				return;
			}
			throw error;
		}
	}

	/** A session path or id resolved to a file, with lookup failures reported as transfer errors. */
	async #resolveSession(source: string): Promise<string> {
		try {
			return await resolveSessionFileArg(source, process.cwd());
		} catch (error) {
			throw new SessionTransferError(error instanceof Error ? error.message : String(error));
		}
	}
}
