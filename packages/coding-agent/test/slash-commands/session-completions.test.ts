import { describe, expect, it, spyOn } from "bun:test";
import { NATIVE_PROXY_PROVIDER_ID } from "@oh-my-pi/pi-ai/auth-gateway/catalog";
import { getOAuthProvider, registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { registerNativeProxyLogin } from "@oh-my-pi/pi-coding-agent/neopi/neoproxy-connect";
import {
	buildTuiBuiltinSlashCommands,
	BUILTIN_SLASH_COMMANDS,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { provenanceGlyph } from "@oh-my-pi/pi-tui/theme/provenance";

function complete(name: string, prefix: string, commands = BUILTIN_SLASH_COMMANDS) {
	return commands.find(command => command.name === name)?.getArgumentCompletions?.(prefix);
}

const liveCommands = buildTuiBuiltinSlashCommands({
	ctx: {
		oauthManualInput: { hasPending: () => false },
		todoPhases: [{ name: "Release notes", tasks: [{ content: "Write release announcement", status: "pending" }] }],
		session: {
			getAsyncJobSnapshot: () => ({ running: [{ id: "Report2" }], recent: [{ id: "Report1" }] }),
			getToolCatalogEntries: () => [{ name: "mounted_example", description: "An enabled mounted tool" }],
		},
	} as unknown as InteractiveModeContext,
});

describe("session slash command argument completion", () => {
	it("marks the built-in /login pro suggestion without changing the submitted value", async () => {
		const theme = currentTheme();
		const id = NATIVE_PROXY_PROVIDER_ID;
		const original = getOAuthProvider(id);
		const value = `${id} `;
		try {
			// Generating completions doesn't invoke the registered login callback.
			registerNativeProxyLogin({} as ModelRegistry);
			const item = (await complete("login", "pro", liveCommands))?.find(item => item.value === value);
			expect(item).toMatchObject({
				value: "proxy ",
				label: `proxy ${theme.fg("provenancePurple", provenanceGlyph("nightly"))}`,
				description: "NeoPi Proxy",
				submitsCommand: true,
			});
			expect((await complete("logout", "pro", liveCommands))?.find(item => item.value === value)?.label).toBe(id);

			registerOAuthProvider({ id, name: "NeoPi Proxy", login: async () => "" });
			const replacement = (await complete("login", "pro", liveCommands))?.find(item => item.value === value);
			expect(replacement).toMatchObject({ value, label: id, description: "NeoPi Proxy" });
		} finally {
			if (original) registerOAuthProvider(original);
			else unregisterOAuthProvider(id);
		}
	});

	it("completes live todo targets across spaces without replacing bare all", async () => {
		const targets = await complete("todo", "done write release ", liveCommands);
		expect(targets?.map(item => item.value)).toEqual(["done Write release announcement "]);

		const empty = await complete("todo", "done ", liveCommands);
		expect(empty?.every(item => item.preserveInputOnSubmit)).toBe(true);
		expect(empty?.find(item => item.label === "all (no target)")?.value).toBe("done ");

		expect((await complete("todo", "append rel", liveCommands))?.map(item => item.value)).toEqual([
			'append "Release notes" ',
		]);
		expect(await complete("todo", 'append "Release notes" free text', liveCommands)).toBeNull();
	});

	it("offers running job IDs only, and completes enabled mounted tools", async () => {
		expect((await complete("jobs", "kill ", liveCommands))?.map(item => item.value)).toEqual([
			"kill all ",
			"kill Report2 ",
		]);
		expect((await complete("tool", "mounted", liveCommands))?.map(item => item.value)).toEqual(["mounted_example "]);
	});

	it("completes branches, tags at HEAD and recent commit IDs", async () => {
		const repo = spyOn(vcs, "requireGit").mockReturnValue({
			listBranches: async () => ["release", "origin/release"],
			tagsAt: async (ref: string) => (ref === "HEAD" ? ["rel-v2"] : []),
			logOnelines: async () => ["cafe001 Fix the issue"],
		} as unknown as VcsGitRepo);
		try {
			expect((await complete("git", "rel", liveCommands))?.map(item => item.value)).toEqual(["release ", "rel-v2 "]);
			expect((await complete("git", "cafe", liveCommands))?.map(item => item.value)).toEqual(["cafe001 "]);
		} finally {
			repo.mockRestore();
		}
	});

	it("offers stats flags but does not try to fill in a port or hostname", async () => {
		expect((await complete("stats", "--"))?.map(item => item.label)).toEqual(["--port", "--host"]);
		expect(await complete("stats", "--port ")).toBeNull();
		expect((await complete("stats", "-p 3847 "))?.map(item => item.value)).toEqual(["-p 3847 --host "]);
		expect(await complete("stats", "--host ex")).toBeNull();
	});

	it("completes MCP flags after a new name but leaves open inputs open", async () => {
		expect((await complete("mcp", 'add "new server" --scope u'))?.map(item => item.value)).toEqual([
			'add "new server" --scope user ',
		]);
		expect((await complete("mcp", "add new --transport s"))?.map(item => item.value)).toEqual([
			"add new --transport sse ",
		]);
		expect(await complete("mcp", "add new --url ex")).toBeNull();
		expect(await complete("mcp", "add new -- node ")).toBeNull();
		expect((await complete("mcp", "remove new --scope u"))?.map(item => item.value)).toEqual([
			"remove new --scope user ",
		]);
	});
});
