import * as fs from "node:fs";
import * as path from "node:path";
import { setAgentDir, VERSION } from "@oh-my-pi/pi-utils/dirs";
import type * as SettingsModule from "../../config/settings";
import rpcSchema from "../../modes/rpc/wire/rpc-wire.schema.json" with { type: "text" };
import { CURRENT_SESSION_VERSION } from "../../session/session-entries";
import type * as EngineModule from "./engine-host";

const LAUNCH_TOKEN_FD = 3;

function digestLaunchToken(): string {
	try {
		const stat = fs.fstatSync(LAUNCH_TOKEN_FD);
		if (stat.isFIFO() || stat.isFile()) {
			try {
				const token = fs.readFileSync(LAUNCH_TOKEN_FD);
				if (token.length) return Bun.CryptoHasher.hash("sha256", token, "hex");
			} finally {
				fs.closeSync(LAUNCH_TOKEN_FD);
			}
		}
	} catch {
		// A normal launch has no inherited token descriptor (or Bun reused it).
	}
	throw new Error("missing launch token on fd 3");
}

export async function runEngineHost(argv: string[]): Promise<void> {
	try {
		const launchToken = digestLaunchToken();
		const [socketPath, hostId] = argv;
		if (argv.length !== 2 || !socketPath || !path.isAbsolute(socketPath) || !hostId?.trim()) {
			throw new Error("expected an absolute Unix socket path and a host ID");
		}
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		if (!agentDir || !path.isAbsolute(agentDir)) throw new Error("PI_CODING_AGENT_DIR must be an absolute path");
		setAgentDir(agentDir);
		// Profile/env consumers must see the explicit directory on first load.
		const { Settings }: typeof SettingsModule = require("../../config/settings");
		const { EngineHost }: typeof EngineModule = require("./engine-host");
		const settings = await Settings.init({ agentDir });
		// The daemon can budget conservatively per configured credential store
		// without receiving credentials or depending on the SDK's account rotation.
		const account = Bun.CryptoHasher.hash("sha256", agentDir, "hex");
		const host = new EngineHost(socketPath, {
			identity: {
				hostId,
				buildVersion: VERSION,
				// TypeScript resolves the .json type despite Bun's text import attribute.
				schemaHash: Bun.CryptoHasher.hash("sha256", rpcSchema as unknown as string, "hex"),
				formatVersion: CURRENT_SESSION_VERSION,
				launchToken,
			},
			settings,
			sessionOptions: () => ({ agentDir }),
			rpcOptions: { headless: true },
			accountFor: () => account,
		});
		await host.run();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`NeoCore host: ${message.replace(/[\r\n]+/g, " ")}\n`);
		process.exitCode = 1;
	}
}
