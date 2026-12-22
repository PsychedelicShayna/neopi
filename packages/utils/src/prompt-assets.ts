import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, getProjectAgentDir, getProjectDir } from "./dirs";
import { isEnoent, isEnotdir } from "./fs-error";
import * as logger from "./logger";
import { LRUCache } from "./lru";
import { compile, render, renderTracked, type TemplateContext, type TrackedRender } from "./prompt";
import { parseTemplate, TemplateSyntaxError } from "./template";

export type PromptAssetSource = "project" | "user" | "bundled";

export interface PromptAssetOptions {
	cwd?: string;
	agentDir?: string;
	kind?: "core" | "notice";
	/** Inspect only this builtin-prompts root, rather than the runtime precedence chain. */
	root?: string;
	source?: "project" | "user";
}

export interface ResolvedPromptAsset {
	text: string;
	source: PromptAssetSource;
	path?: string;
	hash: string;
	bundledHash: string;
}

export interface PromptAssetProvenance extends Omit<ResolvedPromptAsset, "text"> {
	id: string;
}

interface CachedOverride {
	mtime: number;
	ctime: number;
	size: number;
	ino: number;
	text: string;
	hash: string;
	checked: boolean;
	error?: TemplateSyntaxError;
	warned: boolean;
}

interface ObservedAsset {
	cwd: string;
	agentDir: string;
	asset: PromptAssetProvenance;
}

const overrides = new LRUCache<string, CachedOverride>({
	max: 256,
	maxSize: 8 * 1024 * 1024,
	sizeCalculation: entry => Math.max(1, entry.text.length * 2),
});
const bundledHashes = new LRUCache<string, string>({
	max: 256,
	maxSize: 8 * 1024 * 1024,
	sizeCalculation: (_hash, text) => Math.max(1, text.length * 2),
});
const observedAssets = new LRUCache<string, ObservedAsset>({ max: 1024 });
const validatedIds = new Set<string>();
const MAX_VALIDATED_IDS = 2048;

/** Filesystem lookups memoized for the synchronous extent of one {@link withPromptAssetBatch} call. */
interface PromptAssetBatch {
	roots: Map<string, boolean>;
	overrides: Map<string, CachedOverride | undefined>;
}

let activeBatch: PromptAssetBatch | undefined;

/**
 * Run one prompt-assembly pass (a system-prompt render, a tool-description
 * collection) against a single snapshot of the `builtin-prompts` roots.
 *
 * Inside `fn`, each root's existence and each override file are stat'ed at most
 * once, so a pass resolving dozens of assets with no override roots costs one
 * stat per root instead of one per asset and root. Only the synchronous extent
 * of `fn` is covered: the snapshot ends when `fn` returns, before any awaited
 * continuation runs, and every resolution outside a batch reads the disk afresh.
 * Nested calls join the outer batch.
 */
export function withPromptAssetBatch<T>(fn: () => T): T {
	if (activeBatch) return fn();
	activeBatch = { roots: new Map(), overrides: new Map() };
	try {
		return fn();
	} finally {
		activeBatch = undefined;
	}
}

/** Whether `root` is a directory, memoized per batch. Outside a batch the per-file stat answers it instead. */
function batchRootExists(batch: PromptAssetBatch, root: string): boolean {
	const cached = batch.roots.get(root);
	if (cached !== undefined) return cached;
	let exists = false;
	try {
		exists = fs.statSync(root).isDirectory();
	} catch (error) {
		if (!isEnoent(error) && !isEnotdir(error)) throw error;
	}
	batch.roots.set(root, exists);
	return exists;
}

/** Stable SHA-256 hex digest, shared by manifests and runtime provenance. */
export function hashPromptAsset(text: string): string {
	const cached = bundledHashes.get(text);
	if (cached !== undefined) return cached;
	const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
	bundledHashes.set(text, hash);
	return hash;
}

function validateId(id: string): void {
	if (validatedIds.has(id)) return;
	if (
		!id ||
		/[\\:\u0000-\u001f\u007f]/.test(id) ||
		id.split("/").some(segment => !segment || segment === "." || segment === "..")
	) {
		throw new TypeError(`Prompt asset id must be a safe relative path: ${JSON.stringify(id)}`);
	}
	if (validatedIds.size >= MAX_VALIDATED_IDS) validatedIds.clear();
	validatedIds.add(id);
}

