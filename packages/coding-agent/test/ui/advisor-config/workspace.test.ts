import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWatchdogConfigFile, saveWatchdogConfigFile } from "../../../src/advisor/config";
import { AdvisorWorkspace } from "../../../src/ui/overlays/advisor-config/workspace";

it("keeps exact-file gates, unknown fields and independent parked identities until explicit Apply", async () => {
	const dir = await mkdtemp(join(tmpdir(), "advisor-workspace-"));
	try {
		const loadFile = loadWatchdogConfigFile;
		const files = await Promise.all(
			(["user", "project", "project-omp"] as const).map(async scope => {
				const path = join(dir, scope + ".yml");
				await writeFile(
					path,
					"enabled: false\nadvisors:\n  - name: Reviewer\n    id: " +
						scope +
						"\n    instructions: Keep me\n    future: retained\n",
				);
				return { path, scope, doc: await loadFile(path) };
			}),
		);
		let applies = 0;
		const workspace = new AdvisorWorkspace(files, {
			loadFile,
			saveFile: saveWatchdogConfigFile,
			apply: async () => {
				applies++;
			},
		});
		const [user, root, nested] = files;
		await workspace.toggle(nested!);
		expect(nested!.doc.enabled).not.toBe(false);
		expect(root!.doc.enabled).toBe(false);
		expect(await workspace.bulk("project", "disable")).toBe(2);
		expect(root!.doc.advisors[0]!.enabled).toBe(false);
		expect(root!.doc.enabled).toBe(false);
		expect(user!.doc.advisors[0]!.enabled).not.toBe(false);
		await expect(workspace.copy(root!, root!.doc.advisors[0]!, nested!.path)).rejects.toThrow();
		const { draft, index } = await workspace.copy(user!, user!.doc.advisors[0]!, nested!.path);
		expect(draft.advisors[index]).toMatchObject({
			name: "Reviewer (copy)",
			enabled: false,
			parkedCopy: true,
			instructions: "Keep me",
		});
		expect(draft.advisors[index]!.id).not.toBe("user");
		draft.advisors[index]!.name = "Unsaved";
		expect(nested!.doc.advisors[index]!.name).toBe("Reviewer (copy)");
		expect(await readFile(nested!.path, "utf8")).toContain("future: retained");
		expect(applies).toBe(0);
		expect(workspace.pendingApply).toBe(true);
		await workspace.apply();
		expect(applies).toBe(1);
		expect(workspace.pendingApply).toBe(false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
