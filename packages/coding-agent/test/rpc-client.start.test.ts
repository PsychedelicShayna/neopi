import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcCommand, RpcExtensionUIResponse } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";

function loginPeer(): {
	client: RpcClient;
	written: Array<RpcCommand | RpcExtensionUIResponse>;
	emit(frame: object): void;
} {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let stdout!: ReadableStreamDefaultController<Uint8Array>;
	const written: Array<RpcCommand | RpcExtensionUIResponse> = [];
	const process: RpcAgentProcess = {
		stdin: {
			write: data => {
				written.push(
					JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as
						| RpcCommand
						| RpcExtensionUIResponse,
				);
			},
		},
		stdout: new ReadableStream({
			start(controller) {
				stdout = controller;
				controller.enqueue(encoder.encode(`${JSON.stringify({ type: "ready" })}\n`));
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
	};
	return {
		client: new RpcClient({ spawn: () => process }),
		written,
		emit: frame => stdout.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`)),
	};
}

async function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
}

describe("RpcClient native private login", () => {
	test("concurrent login callbacks see only their own URLs, confirmations and masked inputs", async () => {
		const peer = loginPeer();
		using client = peer.client;
		await client.start();
		const prompts: Array<{ owner: string; title: string; secret: boolean }> = [];
		const confirmations: string[] = [];
		const urls: string[] = [];
		const login = (owner: string) =>
			client.login("neoproxy", {
				allowSecretInput: true,
				allowTrustConfirmation: true,
				onOpenUrl: url => urls.push(`${owner}:${url}`),
				onManualCodeInput: () => {
					throw new Error("Secret input must not use a plaintext code callback");
				},
				onInput: prompt => {
					prompts.push({ owner, title: prompt.title, secret: prompt.secret });
					return `${owner}-assigned-key`;
				},
				onConfirm: prompt => {
					confirmations.push(`${owner}:${prompt.message}`);
					return true;
				},
			});
		const first = login("first");
		const second = login("second");
		const firstRequest = peer.written[0] as Extract<RpcCommand, { type: "login" }>;
		const secondRequest = peer.written[1] as Extract<RpcCommand, { type: "login" }>;
		expect(firstRequest).toMatchObject({ allowSecretInput: true, allowTrustConfirmation: true });
		expect(firstRequest.id).not.toBe(secondRequest.id);
		for (const loginId of [undefined, "old-login"]) {
			peer.emit({
				type: "extension_ui_request",
				id: `old-url-${loginId}`,
				loginId,
				method: "open_url",
				url: "https://unrelated.example",
			});
			peer.emit({
				type: "extension_ui_request",
				id: `old-confirm-${loginId}`,
				loginId,
				method: "confirm",
				title: "Unrelated",
				message: "Do not capture",
			});
			peer.emit({
				type: "extension_ui_request",
				id: `old-input-${loginId}`,
				loginId,
				method: "input",
				title: "Unrelated",
				secret: true,
			});
			peer.emit({
				type: "extension_ui_request",
				id: `old-code-${loginId}`,
				loginId,
				method: "input",
				title: "Unrelated code",
			});
		}
		for (const [owner, request] of [
			["second", secondRequest],
			["first", firstRequest],
		] as const) {
			peer.emit({
				type: "extension_ui_request",
				id: `${owner}-url`,
				loginId: request.id,
				method: "open_url",
				url: `https://${owner}.example`,
			});
			peer.emit({
				type: "extension_ui_request",
				id: `${owner}-confirm`,
				loginId: request.id,
				method: "confirm",
				title: "Trust server?",
				message: `${owner} fingerprint`,
			});
			peer.emit({
				type: "extension_ui_request",
				id: `${owner}-input`,
				loginId: request.id,
				method: "input",
				title: "Member key",
				secret: true,
			});
		}
		await nextTurn();
		expect(urls).toEqual(["second:https://second.example", "first:https://first.example"]);
		expect(confirmations).toEqual(["second:second fingerprint", "first:first fingerprint"]);
		expect(prompts).toEqual([
			{ owner: "second", title: "Member key", secret: true },
			{ owner: "first", title: "Member key", secret: true },
		]);
		expect(peer.written.filter(frame => frame.type === "extension_ui_response")).toEqual([
			{ type: "extension_ui_response", id: "second-confirm", confirmed: true },
			{ type: "extension_ui_response", id: "second-input", value: "second-assigned-key" },
			{ type: "extension_ui_response", id: "first-confirm", confirmed: true },
			{ type: "extension_ui_response", id: "first-input", value: "first-assigned-key" },
		]);
		for (const request of [firstRequest, secondRequest]) {
			peer.emit({
				id: request.id,
				type: "response",
				command: "login",
				success: true,
				data: { providerId: "neoproxy" },
			});
		}
		await expect(first).resolves.toEqual({ providerId: "neoproxy" });
		await expect(second).resolves.toEqual({ providerId: "neoproxy" });
		peer.emit({
			type: "extension_ui_request",
			id: "late-key",
			loginId: firstRequest.id,
			method: "input",
			title: "Late key",
			secret: true,
		});
		await nextTurn();
		expect(prompts).toHaveLength(2);
	});

	test("abort cancels its generated login id and drops an in-flight secret answer", async () => {
		const peer = loginPeer();
		using client = peer.client;
		await client.start();
		const controller = new AbortController();
		const answer = Promise.withResolvers<string>();
		const prompted = Promise.withResolvers<AbortSignal>();
		const login = client.login("neoproxy", {
			allowSecretInput: true,
			signal: controller.signal,
			onInput: prompt => {
				prompted.resolve(prompt.signal);
				return answer.promise;
			},
		});
		const request = peer.written[0] as Extract<RpcCommand, { type: "login" }>;
		peer.emit({
			type: "extension_ui_request",
			id: "pending-key",
			loginId: request.id,
			method: "input",
			title: "Member key",
			secret: true,
		});
		const promptSignal = await prompted.promise;
		controller.abort();
		const cancel = peer.written.find(frame => frame.type === "cancel_login");
		expect(cancel).toMatchObject({ type: "cancel_login", loginId: request.id });
		if (!cancel) throw new Error("Missing native cancellation request");
		peer.emit({ id: cancel.id, type: "response", command: "cancel_login", success: true });
		peer.emit({
			id: request.id,
			type: "response",
			command: "login",
			success: false,
			code: "login_cancelled",
			error: "Login cancelled",
		});
		await expect(login).rejects.toMatchObject({ code: "login_cancelled" });
		expect(promptSignal.aborted).toBe(true);
		answer.resolve("late-secret-key");
		await nextTurn();
		expect(peer.written.some(frame => frame.type === "extension_ui_response")).toBe(false);
		expect(JSON.stringify(peer.written)).not.toContain("late-secret-key");
	});

	test("a secret callback rejection cancels its dialog without forwarding the exception's value", async () => {
		const peer = loginPeer();
		using client = peer.client;
		await client.start();
		const login = client.login("neoproxy", {
			allowSecretInput: true,
			onInput: () => {
				throw new Error("secret-entered-value");
			},
		});
		const request = peer.written[0] as Extract<RpcCommand, { type: "login" }>;
		peer.emit({
			type: "extension_ui_request",
			id: "key",
			loginId: request.id,
			method: "input",
			title: "Member key",
			secret: true,
		});
		await nextTurn();
		expect(peer.written.at(-1)).toEqual({ type: "extension_ui_response", id: "key", cancelled: true });
		expect(JSON.stringify(peer.written)).not.toContain("secret-entered-value");
		peer.emit({
			id: request.id,
			type: "response",
			command: "login",
			success: false,
			code: "login_cancelled",
			error: "Login cancelled",
		});
		await expect(login).rejects.toMatchObject({ code: "login_cancelled" });
	});

	test("disconnect aborts a masked prompt and drops its late answer", async () => {
		const peer = loginPeer();
		using client = peer.client;
		await client.start();
		const answer = Promise.withResolvers<string>();
		const prompted = Promise.withResolvers<AbortSignal>();
		const login = client.login("neoproxy", {
			allowSecretInput: true,
			onInput: prompt => {
				prompted.resolve(prompt.signal);
				return answer.promise;
			},
		});
		const request = peer.written[0] as Extract<RpcCommand, { type: "login" }>;
		peer.emit({
			type: "extension_ui_request",
			id: "disconnected-key",
			loginId: request.id,
			method: "input",
			title: "Member key",
			secret: true,
		});
		const signal = await prompted.promise;
		await client.stop();
		await expect(login).rejects.toThrow("Client stopped");
		expect(signal.aborted).toBe(true);
		answer.resolve("secret-after-disconnect");
		await nextTurn();
		expect(peer.written.some(frame => frame.type === "extension_ui_response")).toBe(false);
	});
});