function readOverride(file: string, batch: PromptAssetBatch | undefined): CachedOverride | undefined {
	if (batch?.overrides.has(file)) return batch.overrides.get(file);
	const entry = statOverride(file);
	batch?.overrides.set(file, entry);
	return entry;
}

function statOverride(file: string): CachedOverride | undefined {
	try {
		const stat = fs.statSync(file);
		const cached = overrides.get(file);
		if (
			cached &&
			cached.mtime === stat.mtimeMs &&
			cached.ctime === stat.ctimeMs &&
			cached.size === stat.size &&
			cached.ino === stat.ino
		)
			return cached;
		const text = fs.readFileSync(file, "utf8");
		const entry: CachedOverride = {
			mtime: stat.mtimeMs,
			ctime: stat.ctimeMs,
			size: stat.size,
			ino: stat.ino,
			text,
			hash: hashPromptAsset(text),
			checked: false,
			warned: false,
		};
		overrides.set(file, entry);
		return entry;
	} catch (error) {
		overrides.delete(file);
		if (isEnoent(error) || isEnotdir(error)) return undefined;
		throw error;
	}
}

function bundledAsset(bundled: string, bundledHash?: string): ResolvedPromptAsset {
	const hash = bundledHash ?? hashPromptAsset(bundled);
	return { text: bundled, source: "bundled", hash, bundledHash: hash };
}

interface LoadedAsset {
	asset: ResolvedPromptAsset;
	entry?: CachedOverride;
}

function loadAsset(
	id: string,
	bundled: string,
	options: PromptAssetOptions,
	batch: PromptAssetBatch | undefined,
): LoadedAsset {
	validateId(id);
	const bundledHash = hashPromptAsset(bundled);
	const roots: { root: string; source: "project" | "user" }[] =
		options.root !== undefined
			? [{ root: path.resolve(options.root), source: options.source ?? "user" }]
			: [
					{
						root: path.join(getProjectAgentDir(options.cwd ?? getProjectDir()), "builtin-prompts"),
						source: "project",
					},
					{ root: path.join(options.agentDir ?? getAgentDir(), "builtin-prompts"), source: "user" },
				];
	for (const { root, source } of roots) {
		if (batch && !batchRootExists(batch, root)) continue;
		const file = path.join(root, id);
		const entry = readOverride(file, batch);
		if (entry) return { asset: { text: entry.text, source, path: file, hash: entry.hash, bundledHash }, entry };
	}
	return { asset: bundledAsset(bundled, bundledHash) };
}

/** Read effective template source, including malformed overrides, for inspection and validation. */
export function inspectPromptAsset(id: string, bundled: string, options: PromptAssetOptions = {}): ResolvedPromptAsset {
	return loadAsset(id, bundled, options, undefined).asset;
}

/** Resolve one whole-file override. The bundled string remains unchanged when no override exists. */
export function resolvePromptAsset(id: string, bundled: string, options: PromptAssetOptions = {}): ResolvedPromptAsset {
	const cwd = path.resolve(options.cwd ?? getProjectDir());
	const agentDir = path.resolve(options.agentDir ?? getAgentDir());
	const { asset, entry } = loadAsset(id, bundled, { ...options, cwd, agentDir }, activeBatch);
	let effective = asset;
	if (entry && entry.text !== bundled) {
		if (!entry.checked) {
			try {
				parseTemplate(entry.text);
			} catch (error) {
				if (!(error instanceof TemplateSyntaxError)) throw error;
				entry.error = error;
			}
			entry.checked = true;
		}
		if (entry.error && options.kind !== "notice") {
			throw new TemplateSyntaxError(
				`invalid prompt override ${asset.path}: ${entry.error.message}`,
				entry.error.loc,
				entry.error.expression,
			);
		}
		if (entry.error) {
			if (!entry.warned) {
				logger.warn("Invalid prompt notice override; using bundled template", {
					id,
					path: asset.path,
					error: entry.error,
				});
				entry.warned = true;
			}
			effective = bundledAsset(bundled, asset.bundledHash);
		}
	}
	recordProvenance(id, effective, cwd, agentDir);
	return effective;
}

