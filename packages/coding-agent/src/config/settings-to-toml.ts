import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getAgentDir,
	getProjectAgentDir,
	getSessionsDir,
	isEexist,
	isEnoent,
	MAIN_CONFIG_FILENAMES,
} from "@oh-my-pi/pi-utils";
import { isAlias, isMap, isNode, isScalar, isSeq, parseAllDocuments } from "yaml";
import { writeFileAtomically } from "../utils/atomic-file";
import { CONFIG_TOML, SETTINGS_TOML, stringifySettingsToml, tomlSiblingPath } from "./settings-toml";

export interface TomlConversionDiagnostic {
	path: string;
	message: string;
}

export interface TomlConversion {
	content: string;
	diagnostics: TomlConversionDiagnostic[];
}

/** `mapping` is every table-rooted family; `secrets` is the root-array file stored under a `secrets` key. */
type YamlRootShape = "mapping" | "secrets";

/** Convert the original YAML document, never a registry or normalized settings projection. */
export function convertSettingsYamlToToml(source: string): TomlConversion {
	return convertYamlToToml(source, "mapping");
}

/** `secrets.yml` is a root array; TOML needs a table root, so the entries live under `secrets`. */
export function convertSecretsYamlToToml(source: string): TomlConversion {
	return convertYamlToToml(source, "secrets");
}

/** A whole `---` line (trailing blanks allowed); a `----` horizontal rule is not a fence. */
const FENCE_LINE = /^---[ \t]*$/;

/**
 * The YAML inside a markdown file's leading frontmatter fence, or `undefined` when there is none.
 * The block ends at the first exact closing line, so nothing from the body is ever included.
 */
function frontmatterYaml(source: string): string | undefined {
	const lines = source.replace(/\r\n?/g, "\n").split("\n");
	if (!FENCE_LINE.test(lines[0] ?? "")) return undefined;
	const close = lines.findIndex((line, index) => index > 0 && FENCE_LINE.test(line));
	return close === -1 ? undefined : lines.slice(1, close).join("\n");
}

/**
 * Convert the YAML between a markdown file's leading `---` fences. Keys are kept
 * as written; the body is not part of the sidecar.
 */
export function convertFrontmatterToToml(source: string): TomlConversion {
	const yaml = frontmatterYaml(source);
	if (yaml === undefined) throw new Error("/: markdown file has no YAML frontmatter to convert");
	return convertYamlToToml(yaml, "mapping");
}

function emptyRoot(shape: YamlRootShape): Record<string, unknown> {
	return shape === "secrets" ? { secrets: [] } : {};
}