describe("RpcClient.start", () => {
	test("rejects when RPC process exits immediately", async () => {
		using client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: path.join(import.meta.dir, ".."),
			provider: "__missing_provider__",
			model: "claude-sonnet-4-5",
			env: { PI_NO_TITLE: "1" },
		});

		await expect(client.start()).rejects.toThrow(/Unknown provider.*__missing_provider__/);
	});
	test("launcher builder receives the complete agent argv", async () => {
		let received: string[] | undefined;
		using client = new RpcClient({
			command: args => {
				received = args;
				return [process.execPath, "--eval", "process.exit(1)"];
			},
			provider: "openrouter",
			model: "example/model",
			args: ["--no-session"],
		});

		await expect(client.start()).rejects.toThrow(/exited with code 1/);
		expect(received).toEqual([
			"--mode",
			"rpc",
			"--provider",
			"openrouter",
			"--model",
			"example/model",
			"--no-session",
		]);
	});
});

function fakeAgent(overrides: Partial<RpcAgentProcess> = {}) {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let stdout!: ReadableStreamDefaultController<Uint8Array>;
	const written: string[] = [];
	const emit = (frame: object) => stdout.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	const proc: RpcAgentProcess = {
		stdin: { write: (data: string) => written.push(data) },
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				stdout = controller;
				emit({ type: "ready" });
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
		...overrides,
	};
	const client = new RpcClient({ spawn: () => proc });
	return { client, emit, written, exited: exited.promise };
}

