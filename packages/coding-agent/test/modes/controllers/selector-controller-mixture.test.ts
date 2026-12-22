import { beforeAll, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-tui/keybindings";
import { MixtureConfigOverlayComponent } from "@oh-my-pi/pi-tui/overlays/mixture-config";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { createMoaFixture, createMoaSession, DRAFT_THEN_EDIT_TOML } from "../../helpers/moa-setup";

beforeAll(async () => {
	await initTheme();
});

it("activates only the selected Mixture source across Save only and explicit Apply", async () => {
	using temp = TempDir.createSync("@moa-selector-");
	const previousKeybindings = getKeybindings();
	const previousLocale = getLocale();
	try {
		setKeybindings(KeybindingsManager.inMemory());
		setLocale("en");
		const fixture = await createMoaFixture(temp);
		try {
			const name = "draft-then-edit";
			const userPath = path.join(fixture.agentDir, "MIXTURES.toml");
			const projectPath = path.join(fixture.cwd, "MIXTURES.toml");
			await Bun.write(
				projectPath,
				DRAFT_THEN_EDIT_TOML.replace(name, "project-draft").replace("fake/writer", "fake/other"),
			);
			const settings = Settings.isolated();
			const session = await createMoaSession(fixture, { settings });
			try {
				const physical = session.model;
				if (!physical) throw new Error("Expected the session to start on a physical model");
				expect(session.getRegisteredMixture(name)?.sourcePath).toBe(userPath);

				const mounted = Promise.withResolvers<MixtureConfigOverlayComponent>();
				let notify: ((message: string) => void) | undefined;
				let onRender: (() => void) | undefined;
				const ctx = createInteractiveModeContext({
					session,
					sessionManager: session.sessionManager,
					settings,
					showStatus: message => notify?.(message),
					showError: message => mounted.reject(new Error(message)),
					ui: {
						showOverlay: component => {
							if (!(component instanceof MixtureConfigOverlayComponent))
								throw new Error("Expected Mixture editor");
							mounted.resolve(component);
							return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
						},
						requestRender: () => onRender?.(),
					},
				});
				new SelectorController(ctx).showMixtureConfigure("project-draft");
				const overlay = await mounted.promise;
				const press = (...keys: string[]) => keys.forEach(key => overlay.handleInput(key));
				const pressUntil = async (key: string, ready: () => boolean) => {
					const rendered = Promise.withResolvers<void>();
					onRender = () => {
						if (ready()) rendered.resolve();
					};
					press(key);
					await rendered.promise;
					onRender = undefined;
				};
				const activate = async () => {
					const status = Promise.withResolvers<string>();
					notify = status.resolve;
					press(" ");
					const message = await status.promise;
					notify = undefined;
					return message;
				};

				// Rename the project row to match the registered user row, then Save only.
				press("\r", "\x1b[H", "\r", "\x15", name, "\r", "\x1b");
				await pressUntil("s", () => !overlay.blocksMenuHistory);
				const savedProject = await Bun.file(projectPath).text();
				expect(savedProject).toContain(`name = "${name}"`);
				expect(savedProject).toContain('model = "fake/other"');
				const beforeApply = await activate();
				expect(session.model?.id).toBe(physical.id);
				expect(beforeApply).toContain(`registered from ${shortenPath(userPath)}`);
				expect(beforeApply).toContain(`selected ${shortenPath(projectPath)}`);
				expect(session.getRegisteredMixture(name)?.sourcePath).toBe(userPath);
				expect(await Bun.file(projectPath).text()).toBe(savedProject);
				expect(await Bun.file(userPath).text()).toBe(DRAFT_THEN_EDIT_TOML);

				await pressUntil("a", () => !overlay.blocksMenuHistory);
				expect(session.getRegisteredMixture(name)?.sourcePath).toBe(projectPath);
				expect(await activate()).toBe(`Using mixture/${name}`);
				expect(session.model).toMatchObject({ api: "mixture", id: name });

				await session.setModel(physical);
				press("\x1b[H", "\x1b[B", "\x1b[B"); // Scope row.
				await pressUntil("\r", () => overlay.navigationSnapshot().scope === "user");
				press("\x1b[H");
				const afterApply = await activate();
				expect(session.model?.id).toBe(physical.id);
				expect(afterApply).toContain(`registered from ${shortenPath(projectPath)}`);
				expect(afterApply).toContain(`selected ${shortenPath(userPath)}`);
				expect(session.getRegisteredMixture(name)?.sourcePath).toBe(projectPath);
				expect(await Bun.file(projectPath).text()).toBe(savedProject);
				expect(await Bun.file(userPath).text()).toBe(DRAFT_THEN_EDIT_TOML);
			} finally {
				await session.dispose();
			}
		} finally {
			fixture.authStorage.close();
		}
	} finally {
		setLocale(previousLocale);
		setKeybindings(previousKeybindings);
	}
});
