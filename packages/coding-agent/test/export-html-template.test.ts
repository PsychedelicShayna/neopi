import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import type { BunPlugin } from "bun";
import { getTemplate, resolveBundledHtmlAssetPath } from "../src/export/html/index";
import vendorNotices from "../src/export/html/vendor/NOTICE" with { type: "text" };
import viewerAsset from "../src/export/html/viewer.generated.json" with { type: "json" };

const bundleDistUrl = new URL("../scripts/bundle-dist.ts", import.meta.url).href;
const probePath = path.resolve(import.meta.dir, "fixtures", "html-export-template-probe.ts");
const packageDir = path.resolve(import.meta.dir, "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-html-template-"));
const unrelatedCwd = path.join(tempRoot, "unrelated-cwd");
const bundleDir = path.join(tempRoot, "bundle");
const compiledPath = path.join(tempRoot, "compiled-template-probe");
let bundlePath: string;
const dependencyStubs: Record<string, string> = {
	"@oh-my-pi/omp-stats/trace":
		'export const buildSessionTraceFromSnapshots = () => { throw new Error("Trace assembly is outside the template probe"); };',
	"@oh-my-pi/pi-utils": 'export const APP_NAME = "npi"; export const isEnoent = err => err?.code === "ENOENT";',
	"../../ui/theme/service":
		"export const getResolvedThemeColors = async () => ({}); export const getThemeExportColors = async () => ({});",
	"../../session/sub-sessions": "export const collectSubSessions = async () => ({});",
	"../../session/session-manager":
		"export class SessionManager { static async open() { return new SessionManager(); } }",
};
const focusedBundlePlugin: BunPlugin = {
	name: "html-template-focused-bundle",
	setup(build) {
		build.onResolve({ filter: /.*/ }, args =>
			dependencyStubs[args.path] === undefined ? undefined : { path: args.path, namespace: "template-probe-stub" },
		);
		build.onLoad({ filter: /.*/, namespace: "template-probe-stub" }, args => ({
			contents: dependencyStubs[args.path]!,
			loader: "js",
		}));
	},
};