function convertYamlToToml(source: string, shape: YamlRootShape): TomlConversion {
	const diagnostics: TomlConversionDiagnostic[] = [];
	const documents = parseAllDocuments(source);
	if (documents.length > 1) throw new Error("/: multiple YAML documents cannot be converted to one settings table");
	const document = documents[0];
	if (!document) return { content: stringifySettingsToml(emptyRoot(shape)), diagnostics };
	if (document.errors.length) {
		// yaml error messages can quote source lines containing credentials.
		throw new Error(`/: invalid YAML (${document.errors.map(error => error.code).join(", ")}); no TOML was written`);
	}
	const report = (pointer: string, message: string) => diagnostics.push({ path: pointer || "/", message });
	const ancestors = new Set<unknown>();
	if (document.commentBefore || document.comment) report("/", "YAML comments are not carried over");
	function inspect(node: unknown, pointer: string): void {
		if (!isNode(node)) return;
		if (node.commentBefore || node.comment) report(pointer, "YAML comments are not carried over");
		if (isAlias(node)) {
			if (ancestors.has(node.resolve(document)))
				throw new Error(`${pointer}: cyclic YAML aliases cannot be represented`);
			report(pointer, "YAML alias expanded; shared reference identity is not carried over");
			return;
		}
		if (
			node.tag &&
			![
				"tag:yaml.org,2002:str",
				"tag:yaml.org,2002:int",
				"tag:yaml.org,2002:float",
				"tag:yaml.org,2002:bool",
				"tag:yaml.org,2002:null",
				"tag:yaml.org,2002:map",
				"tag:yaml.org,2002:seq",
			].includes(node.tag)
		) {
			throw new Error(`${pointer || "/"}: YAML custom tags and date/time tags cannot be represented exactly`);
		}
		if ((isScalar(node) || isMap(node) || isSeq(node)) && node.anchor)
			report(pointer, "YAML anchor syntax is not carried over");
		if (isScalar(node) && node.value === null) report(pointer, "Explicit null encoded with NeoPi null-path metadata");
		ancestors.add(node);
		if (isMap(node)) {
			for (const pair of node.items) {
				if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
					throw new Error(`${pointer || "/"}: non-string YAML mapping keys cannot be represented as TOML keys`);
				}
				const child = `${pointer}/${pair.key.value.replaceAll("~", "~0").replaceAll("/", "~1")}`;
				inspect(pair.key, child);
				inspect(pair.value, child);
			}
		} else if (isSeq(node)) node.items.forEach((entry, index) => inspect(entry, `${pointer}/${index}`));
		ancestors.delete(node);
	}
	inspect(document.contents, "");
	if (document.warnings.length)
		throw new Error("/: YAML has unsupported or ambiguous constructs; no TOML was written");
	if (shape === "secrets") {
		if (document.contents !== null && !isSeq(document.contents))
			throw new Error("/: secrets YAML must contain an array at the document root");
	} else if (document.contents !== null && !isMap(document.contents))
		throw new Error("/: settings YAML must contain a mapping at the document root");
	// The AST reports source-level losses; Bun owns the effective settings
	// values, including merge-key expansion, exactly as in Settings.
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(source);
	} catch {
		throw new Error("/: the settings YAML reader rejected this document; no TOML was written");
	}
	const root = shape === "secrets" ? { secrets: parsed ?? [] } : ((parsed ?? {}) as Record<string, unknown>);
	return { content: stringifySettingsToml(root), diagnostics };
}

export interface SettingsTomlConversionResult {
	sourcePath: string;
	targetPath: string;
	diagnostics: TomlConversionDiagnostic[];
}

const MARKDOWN_EXTENSIONS = [".md", ".mdc"];
const YAML_EXTENSIONS = [".yml", ".yaml"];
const SECRETS_YAML = "secrets.yml";

/** Where `convertSettingsFileToToml` publishes `sourcePath`. Main settings keep the fixed `config.toml` name. */
function conversionTargetPath(sourcePath: string): string {
	const extension = path.extname(sourcePath);
	if (MARKDOWN_EXTENSIONS.includes(extension)) return `${sourcePath.slice(0, -extension.length)}.toml`;
	if ((MAIN_CONFIG_FILENAMES as readonly string[]).includes(path.basename(sourcePath)))
		return path.join(path.dirname(sourcePath), CONFIG_TOML);
	return tomlSiblingPath(sourcePath);
}

/**
 * Explicit conversion only. The source is retained; later saves use the TOML sibling.
 * The filename selects the shape: markdown frontmatter, the secrets array, or a mapping.
 */
