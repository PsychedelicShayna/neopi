import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { MCPAddWizard } from "../../../../src/ui/overlays/panels/mcp-add-wizard";
import {
	MCPAddWizardModel,
	type MCPAddWizardDeps,
	type MCPAddWizardCallbacks,
} from "../../../../src/ui/overlays/panels/mcp-add-wizard-model";
import { mountLayer, type LayerTerminal } from "../../../helpers/layer-terminal";

const deps: MCPAddWizardDeps = {
	validateServerName: () => undefined,
	analyzeAuthError: () => ({ requiresAuth: false }),
	discoverOAuthEndpoints: async () => null,
	fetchResourceMetadataScopes: async () => undefined,
};
let mounted: LayerTerminal | undefined;
afterEach(() => mounted?.dispose());
function open(callbacks: Partial<MCPAddWizardCallbacks> = {}, services = deps) {
	const model = new MCPAddWizardModel(
		services,
		{ onComplete: vi.fn(), onCancel: vi.fn(), ...callbacks },
		{ theme: currentTheme },
		{ initialName: "example" },
	);
	mounted = mountLayer(() => MCPAddWizard({ model }));
	return { ...mounted, model };
}
const selected = (wizard: ReturnType<typeof open>) => String(wizard.model.selected);
const type = (wizard: ReturnType<typeof open>, value: string) => wizard.term.type(value);

describe("MCP wizard prompt navigation", () => {
	it("delegates normal motions without remounting or approving the choice", () => {
		const wizard = open();
		wizard.render(100);
		wizard.handleInput("j");
		expect(selected(wizard)).toBe("1");
		wizard.handleInput("\x04");
		expect(selected(wizard)).toBe("2");
		wizard.handleInput("\x04");
		expect(selected(wizard)).toBe("2");
		wizard.handleInput("\x15");
		expect(selected(wizard)).toBe("1");
		wizard.handleInput("\x1b[6~");
		expect(selected(wizard)).toBe("2");
		wizard.handleInput("\x1b[5~");
		expect(selected(wizard)).toBe("0");
		wizard.handleInput("G");
		expect(selected(wizard)).toBe("2");
		wizard.handleInput("g");
		wizard.handleInput("g");
		expect(selected(wizard)).toBe("0");
		wizard.handleInput("k");
		expect(selected(wizard)).toBe("2");
		wizard.handleInput("\x1b[H");
		expect(selected(wizard)).toBe("0");
		wizard.handleInput("\x1b[F");
		expect(selected(wizard)).toBe("2");
		wizard.handleInput("\x05");
		expect(selected(wizard)).toBe("2");
		expect(wizard.model.choiceScroll?.by).toBe("line-down");
		wizard.handleInput("\x19");
		expect(selected(wizard)).toBe("2");
		for (const key of [" ", "h", "l", "\t", "\x1b[Z", "\x0e", "\x10", "/"]) wizard.handleInput(key);
		expect(wizard.model.step).toBe("transport");
		expect(selected(wizard)).toBe("2");
	});

	it("keeps literal typing and non-auth draft carets across Back", () => {
		const wizard = open();
		wizard.handleInput("\r");
		type(wizard, "hjkl ggG / data");
		wizard.handleInput("\x1b[H");
		expect(wizard.model.field.cursor).toBe(0);
		wizard.handleInput("\x1b");
		expect(selected(wizard)).toBe("0");
		wizard.handleInput("\r");
		expect(wizard.model.field.text).toBe("hjkl ggG / data");
		expect(wizard.model.field.cursor).toBe(0);
		wizard.handleInput("g");
		expect(wizard.model.field.text).toBe("ghjkl ggG / data");
	});

	it("requires Enter to advance scope and save the reviewed configuration", () => {
		const complete = vi.fn();
		const wizard = open({ onComplete: complete });
		wizard.handleInput("\r");
		type(wizard, "server-command");
		wizard.handleInput("\r");
		wizard.handleInput("\r");
		expect(wizard.model.step).toBe("scope");
		wizard.handleInput(" ");
		expect(wizard.model.step).toBe("scope");
		wizard.handleInput("\r");
		expect(wizard.model.step).toBe("confirm");
		wizard.handleInput(" ");
		expect(complete).not.toHaveBeenCalled();
		wizard.handleInput("\r");
		wizard.handleInput("\r");
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("keeps API-key typing literal and Space out of auth-location approval", async () => {
		const connection = Promise.withResolvers<void>();
		const discovered = Promise.withResolvers<null>();
		const oauth = vi.fn();
		const wizard = open(
			{ onOAuth: oauth, onTestConnection: () => connection.promise },
			{
				...deps,
				discoverOAuthEndpoints: () => discovered.promise,
				analyzeAuthError: () => ({ requiresAuth: true, authType: "apikey" }),
			},
		);
		wizard.handleInput("j");
		wizard.handleInput("\r");
		type(wizard, "https://example.test/mcp");
		wizard.handleInput("\r");
		connection.reject(new Error("Unauthorized"));
		await connection.promise.catch(() => {});
		discovered.resolve(null);
		await discovered.promise;
		expect(wizard.model.step).toBe("apikey");
		type(wizard, "hjkl ggG");
		expect(wizard.model.field.text).toBe("hjkl ggG");
		expect(wizard.text()).not.toContain("hjkl ggG");
		wizard.handleInput("\r");
		expect(wizard.model.step).toBe("auth-location");
		wizard.handleInput(" ");
		expect(wizard.model.step).toBe("auth-location");
		expect(oauth).not.toHaveBeenCalled();
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