function recordProvenance(id: string, asset: ResolvedPromptAsset, cwd: string, agentDir: string): void {
	// Paths cannot contain NUL, so the joined key is unambiguous.
	const key = `${cwd}\0${agentDir}\0${id}`;
	const existing = observedAssets.get(key)?.asset;
	if (
		existing &&
		existing.source === asset.source &&
		existing.path === asset.path &&
		existing.hash === asset.hash &&
		existing.bundledHash === asset.bundledHash
	)
		return;
	const { text: _text, ...provenance } = asset;
	observedAssets.set(key, { cwd, agentDir, asset: { id, ...provenance } });
}

function renderFallback(
	id: string,
	bundled: string,
	asset: ResolvedPromptAsset,
	options: PromptAssetOptions,
	error: unknown,
): string {
	if (asset.source === "bundled") throw error;
	if (options.kind !== "notice") {
		throw new Error(
			`Failed rendering prompt override ${asset.path}: ${error instanceof Error ? error.message : String(error)}`,
			{
				cause: error,
			},
		);
	}
	const entry = asset.path ? overrides.get(asset.path) : undefined;
	if (!entry?.warned) {
		logger.warn("Failed rendering prompt notice override; using bundled template", { id, path: asset.path, error });
		if (entry) entry.warned = true;
	}
	recordProvenance(
		id,
		bundledAsset(bundled),
		path.resolve(options.cwd ?? getProjectDir()),
		path.resolve(options.agentDir ?? getAgentDir()),
	);
	return bundled;
}

/** Resolve and render with the ordinary prompt formatter, including notice render-error fallback. */
export function renderPromptAsset(
	id: string,
	bundled: string,
	context: TemplateContext = {},
	options: PromptAssetOptions = {},
): string {
	const asset = resolvePromptAsset(id, bundled, options);
	try {
		return render(asset.text, context);
	} catch (error) {
		return render(renderFallback(id, bundled, asset, options, error), context);
	}
}

/** Render effective asset text while tracking item ranges, with the same override/fallback policy as renderPromptAsset. */
export function renderPromptAssetTracked(
	id: string,
	bundled: string,
	context: TemplateContext,
	items: readonly object[],
	options: PromptAssetOptions = {},
): TrackedRender {
	const asset = resolvePromptAsset(id, bundled, options);
	try {
		return renderTracked(asset.text, context, items);
	} catch (error) {
		return renderTracked(renderFallback(id, bundled, asset, options, error), context, items);
	}
}

/** Resolve at compilation time and preserve the unformatted prompt.compile return contract. */
export function compilePromptAsset(
	id: string,
	bundled: string,
	options: PromptAssetOptions = {},
): (context: TemplateContext) => string {
	const cwd = path.resolve(options.cwd ?? getProjectDir());
	const agentDir = path.resolve(options.agentDir ?? getAgentDir());
	const resolvedOptions = { ...options, cwd, agentDir };
	const asset = resolvePromptAsset(id, bundled, resolvedOptions);
	const compiled = compile(asset.text);
	let fallbackUsed = false;
	return context => {
		try {
			const text = compiled(context);
			if (fallbackUsed) {
				recordProvenance(id, asset, cwd, agentDir);
				fallbackUsed = false;
			}
			return text;
		} catch (error) {
			const fallback = compile(renderFallback(id, bundled, asset, resolvedOptions, error))(context);
			fallbackUsed = true;
			return fallback;
		}
	};
}

/** Assets actually resolved in this project/profile, not merely inspected by CLI commands. */
export function getPromptAssetProvenance(options: { cwd?: string; agentDir?: string } = {}): PromptAssetProvenance[] {
	const cwd = path.resolve(options.cwd ?? getProjectDir());
	const agentDir = path.resolve(options.agentDir ?? getAgentDir());
	const result: PromptAssetProvenance[] = [];
	for (const observed of observedAssets.values()) {
		if (observed.cwd === cwd && observed.agentDir === agentDir) result.push({ ...observed.asset });
	}
	return result.sort((left, right) => left.id.localeCompare(right.id));
}