export async function convertSettingsFileToToml(
	filePath: string,
	options: { force?: boolean } = {},
): Promise<SettingsTomlConversionResult> {
	const sourcePath = path.resolve(filePath);
	const basename = path.basename(sourcePath);
	const extension = path.extname(basename);
	const markdown = MARKDOWN_EXTENSIONS.includes(extension);
	if (!markdown && !YAML_EXTENSIONS.includes(extension)) {
		throw new Error(
			"Only .yml or .yaml config files and .md or .mdc files with YAML frontmatter are supported by this converter",
		);
	}
	const targetPath = conversionTargetPath(sourcePath);
	if (markdown) {
		// The frontmatter reader rejects X.toml outright when both X.md and X.mdc exist.
		const twin = `${sourcePath.slice(0, -extension.length)}${extension === ".md" ? ".mdc" : ".md"}`;
		if (await Bun.file(twin).exists()) {
			throw new Error(`Refusing to write ${targetPath}: ${path.basename(twin)} also exists and would share it`);
		}
	}
	if ((MAIN_CONFIG_FILENAMES as readonly string[]).includes(basename)) {
		const legacy = path.join(path.dirname(sourcePath), SETTINGS_TOML);
		try {
			await Bun.file(legacy).text();
			throw new Error(
				`Legacy overlay exists: ${legacy}. Reconcile or move it before creating ${targetPath}; --force does not discard a legacy overlay.`,
			);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	const source = await Bun.file(sourcePath).text();
	const converted = markdown
		? convertFrontmatterToToml(source)
		: basename === SECRETS_YAML
			? convertSecretsYamlToToml(source)
			: convertSettingsYamlToToml(source);
	// A target symlinked to its own source would let --force replace the source bytes.
	if ((await canonicalPath(targetPath)) === (await canonicalPath(sourcePath))) {
		throw new Error(`Refusing to write ${targetPath}: it resolves to the source file ${sourcePath}`);
	}
	try {
		await writeFileAtomically(targetPath, converted.content, { noReplace: !options.force });
	} catch (error) {
		if (isEexist(error)) throw new Error(`Refusing to overwrite ${targetPath}; use --force to replace it`);
		throw error;
	}
	return { sourcePath, targetPath, diagnostics: converted.diagnostics };
}

/** No file argument converts the selected user YAML and the current native project YAML, when present. */
export async function convertMainSettingsToToml(
	options: {
		file?: string;
		force?: boolean;
		agentDir?: string;
		cwd?: string;
	} = {},
): Promise<SettingsTomlConversionResult[]> {
	if (options.file) return [await convertSettingsFileToToml(options.file, options)];
	const sources: string[] = [];
	for (const directory of [options.agentDir ?? getAgentDir(), getProjectAgentDir(options.cwd ?? process.cwd())]) {
		for (const filename of MAIN_CONFIG_FILENAMES) {
			const sourcePath = path.resolve(directory, filename);
			try {
				await Bun.file(sourcePath).text();
				if (!sources.includes(sourcePath)) sources.push(sourcePath);
				break;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
	}
	if (!sources.length)
		throw new Error("No user or project main settings YAML found. Pass a config.yml or config.yaml path explicitly.");
	const results: SettingsTomlConversionResult[] = [];
	for (const source of sources) {
		try {
			results.push(await convertSettingsFileToToml(source, options));
		} catch (error) {
			if (!results.length) throw error;
			const published = results.flatMap(result => [
				`Already converted ${result.sourcePath} -> ${result.targetPath}`,
				...result.diagnostics.map(diagnostic => `${result.sourcePath} ${diagnostic.path}: ${diagnostic.message}`),
			]);
			throw new Error([error instanceof Error ? error.message : "TOML conversion failed", ...published].join("\n"));
		}
	}
	return results;
}

/** Canonical location of a path, following a symlink at the leaf when one exists. */
async function canonicalPath(filePath: string): Promise<string> {
	try {
		return await fs.realpath(filePath);
	} catch (error) {
		if (isEnoent(error)) return path.resolve(filePath);
		throw error;
	}
}
/** Families `--all` looks for directly in each config directory. */
const FAMILY_STEMS: readonly { stem: string; extensions: readonly string[] }[] = [
	{ stem: "models", extensions: YAML_EXTENSIONS },
	{ stem: "WATCHDOG", extensions: YAML_EXTENSIONS },
	{ stem: "keybindings", extensions: YAML_EXTENSIONS },
	{ stem: "lsp", extensions: YAML_EXTENSIONS },
	{ stem: ".lsp", extensions: YAML_EXTENSIONS },
	{ stem: "dap", extensions: YAML_EXTENSIONS },
	{ stem: ".dap", extensions: YAML_EXTENSIONS },
	{ stem: "secrets", extensions: [".yml"] },
];

/** Markdown the harness reads frontmatter from, relative to a config directory. */
const FRONTMATTER_GLOBS = [
	"*.md",
	"agents/**/*.md",
	"commands/**/*.md",
	"prompts/**/*.md",
	"instructions/**/*.md",
	"rules/**/*.{md,mdc}",
	"skills/**/SKILL.md",
];

export interface TomlConversionFailure {
	sourcePath: string;
	message: string;
}

export interface TomlFamilyConversionReport {
	converted: SettingsTomlConversionResult[];
	failures: TomlConversionFailure[];
}

async function scan(directory: string, pattern: string): Promise<string[]> {
	const found: string[] = [];
	try {
		for await (const entry of new Bun.Glob(pattern).scan({ cwd: directory, dot: false, onlyFiles: true })) {
			found.push(path.join(directory, entry));
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return found.sort();
}

/**
 * Convert every recognized family file in the user agent directory (including session
 * `settings.yml` sidecars) and the current project agent directory. Markdown without
 * frontmatter and missing files are skipped; one failure does not stop the rest.
 */
export async function convertAllFamiliesToToml(
	options: { force?: boolean; agentDir?: string; cwd?: string } = {},
): Promise<TomlFamilyConversionReport> {
	const report: TomlFamilyConversionReport = { converted: [], failures: [] };
	const agentDir = path.resolve(options.agentDir ?? getAgentDir());
	const directories = [agentDir, path.resolve(getProjectAgentDir(options.cwd ?? process.cwd()))];
	const convert = async (sourcePath: string): Promise<void> => {
		try {
			report.converted.push(await convertSettingsFileToToml(sourcePath, options));
		} catch (error) {
			report.failures.push({
				sourcePath,
				message: error instanceof Error ? error.message : "TOML conversion failed",
			});
		}
	};
	const candidates: string[] = [];
	for (const directory of directories.filter((entry, index, all) => all.indexOf(entry) === index)) {
		// Main settings read the first existing name, as the no-argument conversion does.
		for (const filename of MAIN_CONFIG_FILENAMES) {
			const sourcePath = path.join(directory, filename);
			if (!(await Bun.file(sourcePath).exists())) continue;
			candidates.push(sourcePath);
			break;
		}
		for (const { stem, extensions } of FAMILY_STEMS) {
			for (const extension of extensions) {
				const sourcePath = path.join(directory, `${stem}${extension}`);
				if (await Bun.file(sourcePath).exists()) candidates.push(sourcePath);
			}
		}
		for (const pattern of FRONTMATTER_GLOBS) {
			for (const sourcePath of await scan(directory, pattern)) {
				if (frontmatterYaml(await Bun.file(sourcePath).text()) !== undefined) candidates.push(sourcePath);
			}
		}
	}
	// A session sidecar lives in `<session>/settings.yml` beside `<session>.jsonl`; other
	// `settings.yml` files under the tree (local:// artifacts) are not settings.
	for (const sourcePath of await scan(getSessionsDir(agentDir), "**/settings.yml")) {
		if (await Bun.file(`${path.dirname(sourcePath)}.jsonl`).exists()) candidates.push(sourcePath);
	}
	// Two sources publishing one TOML file (models.yml and models.yaml, or models.md beside
	// models.yml): which one the harness reads differs per family, so the owner picks.
	const byTarget = new Map<string, string[]>();
	for (const candidate of candidates) {
		const target = conversionTargetPath(candidate);
		const sources = byTarget.get(target) ?? [];
		if (!sources.includes(candidate)) sources.push(candidate);
		byTarget.set(target, sources);
	}
	for (const sources of byTarget.values()) {
		if (sources.length === 1) await convert(sources[0]);
		else
			report.failures.push({
				sourcePath: sources[0],
				message: `${sources.map(entry => path.basename(entry)).join(" and ")} both exist; pass the one to convert explicitly`,
			});
	}
	return report;
}