async function spawn(command: string[], cwd = unrelatedCwd) {
	const proc = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

async function runProbe(command: string[]): Promise<string> {
	const { stdout, stderr, exitCode } = await spawn(command);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

/** Bundles the template probe with the focused stubs, returning its entry point. */
async function bundleProbe(outdir: string, define?: Record<string, string>): Promise<string> {
	const bundle = await Bun.build({
		entrypoints: [probePath],
		outdir,
		target: "bun",
		plugins: [focusedBundlePlugin],
		define,
	});
	if (!bundle.success) throw new AggregateError(bundle.logs, "Template probe bundle failed");
	return bundle.outputs.find(output => output.kind === "entry-point")!.path;
}

const bundledDefine = { "process.env.PI_BUNDLED": '"true"' };

beforeAll(async () => {
	await fs.mkdir(unrelatedCwd);
	bundlePath = await bundleProbe(bundleDir, bundledDefine);
	const compiled = await Bun.build({
		entrypoints: [probePath],
		target: "bun",
		plugins: [focusedBundlePlugin],
		define: bundledDefine,
		compile: { outfile: compiledPath },
	});
	if (!compiled.success) throw new AggregateError(compiled.logs, "Compiled template probe failed");
}, 120_000);

afterAll(async () => {
	await fs.rm(tempRoot, { recursive: true, force: true });
});

describe("HTML export template", () => {
	test("source exports embed the viewer and both libraries from an unrelated directory", async () => {
		const html = getTemplate();
		const { document } = parseHTML(html);
		expect(document.querySelectorAll("script[src]")).toHaveLength(0);
		expect(document.querySelector("#third-party-notices pre")?.textContent).toBe(vendorNotices);
		expect(html).toBe(await runProbe([process.execPath, probePath]));
	});

	// merge-quarantine: NeoPi embeds the viewer at build time instead of resolving a development asset.
	test.skip("source exports explain how to generate a missing development viewer", async () => {
		const checkoutDir = path.join(tempRoot, "checkout", "packages", "coding-agent", "src", "export", "html");
		await Bun.write(path.join(checkoutDir, "shell.html"), "checkout marker");
		const { stderr, exitCode } = await spawn([process.execPath, await bundleProbe(checkoutDir)]);
		expect(exitCode).not.toBe(0);
		// Bun also prints the throwing source line, so read only the reported error.
		const reported = stderr.split("\n").find(line => line.startsWith("error: Development export viewer not found:"));
		expect(reported).toContain(
			path.join(tempRoot, "checkout", "packages", "coding-agent", "export-assets", viewerAsset.file),
		);
		expect(reported).toContain("Run bun gen:export-viewer");
		expect(reported).toContain("packages/collab-web/scripts/build-export-viewer.ts");
	});

	test("resolves file-loader assets without parsing Windows drive letters as URLs", () => {
		expect(resolveBundledHtmlAssetPath("C:\\exports\\viewer.js", "/module")).toBe("C:\\exports\\viewer.js");
		expect(resolveBundledHtmlAssetPath("/exports/viewer.js", "/module")).toBe("/exports/viewer.js");
		expect(resolveBundledHtmlAssetPath("viewer.js", "/module")).toBe(path.resolve("/module", "viewer.js"));
	});

	test("packaged exports embed the same viewer without network scripts", async () => {
		const html = await runProbe([process.execPath, bundlePath]);
		const { document } = parseHTML(html);
		expect(document.querySelectorAll("script[src]")).toHaveLength(0);
		expect(html).toBe(getTemplate());
	});

	test("npm-style bundle and compiled binary export identical standalone HTML", async () => {
		const expected = await runProbe([process.execPath, bundlePath]);
		expect(await runProbe([compiledPath])).toBe(expected);
	});

	test("npm packages retain standalone sidecars but omit source-only viewer build inputs", async () => {
		const productionDir = path.join(tempRoot, "production-bundle");
		const staleAsset = path.join(productionDir, "template-stale.css");
		await Bun.write(staleAsset, "obsolete viewer sidecar");
		const runner = path.join(tempRoot, "bundle-dist-runner.ts");
		await Bun.write(
			runner,
			`import { bundleDist } from ${JSON.stringify(bundleDistUrl)};\nawait bundleDist(${JSON.stringify(productionDir)});\n`,
		);
		const { stdout, stderr, exitCode } = await spawn([process.execPath, runner], packageDir);
		expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
		expect(await Bun.file(staleAsset).exists()).toBe(false);

		const packRoot = path.join(tempRoot, "production-workspace");
		const packDir = path.join(packRoot, "packages", "coding-agent");
		const workspace: { workspaces: { packages: string[]; catalog: Record<string, string> } } = await Bun.file(
			path.resolve(packageDir, "../../package.json"),
		).json();
		workspace.workspaces.packages = ["packages/coding-agent"];
		await Bun.write(path.join(packRoot, "package.json"), JSON.stringify(workspace));
		await Bun.write(path.join(packRoot, "bun.lock"), Bun.file(path.resolve(packageDir, "../../bun.lock")));
		await Bun.write(path.join(packDir, "package.json"), Bun.file(path.join(packageDir, "package.json")));
		await fs.cp(productionDir, path.join(packDir, "dist"), { recursive: true });
		const hostedAssets = ["shell.html", "template.css", "template.js", "share-loader.js"];
		for (const name of ["template.html.txt", "viewer.generated.json", ...hostedAssets]) {
			const relative = path.join("src/export/html", name);
			await Bun.write(path.join(packDir, relative), Bun.file(path.join(packageDir, relative)));
		}
		const pack = await spawn([process.execPath, "pm", "pack", "--dry-run", "--ignore-scripts"], packDir);
		expect(pack.exitCode, pack.stderr).toBe(0);
		const packed = Array.from(pack.stdout.matchAll(/^packed \S+ (.+)$/gm), match => match[1]);
		expect(packed).toContain("src/export/html/template.html.txt");
		expect(packed).toContain("src/export/html/viewer.generated.json");
		for (const name of hostedAssets) expect(packed).not.toContain(`src/export/html/${name}`);
		expect(packed.filter(file => /^dist\/(template-|tool-views\.|marked\.|highlight\.)/.test(file))).toEqual([]);
	}, 60_000);
});
