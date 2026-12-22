import { expect, test } from "bun:test";
import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { getLocale } from "@oh-my-pi/pi-utils/i18n";
import { setDisplayLocale } from "../../../src/ui/locale";
import { welcomeTip } from "../../../src/ui/welcome/tips";
import { Welcome, WelcomeModel } from "../../../src/ui/welcome/welcome";

test("classic welcome and latched tip change language on both surfaces without overflowing", () => {
	const previous = getLocale();
	createRoot(dispose => {
		try {
			setDisplayLocale("en");
			const env = corpusEnvironment("dark");
			const model = new WelcomeModel("1.0.0");
			model.branding.set("classic");
			const nodes = resolveChildren(
				jsx(Welcome, {
					version: model.version,
					branding: model.branding,
					update: model.update,
					introStart: model.introStart,
					tip: () => welcomeTip({ nagRoll: 1, tipRoll: 0, preset: "unicode", tern: false }),
					keys: () => ({ preset: "unicode", platform: "linux" }),
				}),
			);
			for (const [locale, greeting, tip] of [
				["en", "Welcome back!", "Tired of typing"],
				["es", "¡Te damos la bienvenida!", "¿Ya te cansaste"],
			] as const) {
				setDisplayLocale(locale);
				const card = nodes()[0]!;
				const rows = paintNode(env, card, 80).rows;
				const native = JSON.stringify(describeTree(card, env));
				expect(rows.every(row => visibleWidth(row) <= 80)).toBe(true);
				for (const text of [greeting, tip]) {
					expect(Bun.stripANSI(rows.join("\n"))).toContain(text);
					expect(native).toContain(text);
				}
			}
		} finally {
			dispose();
			setDisplayLocale(previous);
		}
	});
});
