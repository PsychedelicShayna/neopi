import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { extensionIdForPath, relayExtensionFiles } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { installRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/installs";
import { serveRelayLink } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/native-relay";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { $ } from "bun";
import { relayExtensionNotice } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type { FromNativeHost, ToNativeHost } from "../../../browser-relay/extension/messages";
import * as installs from "@oh-my-pi/pi-coding-agent/tools/browser/relay/installs";
import { runBrowserRelayCommand } from "@oh-my-pi/pi-coding-agent/cli/browser-relay-cli";
import { PRODUCT_NAME } from "@oh-my-pi/pi-utils";

/**
 * The worker's port to omp's native host. Like the host Chrome starts, it serves the worker's `link` with omp's relay
 * link on `relayPort`; {@link close} ends the host's side, as when the worker stops.
 */
class NativeHostPort {
	readonly #relayPort: number;
	readonly #listeners: Array<(message: FromNativeHost) => void> = [];
	readonly #inbox: ToNativeHost[] = [];
	#waiting: PromiseWithResolvers<ToNativeHost | null> | undefined;
	#closed = false;
	readonly onMessage = {
		addListener: (listener: (message: FromNativeHost) => void) => this.#listeners.push(listener),
	};
	readonly onDisconnect = { addListener() {} };

	constructor(relayPort: number) {
		this.#relayPort = relayPort;
	}

	postMessage(message: ToNativeHost): void {
		if (this.#closed) return;
		if (message.t === "link") {
			void serveRelayLink({
				port: this.#relayPort,
				extensionId: message.extensionId,
				next: () => this.#next(),
				send: reply => this.#deliver(reply),
				relayLine: line => this.#deliver({ t: "relay", line }),
				log() {},
			});
			return;
		}
		if (this.#waiting) {
			this.#waiting.resolve(message);
			this.#waiting = undefined;
		} else {
			this.#inbox.push(message);
		}
	}

	disconnect(): void {
		this.close();
	}

	close(): void {
		this.#closed = true;
		this.#waiting?.resolve(null);
		this.#waiting = undefined;
	}

	#next(): Promise<ToNativeHost | null> {
		const queued = this.#inbox.shift();
		if (queued) return Promise.resolve(queued);
		if (this.#closed) return Promise.resolve(null);
		this.#waiting = Promise.withResolvers();
		return this.#waiting.promise;
	}

	#deliver(message: FromNativeHost): void {
		if (this.#closed) return;
		for (const listener of this.#listeners) listener(message);
	}
}

/**
 * Run an installed `background.js` as Chrome would, linked through the native host to the relay on `port`, with
 * `manifest` as what `chrome.runtime.getManifest()` returns, and `id` as its extension id. Returns a stop function that
 * ends the worker's host links.
 */
type StorageListener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;

function runExtensionWorker(
	script: string,
	port: number,
	manifest: object,
	id: string,
	listeners: StorageListener[] = [],
): () => void {
	const hosts: NativeHostPort[] = [];
	const event = { addListener() {}, removeListener() {} };
	// Only storage defaults and the runtime's identity/native link need real behavior; `inert` covers the rest.
	const known = {
		storage: {
			onChanged: { addListener: (listener: StorageListener) => listeners.push(listener) },
			local: {
				get: (defaults: Record<string, unknown>) => Promise.resolve({ ...defaults }),
				set: () => Promise.resolve(),
			},
			session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
		},
		runtime: {
			id,
			getManifest: () => manifest,
			connectNative: () => {
				const host = new NativeHostPort(port);
				hosts.push(host);
				return host;
			},
		},
	};
	// Every API the worker touches beyond the relay path (side panel, ports, overlay messaging, notifications…) is
	// inert here: `on*` members are events, anything else resolves to an empty list.
	const inert = (members: object): object =>
		new Proxy(members, {
			get(target, name, receiver) {
				if (Reflect.has(target, name)) {
					const value: unknown = Reflect.get(target, name, receiver);
					return typeof value === "object" && value !== null && !Array.isArray(value) ? inert(value) : value;
				}
				if (typeof name !== "string") return undefined;
				if (name.startsWith("on")) return event;
				return inert(Object.assign(() => Promise.resolve([]), {}));
			},
		});
	new Function("chrome", "navigator", script)(inert(known), { userAgent: "Mozilla/5.0 Chrome/154.0.0.0" });
	return () => {
		for (const host of hosts) host.close();
	};
}

describe("NeoPi browser-relay install", () => {
	let dir: TempDir;
	let relay: RelayServer | undefined;
	let stopWorker: (() => void) | undefined;

	beforeEach(async () => {
		dir = await TempDir.create("omp-relay-install-");
		spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		stopWorker?.();
		relay?.stop();
		stopWorker = undefined;
		relay = undefined;
		mock.restore();
		await dir.remove();
	});

	it("discloses all-site and native host access before changing extension files", async () => {
		const output: string[] = [];
		spyOn(console, "log").mockImplementation(message => output.push(String(message)));
		const stop = new Error("stopped before writing");
		spyOn(installs, "installRelayExtension").mockImplementationOnce(async () => {
			expect(output.join("\n")).toContain("all sites");
			expect(output.join("\n")).toContain("native host");
			throw stop;
		});
		await expect(runBrowserRelayCommand({ action: "install", dir: dir.path() })).rejects.toBe(stop);
	});

	it("stamps the installing build's version into the extension manifest", async () => {
		// The shared registry stays inside the test's directory, never the user's.
		const installed = await installRelayExtension(dir.join("extension"), { registryFile: dir.join("installs.json") });
		const registry = await Bun.file(dir.join("installs.json")).json();
		expect(registry.installs.map((row: { dir: string }) => row.dir)).toContain(installed);
		const manifest = await Bun.file(dir.join("extension/manifest.json")).json();
		expect(manifest.version_name).toBe(VERSION);
		expect(manifest.manifest_version).toBe(3);
	});

	it.skipIf(process.platform !== "linux")("installs into --profile despite another load", async () => {
		const home = await fs.realpath(dir.path());
		const config = path.join(home, "config");
		const chrome = path.join(config, "google-chrome");
		const bin = path.join(home, "bin");
		const executable = path.join(bin, "google-chrome");
		const extension = path.join(home, "extension");
		const id = extensionIdForPath(extension);
		const work = Bun.file(path.join(chrome, "Default", "Preferences"));
		const personal = Bun.file(path.join(chrome, "Profile 1", "Preferences"));
		const disabled = { extensions: { settings: { [id]: { location: 4, disable_reasons: [1] } } } };
		await Bun.write(executable, "#!/bin/sh\nexit 1\n");
		await fs.chmod(executable, 0o755);
		await Bun.write(
			path.join(chrome, "Local State"),
			JSON.stringify({
				profile: {
					last_used: "Profile 1",
					info_cache: { Default: { name: "Work" }, "Profile 1": { name: "Chris" } },
				},
			}),
		);
		await Bun.write(work, "{}");
		await Bun.write(personal, JSON.stringify(disabled));

		const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
		const result = await $`${process.execPath} ${cli} browser-relay install --profile Default --dir ${extension}`
			.env({
				...process.env,
				HOME: home,
				PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
				PI_CONFIG_DIR: ".omp",
				XDG_CONFIG_HOME: config,
				XDG_DATA_HOME: path.join(home, "data"),
				XDG_STATE_HOME: path.join(home, "state"),
				XDG_CACHE_HOME: path.join(home, "cache"),
			})
			.quiet();
		expect((await work.json()).extensions.settings[id]).toMatchObject({ location: 4, path: extension });
		expect(await personal.json()).toEqual(disabled);
		expect(result.text()).toContain("Google Chrome (Work; Default) has it loaded");
		expect(result.text()).not.toContain("Google Chrome (Chris)");
	});

	it("reports the omp that installed the running script when Chrome restarts onto a newer manifest", async () => {
		// After reinstalling, a Chrome restart re-reads manifest.json but keeps running the old service worker.
		const registryFile = dir.join("installs.json");
		const installed = await installRelayExtension(dir.join("extension"), { registryFile });
		const port = await findFreeCdpPort();
		const settled = Promise.withResolvers<void>();
		let reloads = 0;
		relay = startRelayServer({
			port,
			group: false,
			installRegistryFile: registryFile,
			log: message => {
				// The relay rewrites the registered folder and asks the outdated worker to reload, then asks once more to
				// reload into the folder's build. The old worker keeps running and redials both times; its third hello
				// finds both reloads tried, so the relay leaves it connected as it is.
				if (message === "extension reloading into update") reloads++;
				else if (message === "extension connected" && reloads === 2) settled.resolve();
			},
		});
		const runningScript = (await relayExtensionFiles("18.6.1"))["background.js"]!;
		const manifestOnDisk = JSON.parse((await relayExtensionFiles(VERSION))["manifest.json"]!);
		stopWorker = runExtensionWorker(runningScript, port, manifestOnDisk, extensionIdForPath(installed));
		await settled.promise;
		expect(await relayExtensionNotice(`http://127.0.0.1:${port}`)).toContain(
			`installed by ${PRODUCT_NAME} 18.6.1; this is ${VERSION}`,
		);
	});

	it("keeps the native relay connected across language and obsolete port changes", async () => {
		const port = await findFreeCdpPort();
		const hello = Promise.withResolvers<void>();
		relay = startRelayServer({
			port,
			group: false,
			installRegistryFile: dir.join("installs.json"),
			log: message => {
				if (message === "extension connected") hello.resolve();
			},
		});
		const listeners: StorageListener[] = [];
		const files = await relayExtensionFiles(VERSION);
		stopWorker = runExtensionWorker(
			files["background.js"],
			port,
			JSON.parse(files["manifest.json"]),
			extensionIdForPath(dir.join("extension")),
			listeners,
		);
		await hello.promise;
		const close = spyOn(NativeHostPort.prototype, "close");
		for (const listener of listeners) {
			listener({ language: { oldValue: "en", newValue: "es" } }, "local");
			listener({ port: { oldValue: port, newValue: port + 1 } }, "local");
		}
		const response = await fetch(`http://127.0.0.1:${port}/json/version`);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ompExtensionVersion: VERSION });
		expect(close).not.toHaveBeenCalled();
	});
});
