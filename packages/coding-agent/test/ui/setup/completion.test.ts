import { expect, test } from "bun:test";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { ALL_SCENES, OUTRO_MS, SetupWizard, type SetupWizardModel } from "../../../src/ui/setup/wizard";
import { fakeHost } from "./host";

test("setup hands off once even if the clock ticks again before unmount", () => {
	createRoot(dispose => {
		const now = signal(0);
		let model: SetupWizardModel | undefined;
		let completed = 0;
		try {
			resolveChildren(
				SetupWizard({
					host: fakeHost(),
					scenes: ALL_SCENES.slice(-1),
					version: "test",
					rows: () => 24,
					now,
					onDone: () => completed++,
					ref: value => {
						model = value;
					},
				}),
			)();
			if (!model) throw new Error("Wizard did not mount");
			model.skipSplash();
			expect(model.phase().kind).toBe("scene");
			model.advance("skipped");
			expect(model.phase().kind).toBe("outro");
			now.set(OUTRO_MS - 1);
			expect(completed).toBe(0);
			now.set(OUTRO_MS);
			expect(completed).toBe(1);
			now.set(OUTRO_MS + 1);
			expect(completed).toBe(1);
		} finally {
			dispose();
		}
	});
});
