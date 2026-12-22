import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	FrontmatterSidecarError,
	frontmatterSidecarPath,
	parseFrontmatter,
	parseFrontmatterFile,
	removeSyncWithRetries,
	replaceFrontmatterBody,
	saveFrontmatterFile,
} from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";

describe("frontmatter TOML sidecar", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "frontmatter-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		removeSyncWithRetries(dir);
	});

	it("maps only the final .md or .mdc extension", () => {
		expect(frontmatterSidecarPath("/a/review.prompt.md")).toBe("/a/review.prompt.toml");
		expect(frontmatterSidecarPath("/a/SKILL.md")).toBe("/a/SKILL.toml");
		expect(frontmatterSidecarPath("/a/rule.mdc")).toBe("/a/rule.toml");
		expect(frontmatterSidecarPath("/a/tool.json")).toBeUndefined();
		expect(frontmatterSidecarPath("embedded:task.md")).toBeUndefined();
		expect(frontmatterSidecarPath("draft.md")).toBeUndefined();
	});

	it("is exactly parseFrontmatter when no sidecar exists", () => {
		const file = path.join(dir, "agent.md");
		const content = "---\nname: yaml-agent\nthinking-level: high\n---\n\nBody text\n";
		fs.writeFileSync(file, content);
		expect(parseFrontmatterFile(file, content)).toEqual(parseFrontmatter(content, { source: file }));
	});

	it("replaces the whole frontmatter and keeps body bytes after the fence", () => {
		const file = path.join(dir, "agent.md");
		const content = "---\r\nname: yaml-agent\r\nstale: true\r\n---\r\n\r\n  code  \r\n";
		fs.writeFileSync(file, content);
		fs.writeFileSync(path.join(dir, "agent.toml"), 'name = "toml-agent"\nthinking-level = "low"\n');
		const parsed = parseFrontmatterFile(file, content);
		expect(parsed.frontmatter).toEqual({ name: "toml-agent", thinkingLevel: "low" });
		expect(parsed.body).toBe("\r\n  code  \r\n");
		expect(parsed.sidecarPath).toBe(path.join(dir, "agent.toml"));
	});

	it("keeps sidecar keys verbatim under rawKeys", () => {
		const file = path.join(dir, "SKILL.md");
		fs.writeFileSync(file, "Body only\n");
		fs.writeFileSync(path.join(dir, "SKILL.toml"), 'name = "x"\nallowed-tools = "Read"\n');
		const parsed = parseFrontmatterFile(file, "Body only\n", { rawKeys: true });
		expect(parsed.frontmatter).toEqual({ name: "x", "allowed-tools": "Read" });
		expect(parsed.body).toBe("Body only\n");
	});

	it("ignores a broken YAML fence beside a valid sidecar", () => {
		const file = path.join(dir, "cmd.md");
		const content = "---\nname: [unclosed\n---\nRun it\n";
		fs.writeFileSync(file, content);
		fs.writeFileSync(path.join(dir, "cmd.toml"), 'description = "From TOML"\n');
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const parsed = parseFrontmatterFile(file, content, { level: "fatal" });
		expect(parsed).toMatchObject({ frontmatter: { description: "From TOML" }, body: "Run it\n" });
		expect(warn).not.toHaveBeenCalled();
	});

	for (const level of ["fatal", "warn", "off"] as const) {
		it(`fails closed on invalid TOML at level ${level}`, () => {
			const file = path.join(dir, "agent.md");
			const content = "---\nname: yaml-agent\n---\nBody\n";
			fs.writeFileSync(file, content);
			fs.writeFileSync(path.join(dir, "agent.toml"), "name = \n");
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			expect(() => parseFrontmatterFile(file, content, { level })).toThrow(FrontmatterSidecarError);
			expect(warn).toHaveBeenCalledTimes(level === "off" ? 0 : 1);
		});
	}

	it("reports an ambiguous .md/.mdc pair instead of guessing", () => {
		const md = path.join(dir, "rule.md");
		fs.writeFileSync(md, "---\nglobs: a\n---\nmd body\n");
		fs.writeFileSync(path.join(dir, "rule.mdc"), "---\nglobs: b\n---\nmdc body\n");
		fs.writeFileSync(path.join(dir, "rule.toml"), 'globs = "c"\n');
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(() => parseFrontmatterFile(md, "md body\n")).toThrow(/Ambiguous frontmatter sidecar/);
		expect(() => parseFrontmatterFile(path.join(dir, "rule.mdc"), "mdc body\n")).toThrow(/Ambiguous/);
	});

	it("replaces a body while keeping the fence and surrounding whitespace", () => {
		const content = "---\r\nname: keep\r\n---\r\n\r\nold body\r\n";
		expect(replaceFrontmatterBody(content, "old body")).toBe(content);
		expect(replaceFrontmatterBody(content, "new body")).toBe("---\r\nname: keep\r\n---\r\n\r\nnew body\r\n");
		expect(replaceFrontmatterBody("plain\n", "next")).toBe("next\n");
	});

	it("saves metadata to the sidecar and leaves the Markdown fence untouched", async () => {
		const file = path.join(dir, "agent.md");
		const sidecar = path.join(dir, "agent.toml");
		const fence = "---\nname: yaml-agent\ndescription: stale\n---\n";
		fs.writeFileSync(file, `${fence}\nOld prompt\n`);
		fs.writeFileSync(sidecar, '# keep me\nname = "toml-agent"\ndescription = "old"\n');
		await saveFrontmatterFile(file, {
			frontmatter: { name: "toml-agent", description: "new" },
			body: "New prompt",
			document: "---\nname: toml-agent\ndescription: new\n---\n\nNew prompt\n",
		});
		expect(fs.readFileSync(file, "utf8")).toBe(`${fence}\nNew prompt\n`);
		const toml = fs.readFileSync(sidecar, "utf8");
		expect(toml).toContain("# keep me");
		expect(Bun.TOML.parse(toml)).toEqual({ name: "toml-agent", description: "new" });
	});

	it("writes the whole document and creates no sidecar without one", async () => {
		const file = path.join(dir, "agent.md");
		const document = "---\nname: a\n---\n\nPrompt\n";
		await saveFrontmatterFile(file, { frontmatter: { name: "a" }, body: "Prompt", document });
		expect(fs.readFileSync(file, "utf8")).toBe(document);
		expect(fs.existsSync(path.join(dir, "agent.toml"))).toBe(false);
	});
});