async function withoutUnhandled(run: () => Promise<void>) {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await run();
		await nextTurn();
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

describe("RpcClient stdin failures", () => {
	test.each(["flush", "kill"] as const)("stops after a broken pipe even if %s throws", async failure => {
		const stdin = {
			write: () => Promise.reject(new Error("EPIPE")),
			flush: () => {
				if (failure === "flush") throw new Error("flush failed");
			},
		};
		const agent = fakeAgent(
			failure === "flush"
				? { stdin }
				: {
						stdin,
						kill: () => {
							throw new Error("kill failed");
						},
					},
		);
		using client = agent.client;
		await client.start();
		await withoutUnhandled(async () => {
			await expect(client.getState()).rejects.toThrow(failure === "flush" ? "flush failed" : "EPIPE");
			if (failure === "flush") expect(await agent.exited).toBe(0);
			await expect(client.getState()).rejects.toThrow("Client not started");
		});
	});

	test("rejects a non-serializable command without killing a healthy agent", async () => {
		let killed = false;
		const done = Promise.withResolvers<number>();
		const agent = fakeAgent({
			exited: done.promise,
			kill: () => {
				killed = true;
				done.resolve(0);
			},
		});
		using client = agent.client;
		await client.start();
		await expect(client.goal("create", { tokenBudget: 1n as unknown as number })).rejects.toThrow(TypeError);
		expect(killed).toBe(false);
	});

	test("drops a manual login code that arrives after the client stopped", async () => {
		const agent = fakeAgent();
		using client = agent.client;
		await client.start();
		const code = Promise.withResolvers<string>();
		const prompted = Promise.withResolvers<void>();
		const login = client.login("test-provider", {
			onManualCodeInput: () => {
				prompted.resolve();
				return code.promise;
			},
		});
		agent.emit({ type: "extension_ui_request", id: "ui_1", method: "input", title: "Paste code" });
		await prompted.promise;
		await withoutUnhandled(async () => {
			await client.stop();
			await expect(login).rejects.toThrow("Client stopped");
			const writesBefore = agent.written.length;
			code.resolve("pasted-code");
			await nextTurn();
			expect(agent.written.length).toBe(writesBefore);
		});
	});

	test("does not route a concurrent secret extension prompt to the login callback", async () => {
		const agent = fakeAgent();
		using client = agent.client;
		await client.start();
		const manualPrompts: string[] = [];
		const login = client.login("test-provider", {
			onManualCodeInput: ({ title }) => {
				manualPrompts.push(title);
				return "oauth-code";
			},
		});
		const input = { type: "extension_ui_request", method: "input" };
		agent.emit({ ...input, id: "ui_secret", title: "Enter API key", secret: true });
		agent.emit({ ...input, id: "ui_oauth", title: "Paste authorization code" });
		await nextTurn();
		expect(manualPrompts).toEqual(["Paste authorization code"]);
		const responses = agent.written
			.map(line => JSON.parse(line))
			.filter(frame => frame.type === "extension_ui_response");
		expect(responses).toEqual([{ type: "extension_ui_response", id: "ui_oauth", value: "oauth-code" }]);
		await client.stop();
		await expect(login).rejects.toThrow("Client stopped");
	});
});
