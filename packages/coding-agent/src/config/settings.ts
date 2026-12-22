/**
 * Layered settings store (global config, project, `--config` overlay, runtime overrides) with
 * background persistence. Values are typed and read through registry handles
 * (see `./registry`), declared next to their domain and collected by `./all-settings`:
 *
 *   cfgCompactionEnabled.get(settings);         // sync read
 *   cfgThemeDark.set(settings, "titanium");     // sync write, saves in background
 *
 * For tests:
 *   const isolated = Settings.isolated({ "compaction.enabled": false });
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import {
	bundledModelSightings,
	type GeneratedProvider,
	getBundledModel,
	getBundledModels,
} from "@oh-my-pi/pi-catalog/models";
import { type Api, type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	expandTilde,
	getAgentDbPath,
	getAgentDir,
	getLastChangelogVersionPath,
	getProjectDir,
	getProjectAgentDir,
	isEnoent,
	isRecord,
	logger,
	MAIN_CONFIG_FILENAMES,
	pathIsWithinLexical,
	procmgr,
} from "@oh-my-pi/pi-utils";
import { pollFile } from "@oh-my-pi/pi-natives/file-poll";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { SETTINGS_FILE_SCOPES, type SettingsFileScope, type SettingsResolution } from "./settings-defs";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "./model-selector";
import { JSONC, YAML } from "bun";
import { configOverlayPaths, readConfigOverlay } from "./config-overlays";
import { invalidate as invalidateCapabilityFsCache } from "../capability/fs";
import { type Settings as SettingsCapabilityItem, settingsCapability } from "../capability/settings";
import type { ModelRole } from "../config/model-roles";
import { loadCapability } from "../discovery";
import { AgentStorage, type AgentStorageApi } from "../session/agent-storage";
import { type CompactionMethod, DEFAULT_COMPACTION_METHOD_ORDER } from "../session/compaction";
import { writeFileAtomically } from "../utils/atomic-file";
import { isRegisteredSearchEngine } from "../web/search/provider";
import { stringifyYamlConfig } from "@oh-my-pi/pi-utils/yaml-config";
import { patchYamlDocument, type YamlPathMutation } from "./yaml-document";
import {
	type AnySetting,
	type Setting,
	all as allSettings,
	bindEffects,
	inheritWarnings,
	lookup as lookupSetting,
	resetRegistryForTest,
	settingValuesEqual,
	type ValueCacheEntry,
	type WarnState,
} from "./registry";
// Registers every setting before any instance is read (definitions live next to their domains).
import "./all-settings";
import {
	cfgDisabledProviders,
	cfgModelPresets,
	cfgModelRoles,
	cfgModelRoleStorage,
	hasSessionModelPresetEdits,
	type SessionModelPreset,
} from "./model-settings";
import { cfgRoleSettings } from "./role-settings";
import {
	cfgRoleEffortSelections,
	cfgFallbackEffortSelections,
	type EffortSelection,
	validateEffortSelection,
} from "./effort-policy";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains } from "../session/settings";
import { resolveConfiguredModelPatterns } from "./model-resolver";
import { assertValidSelectorPattern, isGlobSelectorPattern, isRegexSelectorPattern } from "./selector-pattern";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import { cfgShellPath } from "../exec/settings";
import { isLightTheme } from "../ui/theme/service";
import {
	CONFIG_TOML,
	overlaySettingsToml,
	parseSettingsToml,
	patchSettingsToml,
	settingsTomlSource,
	SETTINGS_TOML,
	tomlSiblingPath,
} from "./settings-toml";

export interface RuntimeModelOverrides {
	modelRoles: Record<string, string>;
	retryFallbackChains: Record<string, string[]>;
	taskAgentModelOverrides: Record<string, string>;
}

function assertRuntimeSelector(value: unknown, label: string): asserts value is string {
	if (typeof value !== "string" || value.trim() !== value || value.length === 0) {
		throw new Error(`${label} must be a non-empty, trimmed model selector`);
	}
}

function validateRuntimeModelOverrides(overrides: RuntimeModelOverrides): RuntimeModelOverrides {
	const validateSelectorMap = (value: unknown, label: string): Record<string, string> => {
		if (!isRecord(value)) throw new Error(`${label} must be a record`);
		const result: Record<string, string> = {};
		for (const [key, selector] of Object.entries(value)) {
			if (!key.trim() || key.trim() !== key) throw new Error(`${label} contains an invalid key`);
			assertRuntimeSelector(selector, `${label}.${key}`);
			result[key] = selector;
		}
		return result;
	};
	if (!isRecord(overrides)) throw new Error("Runtime model overrides must be a record");
	if (!isRecord(overrides.retryFallbackChains)) throw new Error("retryFallbackChains must be a record");
	const retryFallbackChains: Record<string, string[]> = {};
	for (const [key, chain] of Object.entries(overrides.retryFallbackChains)) {
		if (!key.trim() || key.trim() !== key) throw new Error("retryFallbackChains contains an invalid key");
		if (!Array.isArray(chain)) throw new Error(`retryFallbackChains.${key} must be an array`);
		retryFallbackChains[key] = chain.map((selector, index) => {
			assertRuntimeSelector(selector, `retryFallbackChains.${key}[${index}]`);
			return selector;
		});
	}
	return {
		modelRoles: validateSelectorMap(overrides.modelRoles, "modelRoles"),
		retryFallbackChains,
		taskAgentModelOverrides: validateSelectorMap(overrides.taskAgentModelOverrides, "taskAgentModelOverrides"),
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

/** Settings layer that supplies an effective value; see {@link Settings.getProvenance}. */
export type SettingProvenance = "env" | "runtime" | "session" | "role" | "overlay" | "project" | "global" | "default";

export type SettingsScope = SettingsFileScope;
export interface SettingsScopeDetails {
	global: unknown;
	project: unknown;
	session: unknown;
	effective: unknown;
	winner: SettingProvenance | "session";
	shadowed: boolean;
}

/** How each {@link SettingProvenance} reads in messages. */
export const PROVENANCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment variable",
	runtime: "session override",
	session: "session settings",
	role: "model role",
	overlay: "--config overlay",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Raw settings object as stored in YAML */
export interface RawSettings {
	[key: string]: unknown;
}

/** `null` means absent; present files are compared by content hash. */
type SettingsFileStamp = bigint | null;
type SettingsFileCheck = { stamp: SettingsFileStamp; content?: Buffer };
type SettingsFileStamps = Map<string, SettingsFileStamp>;

async function checkSettingsFile(filePath: string): Promise<SettingsFileCheck> {
	try {
		const content = await fs.promises.readFile(filePath);
		return { stamp: Bun.hash.xxHash64(content), content };
	} catch (error) {
		if (isEnoent(error)) return { stamp: null };
		throw error;
	}
}

/** Session sidecar `settings.yml` plus its optional `settings.toml` sibling. */
type SessionSettingsFiles = {
	stamp: SettingsFileStamp;
	yamlStamp: SettingsFileStamp;
	yaml?: Buffer;
	toml?: Buffer;
};

/** Without a TOML sibling the stamp is the YAML stamp, unchanged from YAML-only sessions. */
function sessionSettingsStamp(yaml: SettingsFileStamp, toml: SettingsFileStamp): SettingsFileStamp {
	return toml === null ? yaml : Bun.hash.xxHash64(`${yaml ?? ""}\0${toml}`);
}

async function checkSessionSettingsFiles(yamlPath: string): Promise<SessionSettingsFiles> {
	const [yaml, toml] = await Promise.all([checkSettingsFile(yamlPath), checkSettingsFile(tomlSiblingPath(yamlPath))]);
	return {
		stamp: sessionSettingsStamp(yaml.stamp, toml.stamp),
		yamlStamp: yaml.stamp,
		yaml: yaml.content,
		toml: toml.content,
	};
}

/** Parse both session layers; invalid TOML throws and never falls back to the YAML. */
function parseSessionSettingsLayers(
	filePath: string | undefined,
	files: { yaml?: Buffer; toml?: Buffer },
): { yaml: RawSettings; toml?: RawSettings } {
	let yaml: RawSettings = {};
	if (files.yaml !== undefined) {
		const parsed: unknown = YAML.parse(files.yaml.toString("utf8"));
		if (!isRecord(parsed)) throw new Error(`Session settings must be a mapping: ${filePath}`);
		yaml = parsed;
	}
	if (files.toml === undefined || filePath === undefined) return { yaml };
	return { yaml, toml: parseSettingsToml(files.toml.toString("utf8"), tomlSiblingPath(filePath)) };
}

/**
 * Next TOML layer whose per-top-level overlay over the untouched YAML yields `next`:
 * changed keys are copied whole, and a key removed while YAML still has it is masked with null.
 */
function sessionTomlOverlay(yaml: RawSettings, toml: RawSettings, next: RawSettings): RawSettings {
	const overlay = { ...toml };
	for (const key of new Set([...Object.keys(yaml), ...Object.keys(toml), ...Object.keys(next)])) {
		const effective = Object.hasOwn(toml, key) ? toml[key] : yaml[key];
		const value = next[key];
		if (settingValuesEqual(effective ?? undefined, value)) continue;
		if (value !== undefined) overlay[key] = structuredClone(value);
		else if (Object.hasOwn(yaml, key)) overlay[key] = null;
		else delete overlay[key];
	}
	return overlay;
}

async function checkSettingsFiles(paths: Iterable<string>, previous: SettingsFileStamps): Promise<SettingsFileStamps> {
	const entries = await Promise.all(
		Array.from(paths, async filePath => {
			try {
				return [filePath, (await checkSettingsFile(filePath)).stamp] as const;
			} catch {
				// The actual config loaders own diagnostics for unreadable files.
				return [filePath, previous.get(filePath) ?? null] as const;
			}
		}),
	);
	return new Map(entries);
}

function settingsFilesChanged(previous: SettingsFileStamps, current: SettingsFileStamps): boolean {
	for (const [filePath, stamp] of current) {
		if (stamp !== (previous.get(filePath) ?? null)) return true;
	}
	return false;
}

type YamlContentGeneration = {
	kind: "content";
	source: string;
	mtimeNs: bigint;
	ctimeNs: bigint;
	inode: bigint;
	size: bigint;
};

type YamlGeneration = { kind: "missing" } | YamlContentGeneration | { kind: "unreadable" };

type PendingYamlMutation = {
	generation: YamlGeneration;
	baseValue: unknown;
};

type YamlLoadResult =
	| { kind: "missing" }
	| { kind: "loaded"; settings: RawSettings; generation: YamlContentGeneration }
	| { kind: "invalid"; error: unknown; generation: YamlContentGeneration; backupPath?: string }
	| { kind: "unreadable"; error: unknown };

type LockedYamlLoadResult = {
	settings: RawSettings | null;
	generation: YamlGeneration;
};

type YamlSiblingMigration = { path: string; content: string };

function yamlGenerationFromLoadResult(result: YamlLoadResult): YamlGeneration {
	switch (result.kind) {
		case "missing":
			return { kind: "missing" };
		case "loaded":
		case "invalid":
			return result.generation;
		case "unreadable":
			return { kind: "unreadable" };
	}
}

function yamlGenerationsMatch(left: YamlGeneration, right: YamlGeneration): boolean {
	switch (left.kind) {
		case "missing":
			return right.kind === "missing";
		case "content":
			return (
				right.kind === "content" &&
				left.source === right.source &&
				left.mtimeNs === right.mtimeNs &&
				left.ctimeNs === right.ctimeNs &&
				left.inode === right.inode &&
				left.size === right.size
			);
		case "unreadable":
			return false;
	}
}

function collectYamlMutations(
	before: unknown,
	after: unknown,
	path: readonly string[],
	mutations: YamlPathMutation[],
): void {
	if (Bun.deepEquals(before, after)) return;
	if (isRecord(before) && isRecord(after)) {
		const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
		for (const key of keys) collectYamlMutations(before[key], after[key], [...path, key], mutations);
		return;
	}
	if (after === undefined) mutations.push({ path, operation: "delete" });
	else mutations.push({ path, operation: "set", value: after });
}

function yamlMigrationMutations(source: string, settings: RawSettings): YamlPathMutation[] | null {
	try {
		const parsed: unknown = YAML.parse(source);
		const raw = parsed === null || parsed === undefined ? {} : parsed;
		if (!isRecord(raw)) return null;
		const mutations: YamlPathMutation[] = [];
		collectYamlMutations(raw, settings, [], mutations);
		return mutations;
	} catch {
		return null;
	}
}

function patchClassifierYaml(source: string, before: RawSettings, migrated: RawSettings): string {
	const mutations: YamlPathMutation[] = [];
	collectYamlMutations(before, migrated, [], mutations);
	return mutations.length ? patchYamlDocument(source, mutations) : source;
}

type MainYamlReadResult = {
	settings: RawSettings | null;
	configPath: string | null;
	toml?: RawSettings;
	tomlPath?: string;
	files: SettingsFileStamps;
};

type ProjectSettingsReadResult = {
	settings: RawSettings;
	fileSettings: RawSettings;
	toml: RawSettings;
	tomlPath?: string;
	shellPathSource: string | undefined;
	/** Discovered project files to invalidate and watch, including filtered or temporarily missing sources. */
	sourcePaths: string[];
	/** Project warnings surfaced for this read; commit with the layer as `#projectSettingsWarningsSeen`. */
	warningsSeen: Set<string>;
	files: SettingsFileStamps;
};

/** A project-layer read before `disabledProviders` filtering; `#resolveProjectRead` merges it. */
type ProjectSettingsDiscovery = {
	cwd: string;
	startup: boolean;
	/** Project-level settings items in discovery order, disabled providers' items included. */
	items: SettingsCapabilityItem[];
	nativeModelRoles: unknown;
	fileSettings: RawSettings;
	toml: RawSettings;
	tomlPath?: string;
	warningsSeen: Set<string>;
	files: SettingsFileStamps;
};

/** `strict` rejects on any unreadable layer; `keep-last-good` keeps each failed layer's previous value. */
type PersistedReloadMode = "strict" | "keep-last-good";

/** Layer refreshes serialized by `Settings.#exclusive`: disk reloads and cwd re-scopes. */
type LayerRefreshKind = PersistedReloadMode | "rescope" | "recheck" | "session-save";

/** Quiet period after the last config-file change before reloading from disk. */
const CONFIG_WATCH_DEBOUNCE_MS = 200;
/** Stat-poll interval for config sources while {@link Settings.startWatching} is active. */
const CONFIG_POLL_INTERVAL_MS = 500;

type ConfigOverlaySource = { path: string; settings: RawSettings };

type ConfigOverlayReadResult = {
	settings: RawSettings;
	shellPathSource: string | undefined;
	/** Ordered inputs retained only when an overlay can be the main config. */
	writableSources?: readonly ConfigOverlaySource[];
};

export interface SettingsMutationReceipt {
	status: "applied" | "conflict";
	conflicts: string[];
}

interface PendingSettingsReceipt {
	conflicts: Set<string>;
}

export interface SettingsOptions {
	/** Current working directory for project settings discovery */
	cwd?: string;
	/** Agent directory for config.yml/config.yaml storage */
	agentDir?: string;
	/** Don't persist to disk (for tests) */
	inMemory?: boolean;
	/** Read config sources without opening storage or writing migrations */
	readOnly?: boolean;
	/** Initial runtime overrides, keyed by setting id (legacy ids migrate; values are checked like `override`). */
	overrides?: Readonly<Record<string, unknown>>;
	/** Extra config.yml-style overlays loaded after global/project settings */
	configFiles?: string[];
}

// ═══════════════════════════════════════════════════════════════════════════
// Path Utilities
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Get a nested value from an object by path segments.
 */
function getByPath(obj: RawSettings, segments: readonly string[]): unknown {
	let current: unknown = obj;
	for (const segment of segments) {
		if (current === null || current === undefined || typeof current !== "object") {
			return undefined;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

/**
 * Set a nested value in an object by path segments.
 * Creates intermediate objects as needed, replacing whatever non-record (a malformed `[]` included) is in the way.
 */
function setByPath(obj: RawSettings, segments: readonly string[], value: unknown, { copyParents = false } = {}): void {
	let current = obj;
	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i];
		const previous = current[segment];
		const child = isRecord(previous) ? (copyParents ? { ...previous } : previous) : {};
		if (child !== previous) current[segment] = child;
		current = child;
	}
	current[segments[segments.length - 1]] = value;
}

/**
 * Assign `obj[key]` as an own property. Plain assignment of a parsed
 * `__proto__` key (an agent name, say) would replace the prototype instead,
 * silently dropping that entry.
 */
function setOwn(obj: RawSettings, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
	} else {
		obj[key] = value;
	}
}

/**
 * Removes the value at `segments`, pruning the parent objects the removal leaves empty. Every record on the
 * path below `obj` is replaced by a copy rather than edited: a merged view or a cached read may share it.
 */
function deleteByPath(obj: RawSettings, segments: readonly string[]): void {
	const containers: RawSettings[] = [obj];
	for (let i = 0; i < segments.length - 1; i++) {
		const next = containers[i][segments[i]];
		if (!isRecord(next)) return;
		containers.push(next);
	}
	if (!Object.hasOwn(containers[containers.length - 1], segments[containers.length - 1])) return;
	let replacement: RawSettings | undefined;
	for (let i = containers.length - 1; i >= 0; i--) {
		const container = i === 0 ? obj : { ...containers[i] };
		if (replacement) container[segments[i]] = replacement;
		else delete container[segments[i]];
		replacement = Object.keys(container).length > 0 ? container : undefined;
	}
}

/** Whether `prefix` is `segments` or the path of one of its ancestors. */
function isPathPrefix(prefix: readonly string[], segments: readonly string[]): boolean {
	return prefix.length <= segments.length && prefix.every((segment, i) => segment === segments[i]);
}

/**
 * Whether the pending global change at `segments`, captured as `mutation`, still applies to the config file read
 * as `current` at `generation`: the file is the generation the change was captured at, or holds the captured
 * value there apart from the subtrees at `written`, the paths the saving process writes itself. Those vouch for
 * their own subtrees: a whole record's captured value may hold a pending write of one of its entries, and an entry
 * of a record written whole was written at its latest value.
 */
function pendingChangeApplies(
	mutation: PendingYamlMutation | undefined,
	segments: readonly string[],
	current: RawSettings,
	generation: YamlGeneration,
	written: readonly (readonly string[])[],
): boolean {
	if (mutation === undefined || mutation.generation.kind === "unreadable") return false;
	if (yamlGenerationsMatch(mutation.generation, generation)) return true;
	const onDisk: RawSettings = { value: getByPath(current, segments) };
	const captured: RawSettings = { value: mutation.baseValue };
	for (const writtenPath of written) {
		if (isPathPrefix(writtenPath, segments)) return true;
		if (!isPathPrefix(segments, writtenPath)) continue;
		const inner = ["value", ...writtenPath.slice(segments.length)];
		deleteByPath(onDisk, inner);
		deleteByPath(captured, inner);
	}
	return Bun.deepEquals(onDisk.value, captured.value);
}

/**
 * @throws Error when a leaf of `layer` sits at a path that names no registered setting (typo guard
 * for constructor overrides).
 */
function assertKnownSettingPaths(layer: RawSettings, prefix = ""): void {
	for (const key in layer) {
		const id = prefix ? `${prefix}.${key}` : key;
		if (id === LEGACY_CLASSIFIER_MARKER || lookupSetting(id)) continue;
		const value = layer[key];
		if (!isRecord(value)) throw new Error(`Unknown setting "${id}"`);
		assertKnownSettingPaths(value, id);
	}
}

/** `project` as it merges over the global layer: `null` (cleared) model roles fall back to global. */
function projectLayerForMerge(project: RawSettings): RawSettings {
	const projectRoles = getByPath(project, ["modelRoles"]);
	if (!isRecord(projectRoles)) return project;

	let filteredRoles: Record<string, unknown> | undefined;
	for (const role in projectRoles) {
		if (!Object.hasOwn(projectRoles, role) || modelRoleValueFromUnknown(projectRoles[role]) !== undefined) continue;
		filteredRoles ??= { ...projectRoles };
		delete filteredRoles[role];
	}
	return filteredRoles ? { ...project, modelRoles: filteredRoles } : project;
}

/** One instance's own layers, lowest precedence first. */
interface OwnLayers {
	global: RawSettings;
	project: RawSettings;
	globalToml?: RawSettings;
	projectToml?: RawSettings;
	configOverlay: RawSettings;
	overrides: RawSettings;
	session: RawSettings;
}

interface FileScopeView {
	readonly parent: FileScopeView | undefined;
	readonly layers: OwnLayers;
	readonly merged: RawSettings;
}

/** The layers an {@link Settings.overlay} child writes locally; see {@link Settings.overlayLayers}. */
export type OverlayLayers = Readonly<Pick<OwnLayers, "global" | "overrides" | "session"> & { derived: boolean }>;

/**
 * Copy of one instance's own layers and scope, from which a worker-thread {@link Settings.mirror}
 * is built and kept current ({@link Settings.mirrorState}, {@link Settings.applyMirrorState}).
 */
export interface SettingsMirrorState {
	/** Bumped on every own-layer change of the source; a mirror ignores states not newer than its last. */
	readonly generation: number;
	readonly cwd: string;
	readonly agentDir: string;
	readonly configFiles: readonly string[];
	readonly global: RawSettings;
	readonly project: RawSettings;
	readonly globalToml: RawSettings;
	readonly projectToml: RawSettings;
	readonly globalTomlPath: string | undefined;
	readonly projectTomlPath: string | undefined;
	readonly configPath: string | null;
	readonly session: RawSettings;
	readonly sessionSettingsPath: string | undefined;
	readonly sessionDirty: boolean;
	readonly activeRole: string | null | undefined;
	readonly runtimeModelOverrides: RuntimeModelOverrides | undefined;
	readonly savedRuntimeModelRoleOverrides: readonly (readonly [string, string | null | undefined])[];
	readonly configOverlay: RawSettings;
	readonly legacyConfigOverlaySources?: readonly RawSettings[];
	readonly overrides: RawSettings;
	readonly softPins: readonly string[];
	readonly derived: boolean;
	readonly projectShellPathSource: string | undefined;
	readonly overlayShellPathSource: string | undefined;
	readonly sessionModelPreset: SessionModelPreset | undefined;
}

/** A write made on a worker mirror, replayed on its main-thread instance; settings travel by id. */
export type SettingsMirrorWrite =
	| { readonly op: "writeValue"; readonly id: string; readonly value: unknown; readonly layer: "global" | "override" }
	| { readonly op: "unsetGlobalValue"; readonly id: string }
	| { readonly op: "writeEntry"; readonly id: string; readonly key: string; readonly value: unknown }
	| { readonly op: "writeMember"; readonly id: string; readonly item: string; readonly member: boolean }
	| { readonly op: "pinDefaultValue"; readonly id: string }
	| { readonly op: "clearOverrideValue"; readonly id: string }
	| { readonly op: "setModelRole"; readonly role: string; readonly modelId: string | undefined }
	| { readonly op: "setProjectModelRole"; readonly role: string; readonly modelId: string }
	| { readonly op: "clearProjectModelRole"; readonly role: string }
	| { readonly op: "overrideModelRoles"; readonly roles: ReadOnlyDict<string> }
	| { readonly op: "writeScopeValue"; readonly id: string; readonly value: unknown; readonly scope: SettingsScope }
	| { readonly op: "writeProjectValue"; readonly id: string; readonly value: unknown }
	| { readonly op: "applyRuntimeOverridesAtomically"; readonly overrides: RuntimeModelOverrides | undefined }
	| { readonly op: "setActiveRole"; readonly role: string | undefined }
	| { readonly op: "setRoleSetting"; readonly role: string; readonly id: string; readonly value: unknown }
	| {
			readonly op: "setRoleModelAndEffort";
			readonly role: string;
			readonly selector: string | undefined;
			readonly selection: EffortSelection | undefined;
			readonly scope: SettingsScope;
	  }
	| {
			readonly op: "setFallbackChainAndEfforts";
			readonly role: string;
			readonly chain: string[];
			readonly selections: Record<string, EffortSelection>;
			readonly previousRole: string | undefined;
	  }
	| { readonly op: "setRoleEffortSelection"; readonly role: string; readonly selection: EffortSelection | undefined }
	| {
			readonly op: "setProjectRoleEffortSelection";
			readonly role: string;
			readonly selection: EffortSelection | undefined;
	  }
	| { readonly op: "setSessionModelPreset"; readonly preset: SessionModelPreset | undefined }
	| { readonly op: "clearModelRoleOverride"; readonly role: string };

/** A disk or scope operation a worker mirror runs on its main-thread instance. */
export type SettingsMirrorRefresh =
	| { readonly op: "flush" }
	| { readonly op: "reloadFromDisk"; readonly includeParents: boolean }
	| { readonly op: "reloadForCwd"; readonly cwd: string }
	| { readonly op: "applySettingsReload" }
	| { readonly op: "clearScope"; readonly scope: "session" | "project" }
	| { readonly op: "attachSessionFile"; readonly sessionFile: string | undefined }
	| { readonly op: "saveSessionSettings" }
	| { readonly op: "settleSessionSettings"; readonly choice: "session" | "project" | "discard" };

/**
 * The main-thread instance behind a worker {@link Settings.mirror}. Mirrors never write locally:
 * every write and disk operation goes through here (the main instance is the single writer) and
 * the mirror adopts the state it returns.
 */
export interface SettingsMirrorSource {
	/** Applies `write` on the main instance (the worker blocks until it is done); returns its state afterwards. */
	write(write: SettingsMirrorWrite): SettingsMirrorState;
	/** Runs `refresh` on the main instance; resolves with its state afterwards. */
	refresh(refresh: SettingsMirrorRefresh): Promise<SettingsMirrorState>;
	/** The main instance's {@link Settings.cloneForCwd}, received as a mirror. */
	cloneForCwd(cwd: string): Promise<Settings>;
	/** The main instance's {@link Settings.getStorage}, as a remote handle; absent keeps the parent's (or none). */
	readonly storage?: AgentStorageApi | null;
}

/** A persisted layer re-read from disk: its new value, the file(s) it came from, and the read-side state it commits. */
interface LayerRefresh {
	layer: "global" | "project" | "configOverlay";
	settings: RawSettings;
	toml?: RawSettings;
	source: string;
	commit(): void;
}

/**
 * Dotted-path prefixes that name settings groups (e.g. "tui" for "tui.*").
 * A prefix may simultaneously be a schema leaf; those accept their declared
 * value shape and are excluded from shadow detection.
 */
let groupOnlyPrefixes: Readonly<Record<string, true>> | undefined;

function settingsGroupOnlyPrefixes(): Readonly<Record<string, true>> {
	if (groupOnlyPrefixes) return groupOnlyPrefixes;
	const prefixes: Record<string, true> = {};
	for (const { id } of allSettings()) {
		for (let dot = id.indexOf("."); dot !== -1; dot = id.indexOf(".", dot + 1)) {
			prefixes[id.slice(0, dot)] = true;
		}
	}
	for (const { id } of allSettings()) delete prefixes[id];
	groupOnlyPrefixes = prefixes;
	return prefixes;
}

/**
 * Drop entries from capability-provided project settings whose non-object
 * value would shadow an entire settings group. A leaf like `"tui": "fullscreen"`
 * would deep-merge over omp's `tui` group, silently replacing every `tui.*`
 * setting for sessions rooted in that project. Values at schema leaves,
 * unknown keys, and well-formed nested objects pass through unchanged.
 */
export function dropSettingsGroupShadows(data: RawSettings, sourcePath: string, basePrefix = ""): RawSettings {
	const result: RawSettings = {};
	for (const key of Object.keys(data)) {
		const value = data[key];
		const path = basePrefix === "" ? key : `${basePrefix}.${key}`;
		if (!Object.hasOwn(settingsGroupOnlyPrefixes(), path)) {
			result[key] = value;
			continue;
		}
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			logger.warn("Settings: ignoring project setting that would shadow a settings group", {
				setting: path,
				source: sourcePath,
			});
			continue;
		}
		result[key] = dropSettingsGroupShadows(value as RawSettings, sourcePath, path);
	}
	return result;
}

function normalizePathPrefix(prefix: string): string {
	return path.resolve(expandTilde(prefix));
}

function pathMatchesPrefix(cwd: string, prefix: string): boolean {
	return pathIsWithinLexical(normalizePathPrefix(prefix), path.resolve(cwd));
}

/**
 * Phonon voice replacing each retired Kokoro voice family, keyed by Kokoro's
 * accent/gender prefix (`af_heart` → American female → `harper`).
 */
const PHONON_VOICE_FOR_KOKORO_PREFIX: Record<string, string> = {
	af_: "harper",
	am_: "easton",
	bf_: "maeve",
	bm_: "edwin",
};

/** Retired local speech models and the catalog model that replaced each. */
const RETIRED_LOCAL_SPEECH_MODELS: Record<string, string> = {
	"local/kokoro": "local/phonon-31m",
	"local/parakeet-tdt-0.6b-v3": "local/fluid-speech-pro",
};

/**
 * Local speech models were replaced in place: Kokoro-82M by Phonon 31M (TTS)
 * and Parakeet TDT 0.6B v3 by Fluid Speech Pro (dictation). Rewrite the
 * `speech`/`dictation` roles and their fallback chains to the successors, and
 * configured Kokoro voice ids (`tts.localVoice`, `speech.voice`) to the Phonon
 * voice of the same accent and gender. Handles nested and quoted-dotted sources.
 */
function migrateRetiredSpeechSettings(raw: RawSettings): void {
	const phononVoice = (value: unknown): string | undefined =>
		typeof value === "string" ? PHONON_VOICE_FOR_KOKORO_PREFIX[value.slice(0, 3)] : undefined;
	const successor = (value: unknown): unknown =>
		typeof value === "string" ? (RETIRED_LOCAL_SPEECH_MODELS[value] ?? value) : value;
	const migrateRole = (value: unknown): unknown => (Array.isArray(value) ? value.map(successor) : successor(value));
	const leaves: Array<[root: string, leaf: string, migrate: (value: unknown) => unknown]> = [
		["tts", "localVoice", value => phononVoice(value) ?? value],
		["speech", "voice", value => phononVoice(value) ?? value],
		["modelRoles", "speech", migrateRole],
		["modelRoles", "dictation", migrateRole],
	];
	for (const role of ["speech", "dictation"]) {
		const retry = raw.retry;
		const chains = isRecord(retry) ? retry.fallbackChains : raw["retry.fallbackChains"];
		if (isRecord(chains) && role in chains) chains[role] = migrateRole(chains[role]);
		const dotted = `retry.fallbackChains.${role}`;
		if (dotted in raw) raw[dotted] = migrateRole(raw[dotted]);
	}
	for (const [root, leaf, migrate] of leaves) {
		const rootObj = raw[root];
		if (isRecord(rootObj) && leaf in rootObj) rootObj[leaf] = migrate(rootObj[leaf]);
		const dotted = `${root}.${leaf}`;
		if (dotted in raw) raw[dotted] = migrate(raw[dotted]);
	}
}

const LEGACY_CLASSIFIER_MARKER = "migrations.legacyClassifier";
type FallbackOrder = Record<string, Record<string, string>>;
type SavedFallbackOrder = Record<string, { chain: string[]; first: Record<string, string> }>;
type ClassifierContext = {
	classifier?: string | null;
	slow?: string | null;
	lookup?: ModelRoleLookup;
	fallbackOrder?: FallbackOrder;
};
const NO_CLASSIFIER_MODEL = "re:(?!)";

function classifierPatterns(context: ClassifierContext): readonly string[] {
	// The old Classifier followed explicitly assigned Slow; otherwise it used Slow's catalog priorities.
	const configured = context.classifier || context.slow;
	return configured
		? configured
				.split(",")
				.map(selector => selector.trim())
				.filter(Boolean)
		: roleDefaultModels().slow;
}

function extendClassifierContext(lower: ClassifierContext, raw: RawSettings): ClassifierContext {
	const assignment = Object.hasOwn(raw, "modelRoles.classifier")
		? raw["modelRoles.classifier"]
		: getByPath(raw, ["modelRoles", "classifier"]);
	const marker = raw[LEGACY_CLASSIFIER_MARKER];
	const savedSelector = classifierMarkerSelector(marker);
	const classifier =
		modelRoleValueFromUnknown(assignment) ??
		modelRoleValueFromUnknown(savedSelector) ??
		(assignment === null || savedSelector === null ? null : lower.classifier);
	const slow = getByPath(raw, ["modelRoles", "slow"]);
	const effectiveSlow = modelRoleValueFromUnknown(slow) ?? (slow === null ? null : lower.slow);
	const localChains = getByPath(raw, ["retry", "fallbackChains"]);
	const localOrder = classifierMarkerOrder(marker);
	let fallbackOrder = lower.fallbackOrder;
	if (localOrder || isRecord(localChains)) {
		fallbackOrder = { ...fallbackOrder };
		if (isRecord(localChains)) {
			for (const [role, chain] of Object.entries(localChains)) {
				const patterns = classifierPatterns({ classifier, slow: effectiveSlow });
				const { first } = firstClassifierFallbacks(chain, entry => inlineClassifierSelector(entry, patterns));
				setOwn(fallbackOrder, role, Object.fromEntries(first));
			}
		}
		if (localOrder) {
			for (const [role, history] of Object.entries(localOrder)) {
				// An explicit edit takes precedence over the migrated chain.
				if (
					!isRecord(history) ||
					!isRecord(history.first) ||
					!Array.isArray(history.chain) ||
					!Bun.deepEquals(history.chain, getByPath(raw, ["retry", "fallbackChains", role]))
				)
					continue;
				const order = Object.fromEntries(
					Object.entries(history.first).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
				);
				setOwn(fallbackOrder, role, order);
			}
		}
	}
	const modelRoles = raw.modelRoles;
	const lookup = isRecord(modelRoles) ? { ...modelRoles } : undefined;
	return {
		lookup: lookup
			? {
					getModelRole: role =>
						Object.hasOwn(lookup, role)
							? modelRoleValueFromUnknown(lookup[role])
							: lower.lookup?.getModelRole(role),
				}
			: lower.lookup,
		fallbackOrder,
		classifier,
		slow: effectiveSlow,
	};
}

function classifierMarkerSelector(marker: unknown): unknown {
	return isRecord(marker) ? marker.selector : marker;
}

function classifierMarkerOrder(marker: unknown): RawSettings | undefined {
	return isRecord(marker) && isRecord(marker.fallbackOrder) ? marker.fallbackOrder : undefined;
}

function overlayClassifierSettings(yaml: RawSettings, toml: RawSettings): RawSettings {
	const settings = overlaySettingsToml(yaml, toml);
	const yamlMarker = yaml[LEGACY_CLASSIFIER_MARKER];
	const tomlMarker = toml[LEGACY_CLASSIFIER_MARKER];
	if (yamlMarker === undefined || tomlMarker === undefined) return settings;
	const fromToml = classifierMarkerSelector(tomlMarker);
	const selector = fromToml === undefined ? classifierMarkerSelector(yamlMarker) : fromToml;
	const fallbackOrder = classifierMarkerOrder(Object.hasOwn(toml, "retry") ? tomlMarker : yamlMarker);
	settings[LEGACY_CLASSIFIER_MARKER] = fallbackOrder
		? { ...(selector === undefined ? {} : { selector }), fallbackOrder }
		: selector;
	return settings;
}

function firstClassifierFallbacks(chain: unknown, selector: (value: string) => string) {
	const first = new Map<string, string>();
	const migratedChain: string[] = [];
	let changed = false;
	for (const entry of stringArrayFromUnknown(chain)) {
		const migrated = selector(entry);
		migratedChain.push(migrated);
		changed ||= migrated !== entry;
		if (!first.has(migrated)) first.set(migrated, entry);
	}
	return { first, changed, migratedChain };
}

function hasLegacyClassifier(value: unknown): boolean {
	if (typeof value === "string")
		return value.includes("@classifier") || value.includes("pi/classifier") || value === "classifier";
	if (Array.isArray(value)) return value.some(hasLegacyClassifier);
	if (!isRecord(value)) return false;
	for (const key in value) {
		if (key === LEGACY_CLASSIFIER_MARKER || !Object.hasOwn(value, key)) continue;
		if (key.endsWith(".classifier") || hasLegacyClassifier(key) || hasLegacyClassifier(value[key])) return true;
	}
	return false;
}

let literalSuffixedModelSelectors: Set<string> | undefined;

function isLiteralSuffixedModelSelector(selector: string): boolean {
	if (!literalSuffixedModelSelectors) {
		literalSuffixedModelSelectors = new Set();
		for (const { provider, id } of bundledModelSightings()) {
			if (!id.includes(":")) continue;
			literalSuffixedModelSelectors.add(id.toLowerCase());
			literalSuffixedModelSelectors.add(`${provider}/${id}`.toLowerCase());
		}
	}
	return literalSuffixedModelSelectors.has(selector.toLowerCase());
}

/** Inline a retired selector without mistaking a model-id suffix for a thinking level. */
function inlineClassifierSelector(selector: string, patterns: readonly string[]): string {
	if (!/(?:^|,)\s*(?:@|pi\/)classifier(?=[:\s,]|$)/.test(selector)) return selector;
	return selector
		.split(",")
		.flatMap(part => {
			const { base, level } = splitThinkingSuffix(part.trim(), -1, MAX_THINKING_SUFFIX_OPTIONS);
			if (base !== "@classifier" && base !== "pi/classifier") return [part.trim()];
			return patterns.flatMap(model => {
				const stripped = splitThinkingSuffix(model, -1, MAX_THINKING_SUFFIX_OPTIONS).base;
				const target = stripped !== model && isLiteralSuffixedModelSelector(model) ? model : stripped;
				if (target === "@classifier" || target === "pi/classifier") return [];
				return [level ? `${target}:${level}` : model];
			});
		})
		.join(",");
}

/** One old list alias contributes only its first pattern, bound exactly or kept for a dynamic provider. */
function materializeClassifierListEntry(selector: string, context: ClassifierContext): string {
	const [first] = resolveConfiguredModelPatterns(selector.split(",", 1)[0], context.lookup);
	if (
		!first ||
		first.startsWith("@") ||
		first.startsWith("pi/") ||
		isGlobSelectorPattern(first) ||
		isRegexSelectorPattern(first)
	) {
		// An empty enabledModels list would instead allow every model.
		return NO_CLASSIFIER_MODEL;
	}
	const { base, level } = splitThinkingSuffix(first, -1, MAX_THINKING_SUFFIX_OPTIONS);
	const slash = base.indexOf("/");
	if (slash <= 0) return first;
	const model = getBundledModel(base.slice(0, slash), base.slice(slash + 1));
	if (!model) return first;
	return level ? `${model.provider}/${model.id}:${level}` : `${model.provider}/${model.id}`;
}

/** Rewrite the keys where physically present, including quoted TOML keys. */
function migrateLiveClassifierSettings(
	raw: RawSettings,
	context: ClassifierContext,
	dropped: Set<string>,
	inlined: Set<string>,
	prefix = "",
): void {
	const patterns = classifierPatterns(context);
	const selector = (value: string) => inlineClassifierSelector(value, patterns);
	const edit = (id: string, apply: (owner: RawSettings, key: string) => void): void => {
		const parts = id.split(".");
		for (let index = 0; index < parts.length; index++) {
			const owner = getByPath(raw, parts.slice(0, index));
			const key = parts.slice(index).join(".");
			if (isRecord(owner) && Object.hasOwn(owner, key)) apply(owner, key);
		}
	};
	const collect = (value: unknown): void => {
		for (const model of stringArrayFromUnknown(value)) {
			for (const entry of model.split(",")) if (entry.trim()) dropped.add(entry.trim());
		}
	};
	const materialized = new Map<string, string>();
	const rewriteEntry = (before: string, path?: string): string => {
		const rewritten = path === undefined ? selector(before) : inlineClassifierSelector(before, patterns.slice(0, 1));
		if (rewritten === before || path === undefined) return rewritten;
		let after = materialized.get(rewritten);
		if (after === undefined) {
			after = materializeClassifierListEntry(rewritten, context);
			materialized.set(rewritten, after);
		}
		inlined.add(`${prefix}${path}: ${before} → ${after === NO_CLASSIFIER_MODEL ? "matches nothing" : after}`);
		return after;
	};
	const rewrite = (value: unknown, path?: string): unknown => {
		if (typeof value === "string") return rewriteEntry(value, path);
		if (!Array.isArray(value)) return value;
		return value.map((entry, index) =>
			typeof entry === "string" ? rewriteEntry(entry, path === undefined ? undefined : `${path}[${index}]`) : entry,
		);
	};
	const chainsByRole = new Map<string, Map<string, string>>();
	let localOrder: SavedFallbackOrder | undefined;
	edit("retry.fallbackChains", (owner, key) => {
		if (key !== "fallbackChains") return; // Quoted retry maps never contribute a logical chain.
		const entries = owner[key];
		if (!isRecord(entries)) return;
		for (const [role, chain] of Object.entries(entries)) {
			const { first, changed, migratedChain } = firstClassifierFallbacks(chain, selector);
			// Preserve order so separately loaded metadata follows the first old attempt.
			if (changed) {
				localOrder ??= {};
				setOwn(localOrder, role, { chain: migratedChain, first: Object.fromEntries(first) });
			}
			chainsByRole.set(role, first);
		}
	});
	edit("modelRoles.classifier", (owner, key) => {
		collect(owner[key]);
		raw[LEGACY_CLASSIFIER_MARKER] = context.classifier ?? null;
		delete owner[key];
	});
	if (localOrder) {
		delete localOrder.classifier;
		if (Object.keys(localOrder).length > 0) {
			const marker = raw[LEGACY_CLASSIFIER_MARKER];
			raw[LEGACY_CLASSIFIER_MARKER] = isRecord(marker)
				? {
						...marker,
						fallbackOrder: { ...(isRecord(marker.fallbackOrder) ? marker.fallbackOrder : {}), ...localOrder },
					}
				: { ...(marker === undefined ? {} : { selector: marker }), fallbackOrder: localOrder };
		}
	}
	for (const id of [
		"modelRoles",
		"retry.fallbackChains",
		"roleEffortSelections",
		"retry.fallbackEffortSelections",
		"roleSettings",
		"modelTags",
	]) {
		const chains = id === "retry.fallbackChains";
		const fallbackEfforts = id === "retry.fallbackEffortSelections";
		edit(`${id}.classifier`, (owner, key) => {
			if (chains) collect(owner[key]);
			delete owner[key];
		});
		edit(id, (owner, key) => {
			const entries = owner[key];
			if (!isRecord(entries)) return;
			if (Object.hasOwn(entries, "classifier")) {
				if (chains) collect(entries.classifier);
				delete entries.classifier;
				if ((chains || fallbackEfforts) && Object.keys(entries).length === 0) {
					delete owner[key];
					return;
				}
			}
			for (const [name, value] of Object.entries(entries)) {
				if (id === "modelRoles") setOwn(entries, name, rewrite(value));
				else if (chains) {
					const next = selector(name);
					if (next === name || !Object.hasOwn(entries, next)) setOwn(entries, next, rewrite(value));
					if (next !== name) delete entries[name];
				} else if (id === "roleEffortSelections" && isRecord(value) && typeof value.selector === "string") {
					value.selector = selector(value.selector);
				} else if (fallbackEfforts && isRecord(value)) {
					const firstEntries = chainsByRole.get(name);
					const inheritedOrder =
						context.fallbackOrder && Object.hasOwn(context.fallbackOrder, name)
							? context.fallbackOrder[name]
							: undefined;
					const rewritten: RawSettings = {};
					for (const [entry, effort] of Object.entries(value)) {
						const next = selector(entry);
						const first = firstEntries
							? firstEntries.get(next)
							: inheritedOrder && Object.hasOwn(inheritedOrder, next)
								? inheritedOrder[next]
								: undefined;
						if ((first !== undefined && first !== entry) || Object.hasOwn(rewritten, next)) continue;
						if (isRecord(effort) && typeof effort.selector === "string")
							effort.selector = selector(effort.selector);
						setOwn(rewritten, next, effort);
					}
					const next = selector(name);
					if (next === name || !Object.hasOwn(entries, next)) setOwn(entries, next, rewritten);
					if (next !== name) delete entries[name];
				}
			}
		});
		if (chains || id === "modelRoles")
			edit(`${id}.judge`, (owner, key) => {
				owner[key] = rewrite(owner[key]);
			});
	}
	edit("cycleOrder", (owner, key) => {
		const values = owner[key];
		if (Array.isArray(values)) owner[key] = values.filter(role => role !== "classifier");
	});
	for (const setting of allSettings()) {
		const shape = setting.definition.modelSelectors;
		if (!shape) continue;
		edit(setting.id, (owner, key) => {
			const value = owner[key];
			if (shape === "record" && isRecord(value)) {
				for (const [entry, model] of Object.entries(value)) setOwn(value, entry, rewrite(model));
			} else {
				owner[key] = rewrite(value, shape === "list" ? setting.id : undefined);
				const scoped = setting.definition.type === "array" ? setting.definition.pathScoped : undefined;
				if (scoped && Array.isArray(value))
					for (const [index, scope] of value.entries()) {
						if (!isRecord(scope)) continue;
						for (const field of [scoped.valuesKey, "values", "items"]) {
							if (Object.hasOwn(scope, field))
								scope[field] = rewrite(scope[field], `${setting.id}[${index}].${field}`);
						}
					}
			}
		});
	}
	if (isRecord(raw.modelPresets)) {
		for (const [name, preset] of Object.entries(raw.modelPresets)) {
			if (!isRecord(preset)) continue;
			migrateLiveClassifierSettings(
				preset,
				extendClassifierContext(context, preset),
				dropped,
				inlined,
				`${prefix}modelPresets.${name}.`,
			);
			delete preset[LEGACY_CLASSIFIER_MARKER];
		}
	}
}

function withoutClassifierMarker(raw: RawSettings): RawSettings {
	if (!Object.hasOwn(raw, LEGACY_CLASSIFIER_MARKER)) return raw;
	const { [LEGACY_CLASSIFIER_MARKER]: _legacy, ...visible } = raw;
	return visible;
}

function migrateBooleanSecretsEnabled(raw: RawSettings): void {
	const secrets = raw.secrets;
	if (Object.hasOwn(raw, "secrets.enabled") && !(isRecord(secrets) && Object.hasOwn(secrets, "enabled"))) {
		setByPath(raw, ["secrets", "enabled"], raw["secrets.enabled"]);
	}
	delete raw["secrets.enabled"];
	const canonical = raw.secrets;
	if (isRecord(canonical) && typeof canonical.enabled === "boolean") {
		canonical.enabled = canonical.enabled ? "on" : "off";
	}
}

function stringArrayFromUnknown(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	return [];
}

/**
 * Migrate a v17 leaf rename that used to nest under a boolean parent path
 * (`dev.autoqa.consent` → `dev.autoqaConsent`, `todo.reminders.max` →
 * `todo.remindersMax`). Pre-rename configs left the leaf beneath the parent,
 * so the parent path resolved to an object and truthy checks like
 * `isAutoQaEnabled` treated a consent-only container as "enabled".
 *
 * Handles nested (`{ parent: { leaf } }`) and quoted-dotted (`"parent.leaf"`)
 * legacy sources. An explicit new key always wins; a separately configured
 * boolean parent is preserved; an irrecoverable object-valued parent (only ever
 * a container for the old leaf) is dropped so the schema default applies.
 */
function migrateNestedLeafRename(
	raw: RawSettings,
	root: string,
	parent: string,
	oldLeaf: string,
	newLeaf: string,
	isLeafValue: (value: unknown) => boolean,
): void {
	const rootObj = isRecord(raw[root]) ? (raw[root] as Record<string, unknown>) : undefined;
	const nestedParent = rootObj?.[parent];
	const flatParent = raw[`${root}.${parent}`];
	const oldParentPath = `${root}.${parent}`;

	const candidates = [
		rootObj?.[newLeaf],
		raw[`${root}.${newLeaf}`],
		isRecord(nestedParent) ? nestedParent[oldLeaf] : undefined,
		raw[`${oldParentPath}.${oldLeaf}`],
	];
	const resolvedLeaf = candidates.find(isLeafValue);

	const recoveredParent =
		typeof nestedParent === "boolean" ? nestedParent : typeof flatParent === "boolean" ? flatParent : undefined;

	const ensureRoot = (): Record<string, unknown> => {
		const current = raw[root];
		if (isRecord(current)) return current;
		const created: Record<string, unknown> = {};
		raw[root] = created;
		return created;
	};

	if (resolvedLeaf !== undefined) {
		const target = ensureRoot();
		if (!isLeafValue(target[newLeaf])) {
			target[newLeaf] = resolvedLeaf;
		}
	}

	// Strip legacy leaf sources (nested + flat dotted).
	delete raw[`${oldParentPath}.${oldLeaf}`];
	delete raw[`${root}.${newLeaf}`];
	if (isRecord(raw[root]) && isRecord((raw[root] as Record<string, unknown>)[parent])) {
		const parentObj = (raw[root] as Record<string, unknown>)[parent] as Record<string, unknown>;
		delete parentObj[oldLeaf];
		if (Object.keys(parentObj).length === 0) {
			delete (raw[root] as Record<string, unknown>)[parent];
		}
	}

	// The parent path must be a boolean or absent — never a leftover object.
	if (recoveredParent !== undefined) {
		const target = ensureRoot();
		if (typeof target[parent] !== "boolean") {
			target[parent] = recoveredParent;
		}
	} else if (isRecord(raw[root]) && isRecord((raw[root] as Record<string, unknown>)[parent])) {
		delete (raw[root] as Record<string, unknown>)[parent];
	}
	delete raw[oldParentPath];
	if (isRecord(raw[root]) && Object.keys(raw[root] as Record<string, unknown>).length === 0) {
		delete raw[root];
	}
}

function modelRoleValueFromUnknown(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return undefined;

	const entries = stringArrayFromUnknown(value);
	return entries.length === value.length ? entries.join(",") : undefined;
}

/** Roles and default thinking level a session model preset supplies over config (`null` unsets a role). */
interface SessionPresetValues {
	modelRoles: Record<string, string | null>;
	defaultThinkingLevel: unknown;
}

/** Copy the role selectors of `roles` into `target`, keeping `null` (role unset) and dropping malformed values. */
function copyPresetModelRoles(roles: unknown, target: Record<string, string | null>): void {
	if (!isRecord(roles)) return;
	for (const role in roles) {
		if (!Object.hasOwn(roles, role)) continue;
		const value = roles[role];
		if (value === null) {
			target[role] = null;
			continue;
		}
		const modelId = modelRoleValueFromUnknown(value);
		if (modelId !== undefined) target[role] = modelId;
	}
}

/** Receives the setting whose effective value changed (see {@link Settings.onEffectiveChange}). */
type SettingChangeListener = (setting: AnySetting) => void;

/** Calls each listener with `setting`; a throwing listener is logged and never blocks the rest. */
function runChangeListeners(listeners: ReadonlySet<SettingChangeListener>, setting: AnySetting): void {
	// Snapshot: a listener may unsubscribe itself or others mid-dispatch.
	for (const listener of Array.from(listeners)) {
		try {
			listener(setting);
		} catch (error) {
			logger.warn("Settings: effective-change listener failed", { path: setting.id, error: String(error) });
		}
	}
}

/** Path prefixes a path-scoped array entry names under `path`, `paths`, `pathPrefix`, `pathPrefixes`. */
function pathScopePrefixes(entry: Record<string, unknown>): string[] {
	return [
		...stringArrayFromUnknown(entry.path),
		...stringArrayFromUnknown(entry.paths),
		...stringArrayFromUnknown(entry.pathPrefix),
		...stringArrayFromUnknown(entry.pathPrefixes),
	];
}

/**
 * Default entries an object-item path-scoped `list` keeps: a non-empty list of only scoped entries
 * adds to the setting's default (the built-in interceptor rules) rather than replacing it, so this
 * returns that default; any unscoped entry makes the list replace it, so this returns `[]`.
 * Read by {@link resolvePathScopedArray} and by layered merges, which must keep that meaning once a
 * higher layer prepends unscoped entries onto a scoped-only lower list.
 */
function scopedListDefault(setting: AnySetting, list: readonly unknown[]): readonly unknown[] {
	const { definition } = setting;
	if (definition.type !== "array" || definition.pathScoped?.itemType !== "object" || list.length === 0) return [];
	return list.some(entry => isRecord(entry) && pathScopePrefixes(entry).length === 0)
		? []
		: (definition.default ?? []);
}

/**
 * Appends the object `entries` that apply at `cwd` to `resolved`.
 * An entry naming no path prefix (none of the scope keys, or only unusable values such as YAML's
 * `path: ~` = null) is unscoped and passes through unchanged. A scoped entry whose prefix covers `cwd`
 * contributes its remaining fields as an inline rule, then its nested `values`/`items`/`valuesKey`
 * entries resolved the same way, so no rule it carries is dropped inside its scope.
 */
function resolvePathScopedObjects(
	entries: readonly unknown[],
	valuesKey: string,
	cwd: string,
	resolved: unknown[],
): void {
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const prefixes = pathScopePrefixes(entry);
		if (prefixes.length === 0) {
			resolved.push(entry);
			continue;
		}
		if (!prefixes.some(prefix => pathMatchesPrefix(cwd, prefix))) continue;

		const {
			path: _path,
			paths: _paths,
			pathPrefix: _prefix,
			pathPrefixes: _prefixes,
			values,
			items,
			[valuesKey]: nested,
			...inlineRule
		} = entry;
		if (Object.keys(inlineRule).length > 0) resolved.push(inlineRule);
		for (const list of [values, items, nested]) {
			if (Array.isArray(list)) resolvePathScopedObjects(list, valuesKey, cwd, resolved);
		}
	}
}

/** Value `setting` has in the `merged` layers, path-scoped entries resolved for `cwd`; `null` counts as unset. */
function configuredValue(merged: RawSettings, setting: AnySetting, cwd: string): unknown {
	const value = getByPath(merged, setting.segments);
	if (value === undefined || value === null) return undefined;
	return resolvePathScopedArray(setting, value, cwd) ?? value;
}

function resolvePathScopedArray(setting: AnySetting, value: unknown, cwd: string): unknown[] | undefined {
	const scope = setting.definition.pathScoped;
	if (!scope || !Array.isArray(value)) return undefined;

	const resolved: unknown[] = [];
	if (scope.itemType === "object") {
		resolvePathScopedObjects(value, scope.valuesKey, cwd, resolved);
		resolved.push(...scopedListDefault(setting, value));
		return resolved;
	}

	for (const entry of value) {
		if (typeof entry === "string") {
			resolved.push(entry);
			continue;
		}
		if (!isRecord(entry)) continue;

		const prefixes = pathScopePrefixes(entry);
		if (prefixes.length === 0 || !prefixes.some(prefix => pathMatchesPrefix(cwd, prefix))) continue;

		resolved.push(
			...stringArrayFromUnknown(entry.values),
			...stringArrayFromUnknown(entry.items),
			...stringArrayFromUnknown(entry[scope.valuesKey]),
		);
	}
	return resolved;
}

/**
 * Upper bound on symlink hops while resolving a dangling config chain by hand.
 * `realpath()` already rejects a fully-linked cycle with ELOOP; this caps the
 * manual walk so a chain that turns cyclic AFTER realpath reported ENOENT (a
 * concurrent retarget mid-walk) surfaces a bounded ELOOP instead of spinning
 * forever. Matches Linux's MAXSYMLINKS (40).
 */
const MAX_SYMLINK_HOPS = 40;

/**
 * Split a dangling symlink target into the physical path segments the flush
 * walk should follow. Three platform-correctness rules that a naive
 * `target.split(/[\\/]+/)` gets wrong:
 *
 *  1. Root double-count. An ABSOLUTE target seeds the accumulator at
 *     `parse(target).root` — `C:\` on Windows, the `\\server\share\` prefix of
 *     a UNC path, `/` on POSIX. The root must therefore be STRIPPED from the
 *     string before splitting; otherwise it is re-emitted as a leading segment
 *     and `C:\managed\final.yml` resolves to `C:\` + `C:` + `managed` + … =
 *     `C:\C:\managed\final.yml`, so the flush fails against a dangling absolute
 *     link on Windows. (POSIX escaped this by luck: the leading `/` splits to an
 *     empty leading segment that the walk already skips.) A RELATIVE target
 *     seeds at the link's real parent dir and keeps every segment unchanged.
 *  2. Separator set. `\` is a separator only on Windows. On POSIX it is a valid
 *     filename character, so a target literally named `managed\config.yml` must
 *     stay ONE segment, not two. Split on the platform separator set: `/` only
 *     on POSIX, `/` or `\` on Windows. Keyed off `pathApi.sep` so the rule is
 *     driven by the platform, not a hardcoded cross-platform class.
 *  3. Dot segments. POSIX follows each component physically, so `..` stays a
 *     raw segment and the walk pops the REAL parent of whatever `alias`
 *     resolved to. Windows collapses `.` and `..` inside a symlink target
 *     lexically before following any component: `alias\..\final.yml` names the
 *     link directory's `final.yml` even when `alias` is a directory link, and
 *     `missing\..\final.yml` never consults `missing`. Only a leading `..` of a
 *     relative target still pops the link's real parent, and a trailing
 *     separator survives to demand a directory. Walking raw `..` segments there
 *     writes a file the link never reads — possibly an unrelated one — so the
 *     Windows target is normalized first.
 *
 * `pathApi` is injectable so the platform-specific behavior is testable off the
 * host OS (drive with `path.win32` / `path.posix`); it defaults to the host.
 */
function physicalTargetSegments(target: string, pathApi: typeof path = path): string[] {
	const windows = pathApi.sep === "\\";
	const separator = windows ? /[\\/]+/ : /\/+/;
	const spelled = windows ? pathApi.normalize(target) : target;
	const body = pathApi.isAbsolute(spelled) ? spelled.slice(pathApi.parse(spelled).root.length) : spelled;
	return body.split(separator);
}

/** An ENOTDIR error carrying `code` the way the kernel's does, for symlink-target walks the filesystem would refuse. */
function symlinkWalkNotDir(message: string): Error & { code: string } {
	return Object.assign(new Error(`ENOTDIR: ${message}`), { code: "ENOTDIR" });
}

/**
 * Throws ENOTDIR unless `acc` is still an existing directory. A trailing `/`, `/.`, or `..` in a symlink target
 * demands its preceding component be a traversable directory; `acc` was resolved by realpath() moments ago, but a
 * concurrent process can replace it with a regular file or remove it before this stat. A removed component provably
 * cannot satisfy the requirement either, so its ENOENT surfaces as ENOTDIR instead of reaching the outer catch, which
 * would swallow it and return the chain head — clobbering config.yml itself.
 */
async function assertSymlinkWalkDirectory(acc: string, filePath: string): Promise<void> {
	let accStat: fs.Stats;
	try {
		accStat = await fs.promises.stat(acc);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		throw symlinkWalkNotDir(`symlink target requires a directory but ${acc} is gone for ${filePath}`);
	}
	if (!accStat.isDirectory()) {
		throw symlinkWalkNotDir(`symlink target requires a directory but ${acc} is not one for ${filePath}`);
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Settings Class
// ═══════════════════════════════════════════════════════════════════════════

export class Settings {
	#configPath: string | null;
	/** A writable root's loaded global layer, or a read-only root's original disk snapshot. */
	#loadedGlobalSettings?: true | RawSettings;
	#cwd: string;
	#agentDir: string;
	#storage: AgentStorageApi | null = null;

	#configFiles: string[] = [];
	/** Global settings from config.yml/config.yaml */
	#global: RawSettings = {};
	/** Project settings from .omp/config.yml etc */
	#project: RawSettings = {};
	#globalToml: RawSettings = {};
	#projectToml: RawSettings = {};
	#globalSettingsFiles: SettingsFileStamps = new Map();
	#projectSettingsFiles: SettingsFileStamps = new Map();
	/** Last successfully loaded native .omp/config.yml contents. */
	#projectFileSettings: RawSettings = {};
	/** Logical config paths whose malformed targets were moved aside. */
	#quarantinedYamlTargets = new Map<string, string>();
	/** Extra config.yml-style overlays passed by CLI */
	#configOverlay: RawSettings = {};
	#configOverlaySources = new WeakMap<RawSettings, readonly RawSettings[]>();
	#writableOverlaySources?: readonly ConfigOverlaySource[];
	/** Project settings file that most recently supplied shellPath. */
	#projectShellPathSource: string | undefined;
	/** Project files to invalidate and watch, including filtered or temporarily missing sources. */
	#projectSourcePaths: string[] = [];
	/** Capability warnings already surfaced for the current project scope; reloads stay quiet. */
	#projectSettingsWarningsSeen = new Set<string>();
	/** Projects already warned about attempting to set global-only keys. */
	#ignoredProjectGlobalOnly = new Set<string>();
	/** Explicit config overlay that most recently supplied shellPath. */
	#overlayShellPathSource: string | undefined;
	/** Runtime overrides (not persisted) */
	#overrides: RawSettings = {};
	/** User session overrides travel with the transcript's artifact directory, not cwd. */
	#session: RawSettings = {};
	#sessionSettingsPath: string | undefined;
	#sessionFileStamp: SettingsFileStamp = null;
	#sessionFileBase: RawSettings = {};
	/** Unresolved same-key edits remain conflicts even after the file baseline advances. */
	#sessionFileConflicts: ReadonlySet<string> | undefined;
	#sessionDirty = false;
	/** Session-local role selection. Role defaults never write the global settings layer. */
	#activeRole: string | null | undefined;
	/** Active atomic model loadout and the pre-loadout runtime values it shadows. */
	#runtimeModelOverrides: RuntimeModelOverrides | undefined;
	#runtimeModelOverrideBaseline:
		| {
				modelRoles: unknown;
				retryFallbackChains: unknown;
				taskAgentModelOverrides: unknown;
		  }
		| undefined;
	/** Settings whose runtime override is a soft-pinned default ({@link pinDefaultValue}). */
	#softPins = new Set<AnySetting>();
	/** Merged view (global + project + overrides) */
	#merged: RawSettings = {};
	/** Monotonic revision of merged layers and cwd-scoped resolution. */
	#revision = 0;
	/**
	 * Registry-owned memo of handle and derivation values for this instance, indexed by
	 * `Derived.slot` and validated against {@link revision}; see `config/registry.ts`.
	 */
	readonly valueCache: (ValueCacheEntry | undefined)[] = [];
	/** Registry-owned warn-once diagnostics of this instance; see `config/registry.ts`. */
	readonly warnState: WarnState = { invalid: new Map(), items: new Map() };
	/** Invalid disk values stay in the raw layers, so a subsequent explicit edit can repair them. */
	#rejectedGlobalSettings = new Map<AnySetting, unknown>();
	#rejectedProjectSettings = new Map<AnySetting, unknown>();
	#startupWarnings: string[] = [];
	#configWarningListeners = new Set<() => void>();

	/** Notify a running session after a newly discovered configuration warning becomes visible. */
	onConfigWarning(listener: () => void): () => void {
		this.#configWarningListeners.add(listener);
		return () => {
			this.#configWarningListeners.delete(listener);
		};
	}

	get startupWarnings(): readonly string[] {
		return this.#startupWarnings;
	}
	/** Change listeners bucketed by the `slot` of the setting they observe ({@link onEffectiveChange}). */
	#changeListeners: (Set<SettingChangeListener> | undefined)[] = [];
	/** Listeners of every setting's changes, registered or not yet ({@link onAnyEffectiveChange}, {@link overlay} forwarders). */
	#anyChangeListeners = new Set<SettingChangeListener>();
	#persistedLayerListeners = new Set<() => void>();
	#persistedLayerSnapshot?: RawSettings[];
	/** Instance this overlay reads through to ({@link overlay}); overlays never persist or write back. */
	#parent: Settings | undefined;
	/** A subagent-derived view inherits its parent's grant authority; host-created overlays do not. */
	#derived = false;
	/** Parent {@link revision} `#merged` was last built from; any other parent revision re-merges. */
	#syncedParentRevision = -1;
	/** Project-free view returned by {@link grantAuthority}, valid while {@link revision} is unchanged. */
	#grantView: { revision: number; view: Settings } | undefined;
	/** File-only views are built lazily for scopes the settings editor visits. */
	#fileScopeViews?: Map<SettingsFileScope, FileScopeView>;

	/**
	 * Global-layer paths written during this session (for partial save), keyed by
	 * `JSON.stringify(segments)`: a record entry key may itself contain dots.
	 */
	#modified = new Map<string, readonly string[]>();
	/** Individual project model roles modified during this session */
	#modifiedProjectModelRoles = new Set<string>();
	/** Individual project role effort selections modified during this session. */
	#modifiedProjectRoleEfforts = new Set<string>();
	/** Registry setting paths awaiting a project-config save. */
	#modifiedProjectValues = new Map<string, readonly string[]>();
	/** Native-file values observed before pending project writes, checked again under its write lock. */
	#modifiedProjectMutations = new Map<string, { segments: readonly string[]; baseValue: unknown }>();
	#globalTomlPath?: string;
	#projectTomlPath?: string;
	#pairedProjectRoleMutations = new Set<string>();
	#activeReceipt?: PendingSettingsReceipt;
	#globalReceipts = new Map<string, PendingSettingsReceipt>();
	#projectReceipts = new Map<string, PendingSettingsReceipt>();
	#globalInFlightReceipts = new Map<string, PendingSettingsReceipt>();
	#projectInFlightReceipts = new Map<string, PendingSettingsReceipt>();
	/** Individual global model roles modified during this session (for partial save) */
	#modifiedGlobalModelRoles = new Set<string>();
	/** Individual global role efforts changed during this session. */
	#modifiedGlobalRoleEfforts = new Set<string>();
	/** Roles whose model and effort must pass the same conflict check. */
	#pairedGlobalRoleMutations = new Set<string>();
	/** Fallback chains whose selectors and effort metadata share one conflict decision. */
	#pairedGlobalFallbackMutations = new Set<string>();
	/** On-disk generations and prior values observed before each pending global mutation, keyed like {@link #modified}. */
	#modifiedPathMutations = new Map<string, PendingYamlMutation>();
	#modifiedGlobalModelRoleMutations = new Map<string, PendingYamlMutation>();
	#modifiedGlobalRoleEffortMutations = new Map<string, PendingYamlMutation>();
	/** Changes whenever a live API mutates a persisted layer. */
	#persistedMutationGeneration = 0;
	/**
	 * Original process-wide model-role overrides captured before a project edit
	 * temporarily replaced them via `#updateRuntimeModelRoleOverride`. Restored
	 * on `reloadForCwd` / `cloneForCwd` so destination projects never inherit the
	 * source-project value. Maps role → original override value (`undefined`
	 * when the role had no runtime override).
	 */
	#savedRuntimeModelRoleOverrides = new Map<string, string | null | undefined>();
	/** The model preset of the session these settings serve ({@link setSessionModelPreset}). */
	#sessionModelPreset: SessionModelPreset | undefined;
	/** Observers of session preset edits a masked config write made ({@link onSessionModelPresetEdit}). */
	#sessionPresetEditListeners = new Set<() => void>();

	/** Legacy `lastChangelogVersion` captured from config.yml during migration (now a marker file). */
	#legacyLastChangelogVersion?: string;

	/** Pending save (debounced) */
	#saveTimer?: NodeJS.Timeout;
	#savePromise?: Promise<void>;
	#projectSaveTimer?: NodeJS.Timeout;
	#projectSavePromise?: Promise<void>;
	#projectWritesFrozen = false;
	/** In-flight layer refresh; concurrent strict reloads share it, others queue behind it. */
	#activeReload?: { kind: LayerRefreshKind; promise: Promise<void> };
	/** Whether {@link startWatching} is active. */
	#watchingFiles = false;
	/** Disposers of the stat polls on config sources, keyed by resolved path. */
	#configPolls = new Map<string, () => void>();
	/** Debounce timer for poll-triggered reloads. */
	#watchReloadTimer?: NodeJS.Timeout;
	/** Low-frequency safety net for lost events, invalidated directory inodes, and failed watches. */
	#watchRecoveryTimer?: NodeJS.Timeout;
	#watchFingerprints = new Map<string, string>();

	/** Whether to persist changes */
	#persist: boolean;
	/** Main-thread instance this worker mirror replicates; set only by {@link Settings.mirror}. */
	#mirror: SettingsMirrorSource | undefined;
	/** {@link SettingsMirrorState.generation} this mirror last adopted; `-1` before the first. */
	#mirrorGeneration = -1;
	/** Bumped by every own-layer or scope rebuild; reported as {@link SettingsMirrorState.generation}. */
	#layerGeneration = 0;
	/** Observers of own-layer and scope changes ({@link onLayersChange}). */
	#layerListeners = new Set<() => void>();

	/**
	 * `projection`: a derived read-only view of another instance ({@link grantAuthority}), not a
	 * session's settings; it stays out of the registry so legacy {@link findScopedSettings}
	 * lookups never resolve to it.
	 */
	private constructor(options: SettingsOptions = {}, { projection = false }: { projection?: boolean } = {}) {
		this.#cwd = path.normalize(options.cwd ?? getProjectDir());
		this.#agentDir = path.normalize(options.agentDir ?? getAgentDir());
		this.#configPath = options.inMemory ? null : path.join(this.#agentDir, MAIN_CONFIG_FILENAMES[0]);
		this.#configFiles = configOverlayPaths(this.#cwd, options.configFiles);
		this.#persist = !options.inMemory && options.readOnly !== true;
		if (!projection) liveSettingsInstances.add(new WeakRef(this));
		if (options.overrides) this.#overrides = this.#overrideLayer(options.overrides);
	}

	/**
	 * Runtime-override layer for dotted constructor `overrides`: legacy ids migrate first, then every
	 * path must belong to a registered setting and every value is normalized and checked like a
	 * handle `override`. `undefined` values are skipped; `null` stays as an unset tombstone.
	 *
	 * @throws Error on an unknown setting or a value its definition rejects.
	 */
	#overrideLayer(overrides: Readonly<Record<string, unknown>>): RawSettings {
		const raw: RawSettings = {};
		for (const key in overrides) {
			const value = overrides[key];
			if (value !== undefined) setByPath(raw, key.split("."), value);
		}
		const layer = this.#migrateRawSettings(raw);
		assertKnownSettingPaths(layer);
		for (const setting of allSettings()) {
			const value = getByPath(layer, setting.segments);
			if (value === undefined || value === null) continue;
			const normalized = setting.definition.normalize ? setting.definition.normalize(value) : value;
			setting.assertWritable(normalized);
			setByPath(layer, setting.segments, normalized);
		}
		return layer;
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Factory Methods
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Initialize the global singleton.
	 * Call once at startup before accessing `settings`. Rejects (never throws) on an invalid
	 * override or configuration.
	 */
	static init(options: SettingsOptions = {}): Promise<Settings> {
		if (globalInstancePromise) return globalInstancePromise;

		const promise = Promise.try(() => new Settings(options).#load());
		globalInstancePromise = promise;

		return promise.then(
			instance => {
				globalInstance = instance;
				clearBoundSettingsMethods();
				globalInstancePromise = Promise.resolve(instance);
				bindEffects(instance);
				return instance;
			},
			error => {
				globalInstance = null;
				globalInstancePromise = null;
				clearBoundSettingsMethods();
				throw error;
			},
		);
	}

	/**
	 * Load effective settings from config.yml and project providers without
	 * opening agent.db, migrating legacy settings, or writing marker files.
	 */
	static loadReadOnly(options: SettingsOptions = {}): Promise<Settings> {
		return Promise.try(() => new Settings({ ...options, readOnly: true }).#loadReadOnly());
	}

	/**
	 * Load a persisted settings instance without touching the global singleton.
	 */
	static loadIsolated(options: SettingsOptions = {}): Promise<Settings> {
		return Promise.try(() => new Settings(options).#load());
	}

	/**
	 * Create an in-memory settings instance without affecting the global singleton.
	 * A supplied storage handle remains shared for runtime data while setting overrides stay non-persistent.
	 */
	static isolated(
		overrides: Readonly<Record<string, unknown>> = {},
		options: { storage?: AgentStorageApi | null } = {},
	): Settings {
		const instance = new Settings({ inMemory: true, overrides });
		instance.#storage = options.storage ?? null;
		instance.#rebuildMerged();
		return instance;
	}

	/**
	 * The operator or SDK host's authority for model grants: a read-only view of the global,
	 * `--config` and runtime layers (an overlay's own over its parent's) without any project layer,
	 * because repository settings files are writable by the agent. Only subagent-derived overlays
	 * delegate to their parent's authority, so a host's own overlay remains authoritative.
	 */
	grantAuthority(): Settings {
		if (this.#derived && this.#parent) return this.#parent.grantAuthority();
		const revision = this.revision;
		if (this.#grantView?.revision === revision) return this.#grantView.view;
		const view = new Settings({ inMemory: true, cwd: this.#cwd, agentDir: this.#agentDir }, { projection: true });
		view.#storage = this.#storage;
		view.#global = this.#operatorLayers();
		inheritWarnings(view, this);
		view.#rebuildMerged();
		this.#grantView = { revision, view };
		return view;
	}

	/**
	 * Global, `--config` and runtime layers merged over an overlay parent's, skipping every project layer.
	 * A session preset only a project config defines resolves to nothing here, so only the session's own
	 * role edits on it grant: its preset roles route but never grant.
	 */
	#operatorLayers(): RawSettings {
		const own = this.#mergeOwnLayers({ ...this.#ownLayers(), project: {} }, { operator: true });
		if (!this.#parent) return own;
		const inherited = this.#sessionModelPreset ? this.#parent.#presetlessView(true) : this.#parent.#operatorLayers();
		return this.#deepMerge(inherited, own);
	}

	/**
	 * Child view: reads fall through to this instance live (a later edit here reaches the
	 * child and its listeners), while overrides and later writes stay local and non-persistent.
	 * Use `derived: true` for subagent-injected settings, which must not grant models.
	 * Plain overlays are host-created authority boundaries.
	 *
	 * @throws Error when `overrides` names an unknown setting or a value its definition rejects.
	 */
	overlay(overrides: Readonly<Record<string, unknown>> = {}, options: { derived?: boolean } = {}): Settings {
		const child = new Settings({ inMemory: true, cwd: this.#cwd, agentDir: this.#agentDir, overrides });
		child.#storage = this.#storage;
		child.#parent = this;
		child.#derived = options.derived ?? false;
		inheritWarnings(child, this);
		child.#rebuildMerged();
		// The parent holds only a weak reference, so a discarded child is collected without an
		// explicit dispose; its listener unsubscribes on the next parent change.
		const ref = new WeakRef(child);
		const forward: SettingChangeListener = setting => {
			const target = ref.deref();
			if (!target) {
				this.#anyChangeListeners.delete(forward);
				return;
			}
			target.#applyParentChange(setting);
		};
		this.#anyChangeListeners.add(forward);
		return child;
	}

	/**
	 * Deep copy of this {@link overlay}'s own layers (its `set` and `override` writes). Passing it to
	 * {@link restoreOverlay} on the same parent rebuilds an equivalent child, so a holder can keep
	 * this plain data instead of the live child with its merged view, memoized values and listeners.
	 */
	overlayLayers(): OverlayLayers {
		return structuredClone({
			global: this.#global,
			overrides: this.#overrides,
			session: this.#session,
			derived: this.#derived,
		});
	}

	/** {@link overlay} of this instance whose own layers are `layers` (from {@link overlayLayers}). */
	restoreOverlay(layers: OverlayLayers): Settings {
		const child = this.overlay({}, { derived: layers.derived });
		child.#global = structuredClone(layers.global);
		child.#overrides = structuredClone(layers.overrides);
		child.#session = structuredClone(layers.session);
		child.#rebuildMerged();
		return child;
	}

	/** Re-merges after a parent change and forwards it unless the child's own layers pin the value. */
	#applyParentChange(setting: AnySetting): void {
		this.#syncParent();
		const own = getByPath(this.#mergeOwnLayers(this.#ownLayers()), setting.segments);
		if (own !== undefined && (typeof own !== "object" || own === null || Array.isArray(own))) return;
		this.#notifyChange(setting);
	}

	/** Re-merges an overlay whose parent changed since the last merge (every parent write bumps its revision). */
	#syncParent(): void {
		if (this.#parent && this.#parent.revision !== this.#syncedParentRevision) this.#remerge();
	}

	/** Merged layers, re-merged first when the parent moved on. */
	#mergedView(): RawSettings {
		this.#syncParent();
		return this.#merged;
	}

	/**
	 * Get the global singleton.
	 * Throws if not initialized.
	 */
	static get instance(): Settings {
		if (!globalInstance) {
			throw new Error("Settings not initialized. Call Settings.init() first.");
		}
		return globalInstance;
	}

	/** Return the initialized or in-flight global settings without starting a writable load. */
	static get current(): Promise<Settings> | null {
		return globalInstancePromise;
	}

	/**
	 * Worker thread: in-memory replica of a main-thread instance, seeded from its {@link mirrorState}
	 * and kept current by {@link applyMirrorState}. It never opens agent.db, config files or locks.
	 * Reads, `onEffectiveChange` listeners, {@link revision} and child {@link overlay}s behave as on
	 * the source; every write and disk operation on the mirror itself goes to `source` (the main
	 * instance stays the single writer), while overlays created from the mirror keep their writes
	 * local like any overlay. A mirror of an overlay is an overlay of `parent`, its parent's mirror.
	 */
	static mirror(source: SettingsMirrorSource, state: SettingsMirrorState, parent?: Settings): Settings {
		const instance = parent
			? parent.overlay({}, { derived: state.derived })
			: new Settings({ inMemory: true, cwd: state.cwd, agentDir: state.agentDir });
		instance.#mirror = source;
		if (source.storage !== undefined) instance.#storage = source.storage;
		instance.applyMirrorState(state);
		return instance;
	}

	/**
	 * Worker bootstrap only: makes `instance`, the {@link mirror} of the main thread's global
	 * settings, this thread's global singleton (`settings`, {@link instance}, {@link current},
	 * unscoped {@link findScopedSettings}) and the driver of process-wide effects, without
	 * {@link init} loading anything.
	 *
	 * @throws Error when `instance` is not a mirror.
	 */
	static installGlobalMirror(instance: Settings): void {
		if (!instance.#mirror) throw new Error("Settings.installGlobalMirror expects a worker mirror");
		if (globalInstance === instance) return;
		releaseGlobalMirrorEffects?.();
		globalInstance = instance;
		globalInstancePromise = Promise.resolve(instance);
		clearBoundSettingsMethods();
		releaseGlobalMirrorEffects = bindEffects(instance);
	}

	/** Whether this instance is a worker {@link mirror} of a main-thread instance. */
	get isMirror(): boolean {
		return this.#mirror !== undefined;
	}

	/** Instance this {@link overlay} reads through to; `undefined` for a root instance. */
	overlayParent(): Settings | undefined {
		return this.#parent;
	}

	/** Main thread: copy of this instance's own layers and scope, for building or refreshing a worker {@link mirror}. */
	mirrorState(): SettingsMirrorState {
		return {
			generation: this.#layerGeneration,
			cwd: this.#cwd,
			agentDir: this.#agentDir,
			configFiles: [...this.#configFiles],
			global: structuredClone(this.#withStartupDefaults(this.#global, this.#rejectedGlobalSettings)),
			project: structuredClone(this.#withStartupDefaults(this.#project, this.#rejectedProjectSettings)),
			globalToml: structuredClone(this.#globalToml),
			projectToml: structuredClone(this.#projectToml),
			globalTomlPath: this.#globalTomlPath,
			projectTomlPath: this.#projectTomlPath,
			configPath: this.#configPath,
			session: structuredClone(this.#session),
			sessionSettingsPath: this.#sessionSettingsPath,
			sessionDirty: this.#sessionDirty,
			activeRole: this.#activeRole,
			runtimeModelOverrides: this.getRuntimeModelOverrides(),
			savedRuntimeModelRoleOverrides: [...this.#savedRuntimeModelRoleOverrides],
			configOverlay: structuredClone(this.#configOverlay),
			legacyConfigOverlaySources: structuredClone(this.#configOverlaySources.get(this.#configOverlay)),
			overrides: structuredClone(this.#overrides),
			softPins: [...this.#softPins].map(setting => setting.id),
			derived: this.#derived,
			projectShellPathSource: this.#projectShellPathSource,
			overlayShellPathSource: this.#overlayShellPathSource,
			sessionModelPreset: this.#sessionModelPreset,
		};
	}

	/**
	 * Worker mirror: adopts a newer {@link mirrorState} of the main instance, then notifies change
	 * listeners (and overlay children) of every setting whose effective value changed, like a disk
	 * reload. A state not newer than the last adopted one is ignored.
	 *
	 * @throws Error when this instance is not a {@link mirror}.
	 */
	applyMirrorState(state: SettingsMirrorState): void {
		if (!this.#mirror) throw new Error("Settings.applyMirrorState expects a worker mirror");
		if (state.generation <= this.#mirrorGeneration) return;
		const previous = this.#mirrorGeneration < 0 ? undefined : this.#snapshot();
		this.#mirrorGeneration = state.generation;
		this.#cwd = state.cwd;
		this.#agentDir = state.agentDir;
		this.#configFiles = [...state.configFiles];
		this.#global = structuredClone(state.global);
		this.#project = structuredClone(state.project);
		this.#globalToml = structuredClone(state.globalToml);
		this.#projectToml = structuredClone(state.projectToml);
		this.#globalTomlPath = state.globalTomlPath;
		this.#projectTomlPath = state.projectTomlPath;
		this.#configPath = state.configPath;
		this.#session = structuredClone(state.session);
		this.#sessionSettingsPath = state.sessionSettingsPath;
		this.#sessionDirty = state.sessionDirty;
		this.#activeRole = state.activeRole;
		this.#runtimeModelOverrides = structuredClone(state.runtimeModelOverrides);
		this.#savedRuntimeModelRoleOverrides = new Map(state.savedRuntimeModelRoleOverrides);
		this.#configOverlay = structuredClone(state.configOverlay);
		if (state.legacyConfigOverlaySources)
			this.#configOverlaySources.set(this.#configOverlay, structuredClone(state.legacyConfigOverlaySources));
		this.#overrides = structuredClone(state.overrides);
		this.#softPins = new Set(
			state.softPins.map(id => {
				const setting = lookupSetting(id);
				if (!setting) throw new Error(`Unknown mirrored setting ${id}`);
				return setting;
			}),
		);
		this.#derived = state.derived;
		this.#projectShellPathSource = state.projectShellPathSource;
		this.#overlayShellPathSource = state.overlayShellPathSource;
		this.#sessionModelPreset = state.sessionModelPreset;
		this.#rebuildMerged();
		if (previous) this.#fireChangesSince(previous);
	}

	/**
	 * Calls `listener` synchronously after every rebuild of this instance's own layers or scope
	 * (writes, reloads, re-scopes; not a parent's changes). Returns the unsubscribe.
	 */
	onLayersChange(listener: () => void): () => void {
		this.#layerListeners.add(listener);
		return () => {
			this.#layerListeners.delete(listener);
		};
	}

	/** Replays `write` on the main instance behind this mirror and adopts the resulting state. */
	#forward(mirror: SettingsMirrorSource, write: SettingsMirrorWrite): void {
		this.applyMirrorState(mirror.write(write));
	}

	/** Runs `refresh` on the main instance behind this mirror and adopts the resulting state. */
	async #forwardRefresh(mirror: SettingsMirrorSource, refresh: SettingsMirrorRefresh): Promise<void> {
		this.applyMirrorState(await mirror.refresh(refresh));
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Core API
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Registry plumbing behind `Setting.get`: the configured value of `id` across all layers
	 * (path-scoped entries resolved for this cwd), or `undefined` when unset — the handle
	 * supplies the default. Read settings through their handles, not this.
	 *
	 * A configured `null` is treated as unset: YAML writes `null` for a key left
	 * without a value (`fallbackChains:`). The handle supplies its declared default,
	 * which can itself be null for an optional selection such as advisor.activationSet.
	 */
	rawValue(setting: AnySetting): unknown {
		if (setting.definition.globalOnly)
			return configuredValue(this.#fileScopeView("global").merged, setting, this.#cwd);
		const merged = this.#mergedView();
		if (
			setting.roleScoped &&
			configuredValue(this.#overrides, setting, this.#cwd) === undefined &&
			configuredValue(this.#session, setting, this.#cwd) === undefined
		) {
			const roleValue = this.activeRole === undefined ? undefined : this.getRoleSetting(this.activeRole, setting);
			if (roleValue !== undefined) return roleValue;
		}
		return configuredValue(merged, setting, this.#cwd);
	}

	/**
	 * Raw value of `setting` beneath this instance's own runtime overrides: the `--config` overlay,
	 * project and global layers over an overlay parent's view. An override deep-merges over a record
	 * here, so `cfg://` session writes check it before removing record entries. `null` counts as unset.
	 */
	underlyingValue(setting: AnySetting): unknown {
		const layers = this.#mergeOwnLayers({ ...this.#ownLayers(), overrides: {} });
		return configuredValue(this.#mergeOverParent(layers), setting, this.#cwd);
	}

	/**
	 * Whether `setting` has an explicitly configured value (global config, project
	 * config, or runtime override) rather than falling back to the schema default.
	 * A configured `null` counts as unset, like in {@link rawValue}.
	 */
	isConfigured(setting: AnySetting): boolean {
		return this.rawValue(setting) !== undefined;
	}

	/**
	 * Layer supplying the effective value of `setting`, in merge precedence order:
	 * runtime override → config overlay → project → global → (overlay parent) → schema default.
	 * A value that merges to `null` is unset and reports `"default"`.
	 */
	getProvenance(setting: AnySetting): SettingProvenance {
		if (!this.isConfigured(setting)) return "default";
		if (setting.definition.globalOnly) return "global";
		const segments = setting.segments;
		if (getByPath(this.#overrides, segments) !== undefined) return "runtime";
		if (getByPath(this.#session, segments) !== undefined) return "session";
		if (
			setting.roleScoped &&
			this.activeRole !== undefined &&
			this.getRoleSetting(this.activeRole, setting) !== undefined
		)
			return "role";
		if (getByPath(this.#configOverlay, segments) !== undefined) return "overlay";
		if (getByPath(projectLayerForMerge(this.#project), segments) !== undefined) return "project";
		if (getByPath(this.#global, segments) !== undefined) return "global";
		return this.#parent?.getProvenance(setting) ?? "default";
	}

	/** Raw value owned by one scope, without copying a higher scope into the editor. */
	readScopeValue(setting: AnySetting, scope: SettingsScope): unknown {
		return structuredClone(
			getByPath(this.#fileScopeLayer(scope), setting.segments) ?? this.#parent?.readScopeValue(setting, scope),
		);
	}

	#readRawScopeValue(setting: AnySetting, scope: SettingsScope): unknown {
		const value = getByPath(this.#fileScopeLayer(scope), setting.segments);
		return value === undefined && this.#parent
			? this.#parent.#readRawScopeValue(setting, scope)
			: structuredClone(value);
	}

	/** Raw value owned by this instance's runtime override layer. */
	readRuntimeOverrideValue(setting: AnySetting): unknown {
		return structuredClone(getByPath(this.#overrides, setting.segments));
	}

	/** Resolve a setting at a file scope without using the non-file layers. */
	resolveFileScopeValue(setting: AnySetting, scope: SettingsFileScope): SettingsResolution {
		if (setting.definition.globalOnly) scope = "global";
		const { layers, merged } = this.#fileScopeView(scope);

		let source: SettingsFileScope | undefined;
		for (const fileScope of SETTINGS_FILE_SCOPES) {
			if (getByPath(layers[fileScope], setting.segments) !== undefined) source = fileScope;
			if (fileScope === scope) break;
		}
		const value = configuredValue(merged, setting, this.#cwd);
		return { value: value === undefined ? setting.default : structuredClone(value), source };
	}

	#fileScopeLayer(scope: SettingsFileScope): RawSettings {
		switch (scope) {
			case "global":
				return this.#global;
			case "project":
				return this.#project;
			case "session":
				return this.#session;
		}
	}

	#fileScopeView(scope: SettingsFileScope): FileScopeView {
		const parent = this.#parent ? this.#parent.#fileScopeView(scope) : undefined;
		const views = (this.#fileScopeViews ??= new Map());
		const cached = views.get(scope);
		if (cached && cached.parent === parent) return cached;

		const layers: OwnLayers = { global: {}, project: {}, session: {}, configOverlay: {}, overrides: {} };
		for (const fileScope of SETTINGS_FILE_SCOPES) {
			const own = this.#fileScopeLayer(fileScope);
			layers[fileScope] = parent ? this.#deepMerge(parent.layers[fileScope], own) : own;
			if (fileScope === scope) break;
		}
		const view = { parent, layers, merged: this.#mergeOwnLayers(layers) };
		views.set(scope, view);
		return view;
	}

	getScopeDetails(setting: AnySetting, scope: SettingsScope): SettingsScopeDetails {
		const winner = setting.provenance(this);
		const rank = { global: 0, project: 1, overlay: 2, session: 3, role: 3, runtime: 4, env: 5, default: -1 };
		return {
			global: this.#readRawScopeValue(setting, "global"),
			project: this.#readRawScopeValue(setting, "project"),
			session: this.#readRawScopeValue(setting, "session"),
			effective: setting.get(this),
			winner,
			shadowed: rank[winner] > rank[scope],
		};
	}

	writeScopeValue(setting: AnySetting, value: unknown, scope: SettingsScope): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "writeScopeValue", id: setting.id, value, scope });
		if (scope === "global") {
			if (value === undefined) setting.unset(this);
			else setting.set(this, value);
			return;
		}
		if (scope === "project") {
			this.writeProjectValue(setting, value);
			return;
		}
		if (value !== undefined) setting.assertWritable(value);
		const previous = setting.get(this);
		this.#session = structuredClone(this.#session);
		if (value === undefined) deleteByPath(this.#session, setting.segments);
		else setByPath(this.#session, setting.segments, structuredClone(value));
		this.#sessionDirty = true;
		this.#rebuildMerged();
		this.#fireIfChanged(setting, previous);
	}

	async clearScope(scope: "session" | "project"): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "clearScope", scope });
		if (scope === "project") {
			for (const setting of allSettings()) {
				if (this.readScopeValue(setting, scope) !== undefined) this.writeProjectValue(setting, undefined);
			}
			await this.flush();
			return;
		}
		const previous = this.#snapshot();
		this.#session = {};
		this.#sessionDirty = true;
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
		await this.saveSessionSettings();
	}

	get hasUnsavedSessionSettings(): boolean {
		return this.#sessionDirty;
	}

	/** Currently bound session settings sidecar, independent of the session manager's transcript pointer. */
	get sessionSettingsFile(): string | undefined {
		return this.#sessionSettingsPath;
	}

	/** Bind only at a session identity change; changing cwd must not rebind this path. */
	async attachSessionFile(sessionFile: string | undefined): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "attachSessionFile", sessionFile });
		const nextPath = sessionFile?.endsWith(".jsonl")
			? path.join(sessionFile.slice(0, -6), "settings.yml")
			: undefined;
		if (nextPath === this.#sessionSettingsPath) return;
		await this.saveSessionSettings();
		const file: { stamp: SettingsFileStamp; yaml?: Buffer; toml?: Buffer } = nextPath
			? await checkSessionSettingsFiles(nextPath)
			: { stamp: null };
		this.#replaceSessionLayer(nextPath, this.#readSessionSettings(nextPath, file), file.stamp);
	}

	/** Reload the bound sidecar after editing it. Save pending session settings before opening the editor. */
	async reloadSessionSettings(): Promise<void> {
		if (this.#mirror) throw new Error("Session settings must be reloaded on the owning instance.");
		const filePath = this.#sessionSettingsPath;
		if (!filePath) return;
		const file = await checkSessionSettingsFiles(filePath);
		const loaded = this.#readSessionSettings(filePath, file);
		if (filePath !== this.#sessionSettingsPath) return;
		if (this.#sessionDirty) throw new Error("Cannot reload session settings with unsaved changes.");
		this.#replaceSessionLayer(filePath, loaded, file.stamp);
	}

	/** Reconcile external file changes, optionally limited to the bound session sidecar. */
	async recheckSettingsFiles(scope?: "session"): Promise<void> {
		// Worker mirrors never read from disk. The interactive editor runs on the owner.
		if (this.#mirror) return;
		if (scope !== "session") await this.#parent?.recheckSettingsFiles();
		await this.#exclusive("recheck", async () => {
			await this.#recheckSessionSettings();
			if (scope === "session") return;
			const [global, project] = await Promise.all([
				checkSettingsFiles(this.#globalSettingsFiles.keys(), this.#globalSettingsFiles),
				checkSettingsFiles(this.#projectSettingsFiles.keys(), this.#projectSettingsFiles),
			]);
			const globalChanged = settingsFilesChanged(this.#globalSettingsFiles, global);
			const projectChanged = settingsFilesChanged(this.#projectSettingsFiles, project);
			// Leave synchronous directory re-arming to the existing periodic watcher recovery.
			if (globalChanged || projectChanged) {
				await this.#reloadPersistedLayers("keep-last-good", {
					global: globalChanged ? global : undefined,
					project: projectChanged ? project : undefined,
				});
			}
		});
	}

	async #recheckSessionSettings(): Promise<void> {
		const filePath = this.#sessionSettingsPath;
		if (!filePath) return;
		try {
			const baseline = this.#sessionFileStamp;
			const file = await checkSessionSettingsFiles(filePath);
			if (filePath !== this.#sessionSettingsPath || baseline !== this.#sessionFileStamp || file.stamp === baseline) {
				return;
			}
			const external = this.#readSessionSettings(filePath, file);
			if (this.#sessionDirty) this.#reconcileSessionSettings(filePath, external, file.stamp, "recheck");
			else this.#replaceSessionLayer(filePath, external, file.stamp);
		} catch (error) {
			logger.warn("Settings: keeping last good session config; on-disk change failed to load", {
				path: filePath,
				error: String(error),
			});
		}
	}

	/** `settings.toml` beside the sidecar replaces its YAML per top-level key; a TOML root null clears the key. */
	#readSessionSettings(filePath: string | undefined, files: { yaml?: Buffer; toml?: Buffer }): RawSettings {
		if (files.yaml === undefined && files.toml === undefined) return {};
		const layers = parseSessionSettingsLayers(filePath, files);
		const toml = layers.toml;
		// Only an explicit TOML null masks a YAML key; YAML nulls still reach validation.
		this.#migrateRawSettings(layers.yaml, false);
		if (toml) this.#migrateRawSettings(toml, false);
		const effective = this.#migrateClassifierPair(
			layers.yaml,
			toml ?? {},
			this.#classifierContext(this.#global, this.#project, this.#configOverlay),
		);
		if (toml) {
			for (const key of Object.keys(toml)) {
				if (toml[key] === null && effective[key] === null) delete effective[key];
			}
		}
		assertKnownSettingPaths(effective);
		for (const setting of allSettings()) {
			const value = getByPath(effective, setting.segments);
			if (value !== undefined) setting.assertWritable(value);
		}
		return effective;
	}

	#replaceSessionLayer(
		filePath: string | undefined,
		loaded: RawSettings,
		stamp: SettingsFileStamp,
		merged = loaded,
		conflicts?: ReadonlySet<string>,
	): void {
		const previous = this.#snapshot();
		this.#sessionSettingsPath = filePath;
		this.#session = merged;
		this.#sessionFileStamp = stamp;
		this.#sessionFileBase = loaded;
		this.#sessionFileConflicts = conflicts;
		this.#sessionDirty = merged !== loaded;
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
	}

	#reconcileSessionSettings(
		filePath: string,
		external: RawSettings,
		stamp: SettingsFileStamp,
		mode: "recheck" | "save",
	): void {
		let merged = external;
		let conflicts: Set<string> | undefined;
		for (const { id, segments } of allSettings()) {
			const old = getByPath(this.#sessionFileBase, segments);
			const local = getByPath(this.#session, segments);
			if (settingValuesEqual(old, local)) continue;
			const remote = getByPath(external, segments);
			if (settingValuesEqual(local, remote)) continue;
			if (this.#sessionFileConflicts?.has(id) || !settingValuesEqual(old, remote)) {
				if (mode === "save") {
					throw new Error(`Cannot save session settings: ${id} changed both on disk and in memory (${filePath}).`);
				}
				(conflicts ??= new Set()).add(id);
			}
			if (merged === external) merged = structuredClone(external);
			if (local === undefined) deleteByPath(merged, segments);
			else setByPath(merged, segments, local);
		}
		if (conflicts && !this.#sessionFileConflicts) {
			logger.warn(
				"Settings: session file changed with conflicting unsaved edits; keeping the local values for those settings",
				{
					path: filePath,
					settings: [...conflicts],
				},
			);
		}
		this.#replaceSessionLayer(filePath, external, stamp, merged, conflicts);
	}

	async saveSessionSettings(): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "saveSessionSettings" });
		if (!this.#sessionDirty || !this.#sessionSettingsPath) return;
		await this.#exclusive("session-save", () => this.#saveSessionSettings());
	}

	async #saveSessionSettings(): Promise<void> {
		const filePath = this.#sessionSettingsPath;
		if (!this.#sessionDirty || !filePath) return;
		const baseline = this.#sessionFileStamp;
		const file = await checkSessionSettingsFiles(filePath);
		if (filePath !== this.#sessionSettingsPath || !this.#sessionDirty) return;
		if (file.stamp !== baseline || this.#sessionFileConflicts) {
			const external = file.stamp === baseline ? this.#sessionFileBase : this.#readSessionSettings(filePath, file);
			this.#reconcileSessionSettings(filePath, external, file.stamp, "save");
			if (!this.#sessionDirty) return;
		}
		const snapshot = this.#session;
		let stamp: SettingsFileStamp;
		if (file.toml === undefined) {
			const content = stringifyYamlConfig(snapshot);
			await writeFileAtomically(filePath, content);
			stamp = Bun.hash.xxHash64(content);
		} else {
			// The TOML sibling owns setting changes; only remove legacy Classifier data from YAML.
			const tomlSource = file.toml.toString("utf8");
			const layers = parseSessionSettingsLayers(filePath, file);
			let yamlStamp = file.yamlStamp;
			let yamlMigration: string | undefined;
			if (file.yaml && hasLegacyClassifier(layers.yaml)) {
				this.#migrateRawSettings(layers.yaml, false);
				if (layers.toml) this.#migrateRawSettings(layers.toml, false);
				const before = structuredClone(layers.yaml);
				this.#migrateClassifierPair(
					layers.yaml,
					layers.toml ?? {},
					this.#classifierContext(this.#global, this.#project, this.#configOverlay),
				);
				const source = file.yaml.toString("utf8");
				const migrated = patchClassifierYaml(source, before, layers.yaml);
				if (migrated !== source) {
					yamlMigration = migrated;
					yamlStamp = Bun.hash.xxHash64(migrated);
				}
			}
			const content = patchSettingsToml(tomlSource, sessionTomlOverlay(layers.yaml, layers.toml ?? {}, snapshot));
			if (content !== tomlSource) await writeFileAtomically(tomlSiblingPath(filePath), content);
			if (yamlMigration !== undefined) await writeFileAtomically(filePath, yamlMigration);
			stamp = sessionSettingsStamp(yamlStamp, Bun.hash.xxHash64(content));
		}
		if (filePath !== this.#sessionSettingsPath) return;
		this.#sessionFileBase = snapshot;
		this.#sessionFileStamp = stamp;
		this.#sessionFileConflicts = undefined;
		if (snapshot === this.#session) {
			this.#sessionDirty = false;
			this.#rebuildMerged();
		}
	}

	/** Quit decisions share the same scope writers as the menus. */
	async settleSessionSettings(choice: "session" | "project" | "discard"): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "settleSessionSettings", choice });
		if (choice === "project") {
			for (const setting of allSettings()) {
				const value = this.readScopeValue(setting, "session");
				if (value !== undefined) this.writeProjectValue(setting, value);
			}
			await this.flush();
		}
		if (choice !== "session") await this.clearScope("session");
		else await this.saveSessionSettings();
	}

	/**
	 * Highest layer that replaces the global value of list `setting` instead of merging with it: a
	 * runtime override (not a soft-pinned default), or a `--config` overlay / project value that is
	 * `null` or empty. `undefined` when the global list is in effect.
	 */
	listReplacedBy(setting: AnySetting): SettingProvenance | undefined {
		const segments = setting.segments;
		if (getByPath(this.#overrides, segments) !== undefined && !this.#softPins.has(setting)) return "runtime";
		for (const [layer, values] of [
			["overlay", this.#configOverlay],
			["project", projectLayerForMerge(this.#project)],
		] as const) {
			const value = getByPath(values, segments);
			if (value === null || (Array.isArray(value) && value.length === 0)) return layer;
		}
		return this.#parent?.listReplacedBy(setting);
	}

	/**
	 * Whether a runtime override — a CLI flag, a session-only write, an SDK override — sets `setting`
	 * here or on an overlay parent. Such an override outranks the setting's environment variable; a
	 * soft-pinned protocol default does not.
	 */
	hasRuntimeOverride(setting: AnySetting): boolean {
		const own = getByPath(this.#overrides, setting.segments);
		if (own !== undefined && own !== null && !this.#softPins.has(setting)) return true;
		const session = getByPath(this.#session, setting.segments);
		if (session !== undefined && session !== null) return true;
		return this.#parent?.hasRuntimeOverride(setting) ?? false;
	}

	/**
	 * This instance's own runtime override of `setting`, not an overlay parent's; undefined when none.
	 * A record patch applies over it, so the entries it leaves out keep the layer that supplies them.
	 */
	ownOverrideValue(setting: AnySetting): unknown {
		return getByPath(this.#overrides, setting.segments);
	}

	/**
	 * Whether the bound session preset decides `setting` (`key`: one `modelRoles` entry), so a global
	 * write of it becomes this session's preset edit rather than config (see {@link writeValue}).
	 */
	sessionPresetDecides(setting: AnySetting, key?: string): boolean {
		if (setting === cfgDefaultThinkingLevel) {
			return this.#boundSessionPresetValues()?.defaultThinkingLevel !== undefined;
		}
		return setting === cfgModelRoles && key !== undefined && this.#sessionPresetMasksRole(key);
	}

	/**
	 * Registry plumbing behind `Setting.set` / `Setting.override`: writes `value` for `setting` to the
	 * global layer (persisted in the background; releases a soft pin, see {@link pinDefaultValue}) or
	 * the runtime-override layer, then notifies change listeners (process-wide effects apply
	 * synchronously). On an {@link overlay} both layers are local to the overlay.
	 *
	 * @throws Error when the value does not fit the definition's type or fails its `items`/`validate` check.
	 */
	writeValue(setting: AnySetting, value: unknown, layer: "global" | "override"): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "writeValue", id: setting.id, value, layer });
		setting.assertWritable(value);
		if (layer === "global") {
			if (
				setting === cfgDefaultThinkingLevel &&
				this.#boundSessionPresetValues()?.defaultThinkingLevel !== undefined
			) {
				this.#editSessionModelPreset({ defaultThinkingLevel: value as SessionModelPreset["defaultThinkingLevel"] });
				return;
			}
			if (setting === cfgModelRoles) {
				const masked = this.#divertMaskedModelRoles(value);
				if (masked) {
					if (masked.rest !== undefined) this.writeValue(setting, masked.rest, layer);
					this.#editSessionModelPreset({ roles: masked.edits });
					return;
				}
			}
		}
		if (layer === "override" && setting === cfgModelRoles) {
			this.#savedRuntimeModelRoleOverrides.clear();
		}
		if (layer === "override") this.#softPins.delete(setting);
		const prev = setting.get(this);
		const presetPrev = this.#sessionPresetValuesBefore(setting);
		// Re-setting the persisted global value is a no-op for config.yml: staging it would still
		// queue a full re-read, rewrite, fsync, and rename of the file.
		const persistGlobal =
			layer === "global" && (this.#activeReceipt !== undefined || !this.#globalWriteIsNoop(setting.segments, value));
		if (layer === "global") {
			if (persistGlobal) this.#stageGlobal(setting.segments, value);
			this.#releaseSoftPin(setting);
		} else {
			setByPath(this.#overrides, setting.segments, value);
		}
		this.#rebuildMerged();
		if (persistGlobal) this.#queueSave();
		this.#fireIfChanged(setting, prev, presetPrev);
	}

	/**
	 * Registry plumbing behind `Setting.unset`: removes `setting` from the global layer (the removal
	 * is persisted in the background) and releases its soft pin, so the remaining layers — or else
	 * the default — supply the value.
	 */
	unsetGlobalValue(setting: AnySetting): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "unsetGlobalValue", id: setting.id });
		const current = getByPath(this.#global, setting.segments);
		if (current === undefined && !this.#softPins.has(setting) && !this.#activeReceipt) return;
		const prev = setting.get(this);
		const presetPrev = this.#sessionPresetValuesBefore(setting);
		this.#releaseSoftPin(setting);
		if (current !== undefined || this.#activeReceipt) this.#stageGlobal(setting.segments, undefined);
		this.#rebuildMerged();
		if (current !== undefined) this.#queueSave();
		this.#fireIfChanged(setting, prev, presetPrev);
	}

	/**
	 * Registry plumbing behind `Setting.setEntry`: writes `value` as the `key` entry of record `setting`
	 * in the global layer (`undefined` removes the entry). The record's other entries, and every entry
	 * another layer supplies, stay untouched, and only that entry is persisted; otherwise like a global
	 * {@link writeValue}.
	 *
	 * @throws Error when `setting` is not a record or the entry fails the definition's `validate` check.
	 */
	writeEntry(setting: AnySetting, key: string, value: unknown): void {
		if (!this.#mirror && setting === cfgModelRoles && this.#sessionPresetMasksRole(key)) {
			this.#editSessionModelPreset({ roles: { [key]: modelRoleValueFromUnknown(value) ?? null } });
			return;
		}
		if (setting.type !== "record") throw new Error(`Setting ${setting.id} is not a record`);
		if (this.#mirror) return this.#forward(this.#mirror, { op: "writeEntry", id: setting.id, key, value });
		if (value !== undefined) setting.assertWritable({ [key]: value });
		const record = getByPath(this.#global, setting.segments);
		// An entry re-set to its persisted value stages nothing (no config.yml rewrite).
		const staged =
			this.#activeReceipt !== undefined ||
			(value !== undefined
				? !this.#globalWriteIsNoop([...setting.segments, key], value)
				: isRecord(record) && Object.hasOwn(record, key));
		if (!staged && !this.#softPins.has(setting)) return;
		const prev = setting.get(this);
		const presetPrev = this.#sessionPresetValuesBefore(setting);
		this.#releaseSoftPin(setting);
		if (staged) {
			// Replace rather than mutate the record: the merged view and cached reads may share it.
			if (isRecord(record)) setByPath(this.#global, setting.segments, { ...record });
			this.#stageGlobal([...setting.segments, key], value);
		}
		this.#rebuildMerged();
		if (staged) this.#queueSave();
		this.#fireIfChanged(setting, prev, presetPrev);
	}

	/**
	 * Registry plumbing behind `Setting.setMember`: adds (`member`) or removes `item` in list `setting`
	 * of the global layer, seeded from the default when that layer has no list, so the persisted list
	 * changes by that item only; otherwise like a global {@link writeValue}.
	 *
	 * @throws Error when `setting` is not a list or the resulting list fails its `items`/`validate` check.
	 */
	writeMember(setting: AnySetting, item: string, { member }: { member: boolean }): void {
		if (setting.type !== "array") throw new Error(`Setting ${setting.id} is not a list`);
		if (this.#mirror) return this.#forward(this.#mirror, { op: "writeMember", id: setting.id, item, member });
		const list = getByPath(this.#global, setting.segments);
		const defaultList = setting.default;
		const base: readonly unknown[] = Array.isArray(list) ? list : Array.isArray(defaultList) ? defaultList : [];
		const present = base.includes(item);
		if (present === member && !this.#softPins.has(setting) && !this.#activeReceipt) return;
		let next = [...base];
		if (present !== member) next = member ? [...base, item] : base.filter(entry => entry !== item);
		this.writeValue(setting, next, "global");
	}

	/**
	 * Applies `value` at `segments` of the global layer (`undefined` removes it) and queues that path —
	 * a setting, or one entry of a record setting — for the next save.
	 */
	#stageGlobal(segments: readonly string[], value: unknown): void {
		this.#trackReceipt("global", segments);
		const key = JSON.stringify(segments);
		this.#captureGlobalMutation(key, this.#modifiedPathMutations, getByPath(this.#global, segments));
		if (value === undefined) deleteByPath(this.#global, segments);
		else setByPath(this.#global, segments, value);
		this.#persistedMutationGeneration++;
		this.#modified.set(key, segments);
		this.#refreshWritableConfigOverlay();
	}

	/** Drops `setting`'s soft-pinned default override, if any (the caller rebuilds the merged view). */
	#releaseSoftPin(setting: AnySetting): void {
		if (!this.#softPins.delete(setting)) return;
		deleteByPath(this.#overrides, setting.segments);
	}

	/**
	 * Registry plumbing behind `Setting.pinDefault`: overrides `setting` with its default unless a
	 * layer configures it, keeping the override soft — a global write or unset of the setting, or a
	 * disk reload or re-scope that makes a persisted layer configure it, drops it, and an explicit
	 * override/clear ends it.
	 */
	pinDefaultValue(setting: AnySetting): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "pinDefaultValue", id: setting.id });
		const value = setting.default;
		if (value === undefined || this.isConfigured(setting)) return;
		this.writeValue(setting, value, "override");
		this.#softPins.add(setting);
	}

	/**
	 * Removes from `layers.overrides` (replaced by a copy) every soft pin the persisted `layers`
	 * (global, project, `--config` overlay, parent) now configure; returns the settled settings.
	 */
	#settlePins(layers: OwnLayers): AnySetting[] {
		if (this.#softPins.size === 0) return [];
		const persisted = this.#mergeOverParent(this.#mergeOwnLayers({ ...layers, overrides: {} }));
		const settled = [...this.#softPins].filter(setting => {
			const value = getByPath(persisted, setting.segments);
			return value !== undefined && value !== null;
		});
		if (settled.length === 0) return settled;
		layers.overrides = structuredClone(layers.overrides);
		for (const setting of settled) deleteByPath(layers.overrides, setting.segments);
		return settled;
	}

	/** Return a detached snapshot of the active volatile model loadout maps. */
	getRuntimeModelOverrides(): RuntimeModelOverrides | undefined {
		return this.#runtimeModelOverrides ? structuredClone(this.#runtimeModelOverrides) : undefined;
	}

	/** Normalize a saved loadout before both validating and installing its selectors. */
	normalizeRuntimeModelLoadout<T extends RuntimeModelOverrides>(overrides: T): T {
		const validated = validateRuntimeModelOverrides(overrides);
		const raw = {
			modelRoles: validated.modelRoles,
			retry: { fallbackChains: validated.retryFallbackChains },
			task: { agentModelOverrides: validated.taskAgentModelOverrides },
		};
		const lower = this.#classifierContext(this.#global, this.#project, this.#configOverlay, this.#session);
		const patterns = classifierPatterns(extendClassifierContext(lower, raw));
		this.#migrateLiveClassifierSettings(raw, lower);
		return {
			...overrides,
			...(Object.hasOwn(overrides, "mainModel") &&
			"mainModel" in overrides &&
			typeof overrides.mainModel === "string"
				? { mainModel: inlineClassifierSelector(overrides.mainModel, patterns) }
				: {}),
			modelRoles: raw.modelRoles,
			retryFallbackChains: raw.retry.fallbackChains,
			taskAgentModelOverrides: raw.task.agentModelOverrides,
		};
	}

	/**
	 * Atomically replace or clear the volatile model loadout maps (model roles, retry fallback
	 * chains, task agent model overrides). Validation and cloning complete before the override
	 * layer is mutated; listeners fire once, after all three maps are in place.
	 */
	applyRuntimeOverridesAtomically(overrides: RuntimeModelOverrides | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "applyRuntimeOverridesAtomically", overrides });
		if (
			overrides === undefined &&
			this.#runtimeModelOverrides === undefined &&
			this.#runtimeModelOverrideBaseline === undefined
		) {
			return;
		}
		const validated = overrides === undefined ? undefined : this.normalizeRuntimeModelLoadout(overrides);
		const previous = this.#snapshot();
		if (validated && !this.#runtimeModelOverrideBaseline) {
			this.#runtimeModelOverrideBaseline = {
				modelRoles: structuredClone(getByPath(this.#overrides, ["modelRoles"])),
				retryFallbackChains: structuredClone(getByPath(this.#overrides, ["retry", "fallbackChains"])),
				taskAgentModelOverrides: structuredClone(getByPath(this.#overrides, ["task", "agentModelOverrides"])),
			};
		}

		const nextOverrides = structuredClone(this.#overrides);
		const assignOrDelete = (segments: string[], value: unknown): void => {
			if (value !== undefined) setByPath(nextOverrides, segments, value);
			else deleteByPath(nextOverrides, segments);
		};
		const source = validated ?? this.#runtimeModelOverrideBaseline;
		assignOrDelete(["modelRoles"], source?.modelRoles);
		assignOrDelete(["retry", "fallbackChains"], source?.retryFallbackChains);
		assignOrDelete(["task", "agentModelOverrides"], source?.taskAgentModelOverrides);

		this.#overrides = nextOverrides;
		this.#runtimeModelOverrides = validated;
		if (!validated) this.#runtimeModelOverrideBaseline = undefined;
		this.#savedRuntimeModelRoleOverrides.clear();
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
	}

	/** Persist a registry setting to this project's config without changing user settings. */
	writeProjectValue(setting: AnySetting, value: unknown): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "writeProjectValue", id: setting.id, value });
		if (value !== undefined) setting.assertWritable(value);
		this.#captureProjectMutation(setting.segments);
		const previous = setting.get(this);
		if (value === undefined) deleteByPath(this.#project, setting.segments);
		else setByPath(this.#project, setting.segments, structuredClone(value));
		this.#modifiedProjectValues.set(setting.id, setting.segments);
		this.#persistedMutationGeneration++;
		this.#rebuildMerged();
		this.#fireIfChanged(setting, previous);
		this.#queueProjectSave();
	}

	/** Registry plumbing behind `Setting.clearOverride`: drops the runtime override of `setting`. */
	clearOverrideValue(setting: AnySetting): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "clearOverrideValue", id: setting.id });
		if (setting === cfgModelRoles) this.#savedRuntimeModelRoleOverrides.clear();
		this.#softPins.delete(setting);
		if (getByPath(this.#overrides, setting.segments) === undefined) return;
		const prev = setting.get(this);
		const presetPrev = this.#sessionPresetValuesBefore(setting);
		deleteByPath(this.#overrides, setting.segments);
		this.#rebuildMerged();
		this.#fireIfChanged(setting, prev, presetPrev);
	}

	/** Effective value of every setting (in registration order), captured before a bulk layer refresh. */
	#snapshot(): unknown[] {
		return allSettings().map(setting => setting.get(this));
	}

	/**
	 * Notifies change listeners for every setting whose effective value differs from
	 * `previous` (disk reload, save-time merge, project re-scope).
	 */
	#fireChangesSince(previous: readonly unknown[]): void {
		const settings = allSettings();
		for (let i = 0; i < previous.length; i++) {
			const setting = settings[i];
			if (!settingValuesEqual(setting.get(this), previous[i])) this.#notifyChange(setting);
		}
		// Role-setting consumers can also depend on the supplying scope, not just its value.
		this.#notifyChange(cfgRoleSettings);
		this.#notifyPersistedLayersChange();
	}

	/**
	 * With a session preset bound, a `modelPresets` write can move the roles and default thinking
	 * level the preset supplies: their effective values before the write of `setting`, for
	 * {@link #fireIfChanged}. Undefined for any other write.
	 */
	#sessionPresetValuesBefore(setting: AnySetting): [roles: unknown, thinking: unknown] | undefined {
		if (setting !== cfgModelPresets || !this.#sessionModelPreset) return undefined;
		return [cfgModelRoles.get(this), cfgDefaultThinkingLevel.get(this)];
	}

	#fireIfChanged(setting: AnySetting, prev: unknown, presetPrev?: [roles: unknown, thinking: unknown]): void {
		if (!Object.is(setting.get(this), prev)) this.#notifyChange(setting);
		if (!presetPrev) return;
		if (!settingValuesEqual(cfgModelRoles.get(this), presetPrev[0])) this.#notifyChange(cfgModelRoles);
		if (!Object.is(cfgDefaultThinkingLevel.get(this), presetPrev[1])) this.#notifyChange(cfgDefaultThinkingLevel);
	}

	/** Runs the listeners observing `setting`, then those observing every setting (overlay children included). */
	#notifyChange(setting: AnySetting): void {
		const listeners = this.#changeListeners[setting.slot];
		if (listeners) runChangeListeners(listeners, setting);
		if (this.#anyChangeListeners.size > 0) runChangeListeners(this.#anyChangeListeners, setting);
	}

	/**
	 * Registry plumbing behind `Derived.listen` and `effect`: calls `listener` synchronously
	 * whenever the effective value of one of `sources` changes in this instance. Returns the
	 * unsubscribe. Consumers observe settings through handles instead.
	 */
	onEffectiveChange(sources: readonly AnySetting[], listener: SettingChangeListener): () => void {
		for (const source of sources) (this.#changeListeners[source.slot] ??= new Set()).add(listener);
		return () => {
			for (const source of sources) this.#changeListeners[source.slot]?.delete(listener);
		};
	}

	/**
	 * Calls `listener` synchronously whenever any setting's effective value changes in this
	 * instance, including settings registered after the call. Returns the unsubscribe.
	 */
	onAnyEffectiveChange(listener: SettingChangeListener): () => void {
		this.#anyChangeListeners.add(listener);
		return () => {
			this.#anyChangeListeners.delete(listener);
		};
	}

	/**
	 * Observe adopted native layers even when a higher scope hides their values.
	 * Equal reloads and runtime overrides do not emit; no file writer is added.
	 */
	onPersistedLayersChange(listener: () => void): () => void {
		if (this.#persistedLayerListeners.size === 0)
			this.#persistedLayerSnapshot = structuredClone(this.#persistedLayers());
		this.#persistedLayerListeners.add(listener);
		const stopParent = this.#parent?.onPersistedLayersChange(listener);
		return () => {
			stopParent?.();
			this.#persistedLayerListeners.delete(listener);
			if (this.#persistedLayerListeners.size === 0) this.#persistedLayerSnapshot = undefined;
		};
	}

	#persistedLayers(): RawSettings[] {
		return [this.#global, this.#globalToml, this.#project, this.#projectToml, this.#configOverlay];
	}

	#notifyPersistedLayersChange(): void {
		if (this.#persistedLayerListeners.size === 0) return;
		const layers = this.#persistedLayers();
		if (Bun.deepEquals(layers, this.#persistedLayerSnapshot)) return;
		this.#persistedLayerSnapshot = structuredClone(layers);
		for (const listener of Array.from(this.#persistedLayerListeners)) {
			try {
				listener();
			} catch (error) {
				logger.warn("Settings: persisted-layer listener failed", { error: String(error) });
			}
		}
	}

	/** Set once this instance is discarded; background saves become no-ops. */
	#savesCancelled = false;

	/**
	 * Drop pending debounced saves and refuse any further background writes.
	 * Used when an instance is being discarded (test teardown): an armed timer
	 * or a chained in-flight save on a dropped instance would otherwise fire
	 * later and race the successor's file locks. Also stops config-file watching.
	 */
	cancelPendingSaves(): void {
		this.#savesCancelled = true;
		this.stopWatching();
		clearTimeout(this.#saveTimer);
		this.#saveTimer = undefined;
		clearTimeout(this.#projectSaveTimer);
		this.#projectSaveTimer = undefined;
	}

	/**
	 * Apply on-disk edits live: stat-poll config.yml, the project settings
	 * files, and `--config` overlays, and run a debounced keep-last-good reload
	 * (a file that fails to parse or validate keeps its layer's last good
	 * values; a single value this build cannot read keeps its last good value).
	 * Each poll stats its path through every symlink, so atomic saves and
	 * retargeted links surface like edits. Arming a poll also schedules one
	 * reload, so edits that landed before it went live are not lost. Only the
	 * persisting process-global instance watches; other instances ignore the
	 * call. Stopped by {@link stopWatching} / {@link cancelPendingSaves}.
	 */
	startWatching(): void {
		if (this.#watchingFiles || !this.#persist || this.#savesCancelled || globalInstance !== this) return;
		this.#watchingFiles = true;
		this.#syncConfigPolls();
	}

	/** Stop config-file watching started by {@link startWatching}; idempotent. */
	stopWatching(): void {
		this.#watchingFiles = false;
		clearTimeout(this.#watchReloadTimer);
		this.#watchReloadTimer = undefined;
		for (const stop of this.#configPolls.values()) stop();
		this.#configPolls.clear();
	}

	/** Every current config source, resolved; missing ones are polled too, so their creation is seen. */
	#configWatchPaths(): Set<string> {
		const projectCwd = path.resolve(this.#cwd);
		const projectConfigDir = getProjectAgentDir(projectCwd);
		const files = [
			...MAIN_CONFIG_FILENAMES.map(filename => path.join(this.#agentDir, filename)),
			path.join(this.#agentDir, SETTINGS_TOML),
			path.join(this.#agentDir, CONFIG_TOML),
			path.join(projectConfigDir, "config.yml"),
			path.join(projectConfigDir, SETTINGS_TOML),
			path.join(projectConfigDir, CONFIG_TOML),
			path.join(projectConfigDir, "settings.json"),
			...this.#projectSourcePaths,
			...this.#configFiles,
			...this.#configFiles.map(file => tomlSiblingPath(file)),
		];
		return new Set(files.map(file => path.resolve(file)));
	}

	/** Reconcile the stat polls with the current config sources. */
	#syncConfigPolls(): void {
		if (!this.#watchingFiles) return;
		const files = this.#configWatchPaths();
		for (const [file, stop] of this.#configPolls) {
			if (files.has(file)) continue;
			stop();
			this.#configPolls.delete(file);
		}
		let armed = false;
		for (const file of files) {
			if (this.#configPolls.has(file)) continue;
			this.#configPolls.set(
				file,
				pollFile(file, () => this.#scheduleWatchReload(), CONFIG_POLL_INTERVAL_MS),
			);
			armed = true;
		}
		// The sources were last read before a new poll took its first stat,
		// which is its baseline: a write in between raises no change. Re-read
		// once; the next sync adds nothing new, so it settles.
		if (armed) this.#scheduleWatchReload();
	}

	#scheduleWatchReload(): void {
		if (!this.#watchingFiles) return;
		clearTimeout(this.#watchReloadTimer);
		this.#watchReloadTimer = setTimeout(() => {
			this.#watchReloadTimer = undefined;
			void this.#reloadFromWatch();
		}, CONFIG_WATCH_DEBOUNCE_MS);
		this.#watchReloadTimer.unref();
	}

	/** Shared watcher/explicit-Apply path: adopt each valid durable layer and notify live consumers. */
	async applySettingsReload(): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "applySettingsReload" });
		if (!this.#persist) return;
		await this.#exclusive("keep-last-good", () => this.#reloadPersistedLayers("keep-last-good"));
		this.#syncConfigPolls();
	}

	async #reloadFromWatch(): Promise<void> {
		if (!this.#watchingFiles) return;
		try {
			await this.applySettingsReload();
		} catch (error) {
			logger.warn("Settings: failed to apply on-disk config change", { error: String(error) });
		}
	}

	/** Drain debounced writes before journals and their workspace are handed to `omp mv`. */
	async freezeProjectWrites(): Promise<void> {
		this.#projectWritesFrozen = true;
		try {
			await this.flush();
		} catch (error) {
			this.#projectWritesFrozen = false;
			throw error;
		}
	}

	thawProjectWrites(): void {
		this.#projectWritesFrozen = false;
	}

	/**
	 * Persist one validated native mutation and return the decision made under
	 * the YAML write lock. A stale intent remains a conflict even when another
	 * writer saved an identical value. Existing setters retain their signatures.
	 */
	async persistWithReceipt(mutate: () => void): Promise<SettingsMutationReceipt> {
		if (this.#activeReceipt) throw new Error("Settings persistence receipts cannot be nested");
		const receipt: PendingSettingsReceipt = { conflicts: new Set() };
		this.#activeReceipt = receipt;
		try {
			mutate();
		} finally {
			this.#activeReceipt = undefined;
		}
		await this.flush();
		return { status: receipt.conflicts.size > 0 ? "conflict" : "applied", conflicts: [...receipt.conflicts] };
	}

	#trackReceipt(scope: "global" | "project", segments: readonly string[]): void {
		const receipts = scope === "global" ? this.#globalReceipts : this.#projectReceipts;
		const inFlight = scope === "global" ? this.#globalInFlightReceipts : this.#projectInFlightReceipts;
		const key = JSON.stringify(segments);
		const previous = receipts.get(key);
		const committing = inFlight.get(key);
		if (committing && committing !== this.#activeReceipt) committing.conflicts.add(`${scope}:${segments.join(".")}`);
		if (previous && previous !== this.#activeReceipt) previous.conflicts.add(`${scope}:${segments.join(".")}`);
		if (this.#activeReceipt) receipts.set(key, this.#activeReceipt);
		else receipts.delete(key);
	}

	#conflictReceipt(
		receipts: ReadonlyMap<string, PendingSettingsReceipt>,
		scope: "global" | "project",
		segments: readonly string[],
	): void {
		receipts.get(JSON.stringify(segments))?.conflicts.add(`${scope}:${segments.join(".")}`);
	}

	/** Flush pending writes before exit or a change of workspace. */
	async flush(): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "flush" });
		if (this.#saveTimer) {
			clearTimeout(this.#saveTimer);
			this.#saveTimer = undefined;
		}
		if (this.#projectSaveTimer) {
			clearTimeout(this.#projectSaveTimer);
			this.#projectSaveTimer = undefined;
		}
		if (this.#savePromise) {
			await this.#savePromise;
		}
		if (this.#projectSavePromise) {
			await this.#projectSavePromise;
		}
		if (
			this.#modified.size > 0 ||
			this.#modifiedGlobalModelRoles.size > 0 ||
			this.#modifiedGlobalRoleEfforts.size > 0
		) {
			await this.#chainSave();
		}
		if (
			this.#modifiedProjectModelRoles.size > 0 ||
			this.#modifiedProjectRoleEfforts.size > 0 ||
			this.#modifiedProjectValues.size > 0
		) {
			await this.#saveProjectNow();
		}
	}

	/**
	 * Independent instance scoped to `cwd`: same global, `--config` overlay, and runtime layers, the
	 * project layer re-read for `cwd` (persisted instances). An {@link overlay} clones its parent for
	 * `cwd` and re-applies its own layers on top, so inherited values carry over.
	 *
	 * @throws Error when a configured value fails its definition's `validate` check.
	 */
	async cloneForCwd(cwd: string): Promise<Settings> {
		if (this.#mirror) return this.#mirror.cloneForCwd(cwd);
		let cloned: Settings;
		if (this.#parent) {
			cloned = (await this.#parent.cloneForCwd(cwd)).overlay({}, { derived: this.#derived });
			cloned.#project = structuredClone(this.#project);
			cloned.#rejectedProjectSettings = new Map(this.#rejectedProjectSettings);
			cloned.#projectToml = structuredClone(this.#projectToml);
			cloned.#projectTomlPath = this.#projectTomlPath;
		} else {
			cloned = new Settings({
				cwd,
				agentDir: this.#agentDir,
				inMemory: !this.#persist,
			});
			cloned.#storage = this.#storage;
			cloned.#configPath = this.#configPath;
			cloned.#loadedGlobalSettings = this.#loadedGlobalSettings;
			cloned.#project = this.#persist
				? cloned.#adoptProjectRead(await cloned.#readProjectSettings(true), {
						global: this.#global,
						globalToml: this.#globalToml,
						session: this.#session,
						configOverlay: this.#configOverlay,
						overrides: this.#overrides,
					})
				: structuredClone(this.#project);
			if (!this.#persist) {
				cloned.#rejectedProjectSettings = new Map(this.#rejectedProjectSettings);
				cloned.#projectToml = structuredClone(this.#projectToml);
				cloned.#projectTomlPath = this.#projectTomlPath;
				cloned.#projectShellPathSource = this.#projectShellPathSource;
			}
			cloned.#configFiles = [...this.#configFiles];
			cloned.#overlayShellPathSource = this.#overlayShellPathSource;
		}
		cloned.#global = structuredClone(this.#global);
		cloned.#globalSettingsFiles = this.#globalSettingsFiles;
		cloned.#globalToml = structuredClone(this.#globalToml);
		cloned.#globalTomlPath = this.#globalTomlPath;
		cloned.#configOverlay = structuredClone(this.#configOverlay);
		cloned.#writableOverlaySources = this.#writableOverlaySources;
		// A soft-pinned default yields to a value the clone's own scope configures.
		cloned.#softPins = new Set(this.#softPins);
		const layers = { ...cloned.#ownLayers(), overrides: this.#buildOriginalOverrides() };
		for (const setting of cloned.#settlePins(layers)) cloned.#softPins.delete(setting);
		cloned.#overrides = layers.overrides;
		cloned.#sessionModelPreset = this.#sessionModelPreset;
		cloned.#rebuildMerged();
		inheritWarnings(cloned, this);
		cloned.#validateAll();
		return cloned;
	}

	/**
	 * Re-read the current global, project, and explicit overlay layers from disk
	 * without replacing this instance or discarding runtime overrides. An in-memory
	 * overlay has no layers of its own on disk; `includeParents` reloads the persisted
	 * settings behind it, keeping the overlay's own overrides.
	 *
	 * All sources are loaded and validated before any live layer is replaced, so
	 * readers never observe a partially refreshed or invalid configuration.
	 * Concurrent callers share the same reload.
	 *
	 * @throws Error when a source fails to load or a value fails its definition's
	 * `validate` check; the previous layers stay in effect.
	 */
	async reloadFromDisk(options?: { includeParents?: boolean }): Promise<void> {
		if (this.#mirror) {
			return this.#forwardRefresh(this.#mirror, {
				op: "reloadFromDisk",
				includeParents: options?.includeParents === true,
			});
		}
		if (options?.includeParents && this.#parent) await this.#parent.reloadFromDisk(options);
		if (!this.#persist) return;
		await this.#exclusive("strict", () => this.#reloadPersistedLayers("strict"));
	}

	/**
	 * Run one disk reload at a time, also serialized with {@link reloadForCwd}
	 * (which holds the same slot). Concurrent strict reloads share the in-flight
	 * one; anything else queues behind the active refresh so it never misses a
	 * write or scope change that landed after that refresh read the files.
	 */
	async #exclusive(kind: LayerRefreshKind, refresh: () => Promise<void>): Promise<void> {
		for (;;) {
			const active = this.#activeReload;
			if (!active) break;
			if (kind === "strict" && active.kind === "strict") return active.promise;
			await active.promise.catch(() => {});
		}
		const entry = { kind, promise: refresh() };
		this.#activeReload = entry;
		try {
			await entry.promise;
		} finally {
			if (this.#activeReload === entry) this.#activeReload = undefined;
		}
	}

	async #reloadPersistedLayers(
		mode: PersistedReloadMode,
		changed?: { global?: SettingsFileStamps; project?: SettingsFileStamps },
	): Promise<void> {
		const keepLastGood = mode === "keep-last-good";
		for (;;) {
			try {
				await this.flush();
			} catch (error) {
				// The failed writes stay pending for the next flush and are re-applied over the
				// layers read below, so an unwritable config never blocks a reload or reverts them.
				logger.warn("Settings: reloading over unsaved changes", { error: String(error) });
			}
			const mutationGeneration = this.#persistedMutationGeneration;

			const reads = await Promise.allSettled([
				!changed || changed.global ? this.#readExistingMainYaml(false, changed?.global) : undefined,
				!changed || changed.project
					? this.#readProjectSettings(false, { rejectNewWarnings: keepLastGood, files: changed?.project })
					: undefined,
				changed ? undefined : this.#readConfigOverlays(false),
			]);
			const [globalResult, , overlayResult] = reads;
			let [, projectResult] = reads;
			if (mutationGeneration !== this.#persistedMutationGeneration) continue;
			for (const result of [globalResult, projectResult, overlayResult]) {
				if (result.status === "fulfilled") continue;
				if (!keepLastGood) throw result.reason;
				logger.warn("Settings: keeping last good config; on-disk change failed to load", {
					error: String(result.reason),
				});
			}

			// A rejected global or overlay edit must not change which providers feed the project layer.
			let layers = this.#ownLayers();
			const adopted: LayerRefresh[] = [];
			const adopt = (refresh: LayerRefresh): boolean => {
				if (keepLastGood) this.#keepReadableValues(refresh.settings, layers[refresh.layer], refresh.source);
				const trial: OwnLayers = { ...layers, [refresh.layer]: refresh.settings };
				if (refresh.layer === "global") trial.globalToml = refresh.toml;
				if (keepLastGood && !this.#acceptsLayers(trial, refresh.source)) return false;
				layers = trial;
				adopted.push(refresh);
				return true;
			};
			let activeConfigPath = this.#configPath;
			if (globalResult.status === "fulfilled" && globalResult.value) {
				const { configPath, files, tomlPath } = globalResult.value;
				// A config this instance moved aside as malformed reads as missing until a save
				// recreates it; keep the last good layer instead of rebuilding it from pending writes.
				const quarantined = this.#configPath !== null && this.#quarantinedYamlTargets.has(this.#configPath);
				const settings = globalResult.value.settings ?? (quarantined ? structuredClone(this.#global) : {});
				this.#applyPendingGlobalWrites(settings);
				const accepted = adopt({
					layer: "global",
					settings,
					toml: globalResult.value.toml,
					source: configPath ?? path.join(this.#agentDir, MAIN_CONFIG_FILENAMES[0]),
					commit: () => {
						this.#configPath = configPath;
						this.#globalTomlPath = tomlPath;
						this.#globalSettingsFiles = files;
					},
				});
				if (accepted) activeConfigPath = configPath;
			}
			if (overlayResult.status === "fulfilled" && overlayResult.value) {
				const overlay = this.#mergeConfigOverlays(overlayResult.value, layers.global, activeConfigPath);
				adopt({
					layer: "configOverlay",
					settings: overlay.settings,
					source: this.#configFiles.join(", "),
					commit: () => {
						this.#overlayShellPathSource = overlay.shellPathSource;
						this.#writableOverlaySources = overlay.writableSources;
					},
				});
			}
			if (
				changed?.global &&
				!changed.project &&
				!Bun.deepEquals(
					this.#disabledProviderIds(this.#ownLayers(), this.#cwd),
					this.#disabledProviderIds(layers, this.#cwd),
				)
			) {
				// Filter project providers again if the newly adopted global config could change their eligibility.
				[projectResult] = await Promise.allSettled([this.#readProjectSettings(false, { rejectNewWarnings: true })]);
				if (mutationGeneration !== this.#persistedMutationGeneration) continue;
				if (projectResult.status === "rejected") {
					logger.warn("Settings: keeping last good config; on-disk change failed to load", {
						error: String(projectResult.reason),
					});
				}
			}
			if (projectResult.status === "fulfilled" && projectResult.value) {
				const project = this.#resolveProjectRead(projectResult.value, layers);
				this.#applyPendingProjectWrites(project.settings);
				const source = project.sourcePaths.join(", ") || getProjectAgentDir(this.#cwd);
				const trial: OwnLayers = { ...layers, project: project.settings, projectToml: project.toml };
				if (!keepLastGood || this.#acceptsLayers(trial, source)) {
					layers = trial;
					adopted.push({
						layer: "project",
						settings: project.settings,
						toml: project.toml,
						source,
						commit: () => this.#commitProjectRead(project),
					});
				}
			}
			if (changed && adopted.length === 0) return;
			const settled = this.#settlePins(layers);
			if (!keepLastGood) this.#validateAll(this.#mergeOverParent(this.#mergeOwnLayers(layers)), this.#cwd);

			const previous = this.#snapshot();
			for (const refresh of adopted) refresh.commit();
			this.#global = layers.global;
			this.#project = layers.project;
			this.#globalToml = layers.globalToml ?? {};
			this.#projectToml = layers.projectToml ?? {};
			this.#configOverlay = layers.configOverlay;
			this.#overrides = layers.overrides;
			for (const setting of settled) this.#softPins.delete(setting);
			this.#rebuildMerged();
			this.#fireChangesSince(previous);
			return;
		}
	}

	/**
	 * Keeps, in a re-read layer `fresh`, the value the `live` layer holds for each setting whose new
	 * on-disk value this build cannot read (an enum value a newer omp added, a wrong type) while its
	 * old value was readable. Reading an unreadable value falls back to the default, so a config
	 * written for another version would otherwise move a running session to a value neither config
	 * chose — and rebuild every tool description and prompt derived from it, losing the session's
	 * prompt cache. The file keeps the edit; instances loading it fresh read it as before.
	 */
	#keepReadableValues(fresh: RawSettings, live: RawSettings, source?: string): void {
		for (const setting of allSettings()) {
			const next = getByPath(fresh, setting.segments);
			if (next === undefined || next === null || setting.accepts(next)) continue;
			const kept = getByPath(live, setting.segments);
			if (kept === undefined || kept === null || !setting.accepts(kept)) continue;
			setByPath(fresh, setting.segments, structuredClone(kept), { copyParents: true });
			if (source !== undefined) {
				logger.warn("Settings: keeping last good value; on-disk value is invalid", {
					path: source,
					setting: setting.id,
					value: next,
					kept,
				});
			}
		}
	}

	/**
	 * Whether `layers`, as they would be committed (soft pins they configure dropped), pass every
	 * definition's `validate` check; otherwise logs that the last good config stays, naming `source`.
	 */
	#acceptsLayers(layers: OwnLayers, source: string): boolean {
		const committed = { ...layers };
		this.#settlePins(committed);
		try {
			this.#validateAll(this.#mergeOverParent(this.#mergeOwnLayers(committed)), this.#cwd);
			return true;
		} catch (error) {
			logger.warn("Settings: keeping last good config; on-disk change is invalid", {
				path: source,
				error: String(error),
			});
			return false;
		}
	}

	/**
	 * Re-scope this instance to a new working directory *in place*: reload the
	 * project layer (`.omp/config.yml` etc.) from `cwd`, re-resolve
	 * path-scoped settings against it, and notify listeners (and process-wide
	 * effects: theme, symbols, …) of every value the new scope changes. Global
	 * settings and runtime overrides are preserved.
	 *
	 * Unlike {@link cloneForCwd}, this mutates the live instance, so every holder
	 * (the `settings` proxy, the active session, controllers) observes the new
	 * project scope without swapping references — used when the process changes
	 * directory mid-run (`/move`, cross-project resume). No-op when `cwd` is
	 * already the current scope. Serialized with disk reloads.
	 *
	 * @throws Error when a value configured for the new scope fails its definition's
	 * `validate` check; the instance then stays on its previous scope.
	 */
	async reloadForCwd(cwd: string): Promise<void> {
		if (this.#mirror) return this.#forwardRefresh(this.#mirror, { op: "reloadForCwd", cwd });
		const normalized = path.normalize(cwd);
		for (let active = this.#activeReload; active; active = this.#activeReload) {
			await active.promise.catch(() => {});
		}
		// Holds the refresh slot while running inline (not through `#exclusive`): callers resume
		// right after listeners are notified, as consumers sequencing a move (memory rebind) expect.
		const settled = Promise.withResolvers<void>();
		settled.promise.catch(() => {});
		const entry = { kind: "rescope" as const, promise: settled.promise };
		this.#activeReload = entry;
		try {
			if (normalized === this.#cwd) return;
			await this.flush();
			const read = this.#persist ? await this.#readProjectSettings(true, { cwd: normalized }) : undefined;
			const layers = {
				global: this.#global,
				globalToml: this.#globalToml,
				configOverlay: this.#configOverlay,
				session: this.#session,
				overrides:
					this.#savedRuntimeModelRoleOverrides.size === 0 ? this.#overrides : this.#buildOriginalOverrides(),
			};
			const project = read ? this.#resolveProjectRead(read, layers) : undefined;
			const candidate: OwnLayers = {
				...layers,
				project: project?.settings ?? this.#project,
				projectToml: project?.toml ?? this.#projectToml,
			};
			const settledPins = this.#settlePins(candidate);
			this.#validateAll(this.#mergeOverParent(this.#mergeOwnLayers(candidate)), normalized);

			const previous = this.#snapshot();
			this.#cwd = normalized;
			this.#overrides = candidate.overrides;
			for (const setting of settledPins) this.#softPins.delete(setting);
			this.#savedRuntimeModelRoleOverrides.clear();
			if (project) {
				this.#project = project.settings;
				this.#commitProjectRead(project);
			}
			this.#rebuildMerged();
			this.#fireChangesSince(previous);
			this.#syncConfigPolls();
		} catch (error) {
			settled.reject(error);
			throw error;
		} finally {
			if (this.#activeReload === entry) this.#activeReload = undefined;
			settled.resolve();
		}
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Accessors
	// ─────────────────────────────────────────────────────────────────────────

	getStorage(): AgentStorageApi | null {
		return this.#storage;
	}

	getCwd(): string {
		return this.#cwd;
	}

	getAgentDir(): string {
		return this.#agentDir;
	}

	/** File edited by the configuration UI for a persisted scope. */
	getConfigFile(scope: "global" | "project" = "global"): string {
		return scope === "project"
			? path.join(getProjectAgentDir(this.#cwd), "config.yml")
			: (this.#configPath ?? path.join(this.#agentDir, MAIN_CONFIG_FILENAMES[0]));
	}

	/** Resolved absolute paths of the config overlays supplied to this instance. */
	getConfigFiles(): readonly string[] {
		return [...this.#configFiles];
	}

	/**
	 * Monotonic revision for consumers caching derived effective settings.
	 * Changes after every merged-layer or cwd-scope rebuild, including overlays
	 * and path-scoped array re-resolution.
	 */
	get revision(): number {
		this.#syncParent();
		return this.#revision;
	}

	/**
	 * Raw global settings layer (`config.yml`/`config.yaml`), deep-cloned.
	 *
	 * Exposes arbitrary namespaced keys (e.g. an extension's own `piVim` block)
	 * that the typed, schema-bound {@link get} cannot reach. Used by the legacy
	 * pi `SettingsManager` shim to match upstream Pi's `getGlobalSettings()`.
	 * The clone means callers cannot mutate internal state. An {@link overlay}
	 * reports its parent's layer with the overlay's own writes merged on top.
	 */
	getGlobalSettings(): RawSettings {
		const own = structuredClone(withoutClassifierMarker(this.#global));
		return this.#parent ? this.#deepMerge(this.#parent.getGlobalSettings(), own) : own;
	}

	/**
	 * This root's already-loaded main config, excluding project, overlay and runtime values.
	 * `undefined` means it never loaded global settings; `{}` is a loaded but empty layer.
	 * A read-only root can have local writes; those are not part of its disk snapshot.
	 */
	getPersistedGlobalSettings(): RawSettings | undefined {
		const loaded = this.#loadedGlobalSettings;
		return loaded === undefined ? undefined : structuredClone(loaded === true ? this.#global : loaded);
	}

	/**
	 * Raw project settings layer (`.omp/config.yml`, `.omp/settings.json`),
	 * deep-cloned. Companion to {@link getGlobalSettings} for the legacy
	 * pi `SettingsManager` shim's `getProjectSettings()`; an {@link overlay}
	 * likewise reports its parent's layer under its own.
	 */
	getProjectSettings(): RawSettings {
		const own = structuredClone(withoutClassifierMarker(this.#project));
		return this.#parent ? this.#deepMerge(this.#parent.getProjectSettings(), own) : own;
	}

	getPlansDirectory(): string {
		return path.join(this.#agentDir, "plans");
	}

	/**
	 * Get shell configuration based on settings.
	 */
	getShellConfig() {
		return procmgr.getShellConfig(cfgShellPath.get(this), { configSource: this.#shellPathSource() });
	}

	/** Where the effective `shellPath` comes from, for error messages; an overlay defers to its parent. */
	#shellPathSource(): string {
		const tomlSource = (directory: string) => {
			const canonical = path.join(directory, CONFIG_TOML);
			return fs.existsSync(canonical) ? canonical : path.join(directory, SETTINGS_TOML);
		};
		if (Object.hasOwn(this.#overrides, "shellPath")) return "the runtime settings override";
		if (Object.hasOwn(this.#configOverlay, "shellPath")) {
			return this.#overlayShellPathSource ?? "the active config overlay";
		}
		if (Object.hasOwn(this.#projectToml, "shellPath")) return tomlSource(getProjectAgentDir(this.#cwd));
		if (Object.hasOwn(this.#project, "shellPath")) {
			return this.#projectShellPathSource ?? "the active project configuration";
		}
		if (Object.hasOwn(this.#globalToml, "shellPath")) return tomlSource(this.#agentDir);
		if (this.#parent && !Object.hasOwn(this.#global, "shellPath")) return this.#parent.#shellPathSource();
		return this.#configPath ?? path.join(this.#agentDir, MAIN_CONFIG_FILENAMES[0]);
	}

	/**
	 * Provenance of the effective `extensions` array for extension-root
	 * sub-discovery. `"project"` only when a project settings provider owns it
	 * (`.omp/config.yml` or `.omp/settings.json`, both merged into the project
	 * layer) and no higher user-level layer (a `--config` overlay or a runtime
	 * override) replaces it; otherwise `"user"`.
	 * Callers pass this into {@link EffectiveExtensionRoots.configuredLevel} so
	 * discovery labels roots by the authority that produced them rather than
	 * re-deriving provenance from a partial disk scan. An {@link overlay} whose
	 * own layers leave `extensions` alone reports its parent's level.
	 */
	extensionsSourceLevel(): "user" | "project" {
		if (Object.hasOwn(this.#overrides, "extensions")) return "user";
		if (Object.hasOwn(this.#configOverlay, "extensions")) return "user";
		if (Object.hasOwn(this.#projectToml, "extensions")) return "project";
		if (Object.hasOwn(this.#project, "extensions")) return "project";
		if (this.#parent && !Object.hasOwn(this.#global, "extensions") && !Object.hasOwn(this.#globalToml, "extensions"))
			return this.#parent.extensionsSourceLevel();
		return "user";
	}

	/** Active model role, inherited by settings overlays unless they select their own role. */
	get activeRole(): string | undefined {
		return this.#activeRole === undefined ? this.#parent?.activeRole : (this.#activeRole ?? undefined);
	}

	/** Apply persistent role defaults without changing any persisted or runtime setting. */
	setActiveRole(role: string | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setActiveRole", role });
		const next = role ?? null;
		if (this.#activeRole === next) return;
		const previous = this.#snapshot();
		this.#activeRole = next;
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
	}

	/** A role's explicit value, or undefined when it inherits the ordinary settings layers. */
	getRoleSetting<T>(role: string, setting: Setting<T>): T | undefined {
		if (!setting.roleScoped) return undefined;
		const value = cfgRoleSettings.get(this)[role]?.[setting.id];
		return value === null || value === undefined ? undefined : (value as T);
	}

	/** Persisted scope supplying a role value. Null restores inheritance and has no source. */
	getRoleSettingSourceScope<T>(role: string, setting: Setting<T>): "user" | "project" | "session" | undefined {
		if (!setting.roleScoped || this.getRoleSetting(role, setting) === undefined) return undefined;
		const segments = ["roleSettings", role, setting.id];
		for (const [layer, scope] of [
			[this.#overrides, "user"],
			[this.#session, "session"],
			[this.#configOverlay, "user"],
			[overlaySettingsToml(this.#project, this.#projectToml), "project"],
			[overlaySettingsToml(this.#global, this.#globalToml), "user"],
		] as const) {
			if (getByPath(layer, segments) !== undefined) return scope;
		}
		return this.#parent?.getRoleSettingSourceScope(role, setting);
	}

	/** Persist one role setting. Undefined restores inheritance, including over a lower layer. */
	setRoleSetting<T>(role: string, setting: Setting<T>, value: T | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setRoleSetting", role, id: setting.id, value });
		if (!role.trim()) throw new Error("Model role must have a name");
		if (!setting.roleScoped) throw new Error(`Setting "${setting.id}" does not support role overrides`);
		if (value !== undefined) setting.assertRoleWritable(value);
		const globalEntries = getByPath(this.#global, ["roleSettings", role]);
		const entries = { ...(isRecord(globalEntries) ? globalEntries : {}), [setting.id]: value ?? null };
		cfgRoleSettings.setEntry(this, role, entries);
	}

	#modelRolesFromLayer(layer: RawSettings): Record<string, string> {
		const value = getByPath(layer, ["modelRoles"]);
		if (!isRecord(value)) return {};

		const roles: Record<string, string> = {};
		for (const role in value) {
			if (!Object.hasOwn(value, role)) continue;
			const modelId = modelRoleValueFromUnknown(value[role]);
			if (modelId !== undefined) {
				roles[role] = modelId;
			}
		}
		return roles;
	}

	#modelRoleLayerOwns(layer: RawSettings, role: ModelRole | string): boolean {
		const value = getByPath(layer, ["modelRoles"]);
		if (!isRecord(value)) return false;
		return Object.hasOwn(value, role);
	}

	/**
	 * Set the full `modelRoles` map on the runtime override layer without
	 * routing through the public {@link override} method. Internal callers
	 * (project edits, global fallback updates) use this so they can control
	 * capture invalidation independently of the whole-map replacement
	 * semantics that `override("modelRoles", …)` carries.
	 */
	#setRuntimeModelRoleOverrides(next: Record<string, string | null>): void {
		const prev = cfgModelRoles.get(this);
		setByPath(this.#overrides, ["modelRoles"], next);
		this.#rebuildMerged();
		this.#fireIfChanged(cfgModelRoles, prev);
	}

	/** Runtime model-role override record for whole-map edits, keeping `null` tombstones. */
	#runtimeModelRoleOverridesForEdit(): Record<string, string | null> {
		const value = getByPath(this.#overrides, ["modelRoles"]);
		const roles: Record<string, string | null> = {};
		if (!isRecord(value)) return roles;
		for (const role in value) {
			if (!Object.hasOwn(value, role)) continue;
			if (value[role] === null) {
				roles[role] = null;
				continue;
			}
			const modelId = modelRoleValueFromUnknown(value[role]);
			if (modelId !== undefined) roles[role] = modelId;
		}
		return roles;
	}

	#updateRuntimeModelRoleOverride(role: ModelRole | string, modelId: string | undefined): void {
		const runtimeOverrides = getByPath(this.#overrides, ["modelRoles"]);
		if (!isRecord(runtimeOverrides) || !Object.hasOwn(runtimeOverrides, role)) return;

		const nextRuntimeOverride = this.#runtimeModelRoleOverridesForEdit();
		if (modelId === undefined) {
			delete nextRuntimeOverride[role];
		} else {
			nextRuntimeOverride[role] = modelId;
		}
		this.#setRuntimeModelRoleOverrides(nextRuntimeOverride);
	}

	/**
	 * Capture the original process-wide override for `role` the first time a
	 * project edit temporarily replaces it, so the original can be restored on
	 * cwd changes. Subsequent edits in the same cwd must not overwrite the
	 * first captured value.
	 */
	#captureRuntimeModelRoleOverride(role: ModelRole | string): void {
		if (this.#savedRuntimeModelRoleOverrides.has(role)) return;
		const runtimeOverrides = getByPath(this.#overrides, ["modelRoles"]);
		if (!isRecord(runtimeOverrides) || !Object.hasOwn(runtimeOverrides, role)) return;
		this.#savedRuntimeModelRoleOverrides.set(role, this.#runtimeModelRoleOverridesForEdit()[role]);
	}

	/**
	 * Produce a deep copy of `#overrides` with original process-wide model-role
	 * overrides restored (temporarily replaced by project edits), for
	 * {@link cloneForCwd} and {@link reloadForCwd}. All remaining captures are
	 * valid because superseding operations (late `overrideModelRoles`,
	 * global-mode `setModelRole`, whole-map `override`/`clearOverride`)
	 * invalidate the affected captures at the point of supersession.
	 * Does not mutate the current instance's `#overrides`.
	 */
	#buildOriginalOverrides(): RawSettings {
		if (this.#savedRuntimeModelRoleOverrides.size === 0) {
			return structuredClone(this.#overrides);
		}
		const overrides = structuredClone(this.#overrides);
		const runtimeRoles = getByPath(overrides, ["modelRoles"]);
		if (!isRecord(runtimeRoles)) return overrides;
		for (const [role, originalValue] of this.#savedRuntimeModelRoleOverrides) {
			if (originalValue === undefined) {
				delete runtimeRoles[role];
			} else {
				runtimeRoles[role] = originalValue;
			}
		}
		return overrides;
	}

	#captureProjectMutation(segments: readonly string[]): void {
		this.#trackReceipt("project", segments);
		const key = JSON.stringify(segments);
		if (!this.#modifiedProjectMutations.has(key)) {
			this.#modifiedProjectMutations.set(key, {
				segments,
				baseValue: structuredClone(getByPath(this.#projectFileSettings, segments)),
			});
		}
	}

	#setProjectModelRoleValue(role: ModelRole | string, modelId: string | null): void {
		const prev = cfgModelRoles.get(this);
		this.#captureProjectMutation(["modelRoles", role]);
		const projectRoles = getByPath(this.#project, ["modelRoles"]);
		const current: Record<string, unknown> = isRecord(projectRoles) ? { ...projectRoles } : {};
		current[role] = modelId;
		setByPath(this.#project, ["modelRoles"], current);
		this.#modifiedProjectModelRoles.add(role);
		this.#persistedMutationGeneration++;
		this.#rebuildMerged();
		this.#fireIfChanged(cfgModelRoles, prev);
		this.#queueProjectSave();
	}

	/**
	 * Set a model role (helper for modelRoles record). Passing `undefined`
	 * clears the role from the persisted record and any runtime override.
	 *
	 * In project storage mode, when a project edit has temporarily replaced
	 * the process-wide runtime override for `role` and that override is still
	 * active (the runtime slot currently matches the project value), the
	 * global-layer write must not rewrite that runtime slot — otherwise the
	 * global fallback would immediately shadow the still-configured project
	 * role. The global layer is still persisted; only the runtime override is
	 * left untouched. The guard is precise so that a later clear, a late
	 * `overrideModelRoles`, or a storage-mode transition does not leave a
	 * stale skip in place.
	 */
	setModelRole(role: ModelRole | string, modelId: string | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setModelRole", role, modelId });
		if (this.#sessionPresetMasksRole(role)) {
			this.clearModelRoleOverride(role);
			this.#editSessionModelPreset({ roles: { [role]: modelId || null } });
			return;
		}
		this.#stageGlobalModelRole(role, modelId);
		this.#syncRuntimeModelRole(role, modelId);
	}

	/**
	 * Persists one global model role under a receipt like {@link setModelRole}, but moves the role's
	 * runtime override only when the write was applied, so a refused write leaves the running model alone.
	 */
	async persistModelRoleWithReceipt(
		role: ModelRole | string,
		modelId: string | undefined,
	): Promise<SettingsMutationReceipt> {
		const receipt = await this.persistWithReceipt(() => this.#stageGlobalModelRole(role, modelId));
		if (receipt.status === "applied") this.#syncRuntimeModelRole(role, modelId);
		return receipt;
	}

	#stageGlobalModelRole(role: ModelRole | string, modelId: string | undefined): void {
		const prev = cfgModelRoles.get(this);
		// Re-setting the persisted role (or clearing an absent one) stages no config.yml rewrite;
		// the runtime-override sync below still applies.
		if (this.#activeReceipt || !this.#globalWriteIsNoop(["modelRoles", role], modelId)) {
			const current = this.#modelRolesFromLayer(this.#global);
			this.#trackReceipt("global", ["modelRoles", role]);
			this.#captureGlobalMutation(role, this.#modifiedGlobalModelRoleMutations, current[role]);
			if (modelId === undefined) {
				delete current[role];
			} else {
				current[role] = modelId;
			}
			// Persist per-role rather than marking the whole `modelRoles` path
			// modified: #saveNow merges only the changed role into the re-read
			// file, so a concurrent external edit to a sibling role is not
			// clobbered by this process's stale in-memory snapshot.
			setByPath(this.#global, ["modelRoles"], current);
			this.#modifiedGlobalModelRoles.add(role);
			this.#persistedMutationGeneration++;
			this.#refreshWritableConfigOverlay();
			this.#rebuildMerged();
			this.#queueSave();
		}
		this.#fireIfChanged(cfgModelRoles, prev);
	}

	#syncRuntimeModelRole(role: ModelRole | string, modelId: string | undefined): void {
		if (this.isProjectModelRoleRuntimeOverrideActive(role)) {
			return;
		}
		this.#savedRuntimeModelRoleOverrides.delete(role);
		this.#updateRuntimeModelRoleOverride(role, modelId);
	}

	/**
	 * Whether `role`'s runtime override slot currently holds the temporary
	 * project-scoped value installed by a prior `setProjectModelRole`. Returns
	 * `false` when storage is not project-mode, no capture exists, or the
	 * project role was cleared. With explicit provenance invalidation, a
	 * surviving capture implies no external supersession occurred.
	 */
	isProjectModelRoleRuntimeOverrideActive(role: ModelRole | string): boolean {
		if (cfgModelRoleStorage.get(this) !== "project") return false;
		if (!this.#savedRuntimeModelRoleOverrides.has(role)) return false;
		return !!this.getProjectModelRole(role);
	}
	/**
	 * Set a model role in the current project's settings layer.
	 */
	setProjectModelRole(role: ModelRole | string, modelId: string): void {
		if (this.#projectWritesFrozen) throw new Error("Project settings are frozen for a move");
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setProjectModelRole", role, modelId });
		if (this.#sessionPresetMasksRole(role)) {
			this.clearModelRoleOverride(role);
			this.#editSessionModelPreset({ roles: { [role]: modelId } });
			return;
		}
		this.#setProjectModelRoleValue(role, modelId);
		this.#captureRuntimeModelRoleOverride(role);
		this.#updateRuntimeModelRoleOverride(role, modelId);
	}
	/**
	 * Clear a model role from the current project's settings layer.
	 */
	clearProjectModelRole(role: ModelRole | string): void {
		if (this.#projectWritesFrozen) throw new Error("Project settings are frozen for a move");
		if (this.#mirror) return this.#forward(this.#mirror, { op: "clearProjectModelRole", role });
		this.#setProjectModelRoleValue(role, null);
		this.#captureRuntimeModelRoleOverride(role);
		this.#updateRuntimeModelRoleOverride(role, undefined);
	}

	/** Validate a role's selector and effort together before switching the active model. */
	validateRoleModelAndEffort(
		role: string,
		selector: string | undefined,
		selection: EffortSelection | undefined,
		scope: SettingsScope,
	): void {
		this.#stageRoleModelAndEffort(role, selector, selection, scope);
	}

	#stageRoleModelAndEffort(
		role: string,
		selector: string | undefined,
		selection: EffortSelection | undefined,
		scope: SettingsScope,
	): RawSettings {
		if (!role.trim()) throw new Error("Model role must have a name");
		if (selector !== undefined) {
			assertRuntimeSelector(selector, `Model role ${role}`);
			assertValidSelectorPattern(selector);
		}
		if (selection !== undefined) validateEffortSelection(selection);
		const source = scope === "session" ? this.#session : scope === "global" ? this.#global : this.#project;
		const staged: RawSettings = { ...source };
		const rawRoles = getByPath(source, ["modelRoles"]);
		const roles: Record<string, unknown> = isRecord(rawRoles) ? { ...rawRoles } : {};
		if (scope === "project") roles[role] = selector ?? null;
		else if (selector === undefined) delete roles[role];
		else roles[role] = selector;
		setByPath(staged, ["modelRoles"], roles);
		const rawSelections = getByPath(source, ["roleEffortSelections"]);
		const selections: Record<string, unknown> = isRecord(rawSelections) ? { ...rawSelections } : {};
		if (selection === undefined) delete selections[role];
		else selections[role] = selection;
		cfgRoleEffortSelections.assertWritable(selections);
		setByPath(staged, ["roleEffortSelections"], selections);
		if (scope === "session") {
			this.#validateAll(this.#deepMerge(this.#mergedView(), staged), this.#cwd);
			return staged;
		}
		const layers = this.#ownLayers();
		this.#validateAll(
			this.#mergeOverParent(
				this.#mergeOwnLayers({
					...layers,
					[scope]: staged,
				}),
			),
			this.#cwd,
		);
		return staged;
	}

	/** Commit the validated role selector and its effort metadata as one layer mutation. */
	setRoleModelAndEffort(
		role: string,
		selector: string | undefined,
		selection: EffortSelection | undefined,
		scope: SettingsScope,
	): void {
		if (this.#mirror)
			return this.#forward(this.#mirror, { op: "setRoleModelAndEffort", role, selector, selection, scope });
		const staged = this.#stageRoleModelAndEffort(role, selector, selection, scope);
		const previousRoles = cfgModelRoles.get(this);
		const previousEfforts = cfgRoleEffortSelections.get(this);
		if (scope === "session") {
			this.#session = staged;
			this.#sessionDirty = true;
			this.#rebuildMerged();
			this.#fireIfChanged(cfgModelRoles, previousRoles);
			this.#fireIfChanged(cfgRoleEffortSelections, previousEfforts);
			return;
		}
		if (scope === "project") {
			this.#captureProjectMutation(["modelRoles", role]);
			this.#captureProjectMutation(["roleEffortSelections", role]);
			this.#pairedProjectRoleMutations.add(role);
			this.#project = staged;
			this.#modifiedProjectModelRoles.add(role);
			this.#modifiedProjectRoleEfforts.add(role);
			this.#persistedMutationGeneration++;
			this.#rebuildMerged();
			this.#fireIfChanged(cfgModelRoles, previousRoles);
			this.#fireIfChanged(cfgRoleEffortSelections, previousEfforts);
			this.#queueProjectSave();
			return;
		}
		this.#trackReceipt("global", ["modelRoles", role]);
		this.#trackReceipt("global", ["roleEffortSelections", role]);
		this.#captureGlobalMutation(
			role,
			this.#modifiedGlobalModelRoleMutations,
			this.#modelRolesFromLayer(this.#global)[role],
		);
		const currentEfforts = getByPath(this.#global, cfgRoleEffortSelections.segments);
		this.#captureGlobalMutation(
			role,
			this.#modifiedGlobalRoleEffortMutations,
			isRecord(currentEfforts) ? currentEfforts[role] : undefined,
		);
		this.#global = staged;
		this.#modifiedGlobalModelRoles.add(role);
		this.#modifiedGlobalRoleEfforts.add(role);
		this.#pairedGlobalRoleMutations.add(role);
		this.#releaseSoftPin(cfgRoleEffortSelections);
		this.#persistedMutationGeneration++;
		this.#rebuildMerged();
		if (this.isProjectModelRoleRuntimeOverrideActive(role)) {
			this.#savedRuntimeModelRoleOverrides.delete(role);
			this.#updateRuntimeModelRoleOverride(role, undefined);
		}
		this.#fireIfChanged(cfgModelRoles, previousRoles);
		this.#fireIfChanged(cfgRoleEffortSelections, previousEfforts);
		this.#queueSave();
	}

	/** Get one role's persisted fallback effort metadata without including config overlays. */
	getGlobalFallbackEffortSelections(role: string): Record<string, EffortSelection> | undefined {
		const entries = getByPath(this.#global, cfgFallbackEffortSelections.segments);
		return (
			((isRecord(entries) ? entries[role] : undefined) as Record<string, EffortSelection> | undefined) ??
			this.#parent?.getGlobalFallbackEffortSelections(role)
		);
	}

	/** Validate and persist a fallback chain with all its per-entry effort selections together. */
	setFallbackChainAndEfforts(
		role: string,
		chain: string[],
		selections: Record<string, EffortSelection>,
		previousRole?: string,
	): void {
		if (this.#mirror) {
			return this.#forward(this.#mirror, {
				op: "setFallbackChainAndEfforts",
				role,
				chain,
				selections,
				previousRole,
			});
		}
		if (!role.trim()) throw new Error("Fallback chain must name a role");
		assertValidSelectorPattern(role);
		for (const selector of chain) {
			assertRuntimeSelector(selector, `Fallback chain ${role}`);
			assertValidSelectorPattern(selector);
		}
		if (previousRole && previousRole !== role && Object.hasOwn(cfgRetryFallbackChains.get(this), role)) {
			throw new Error(`Fallback chain already exists: ${role}`);
		}
		const globalChains = getByPath(this.#global, cfgRetryFallbackChains.segments);
		const chains = isRecord(globalChains) ? { ...globalChains } : {};
		const globalSelections = getByPath(this.#global, cfgFallbackEffortSelections.segments);
		const allSelections = isRecord(globalSelections) ? { ...globalSelections } : {};
		if (previousRole && previousRole !== role) {
			const segments = [...cfgRetryFallbackChains.segments, previousRole];
			if (
				!Object.hasOwn(chains, previousRole) ||
				[this.#globalToml, this.#project, this.#projectToml, this.#configOverlay, this.#overrides].some(
					layer => getByPath(layer, segments) !== undefined,
				)
			) {
				throw new Error("Rename this fallback chain in the config file that defines it");
			}
		}
		if (previousRole && previousRole !== role) {
			delete chains[previousRole];
			delete allSelections[previousRole];
		}
		if (chain.length === 0) {
			delete chains[role];
			delete allSelections[role];
		} else {
			chains[role] = chain;
			if (Object.keys(selections).length > 0) allSelections[role] = selections;
			else delete allSelections[role];
		}
		cfgRetryFallbackChains.assertWritable(chains);
		cfgFallbackEffortSelections.assertWritable(allSelections);
		const staged: RawSettings = structuredClone(this.#global);
		if (Object.keys(chains).length > 0) setByPath(staged, cfgRetryFallbackChains.segments, chains);
		else deleteByPath(staged, cfgRetryFallbackChains.segments);
		if (Object.keys(allSelections).length > 0) setByPath(staged, cfgFallbackEffortSelections.segments, allSelections);
		else deleteByPath(staged, cfgFallbackEffortSelections.segments);
		this.#validateAll(
			this.#mergeOverParent(
				this.#mergeOwnLayers({
					...this.#ownLayers(),
					global: staged,
				}),
			),
			this.#cwd,
		);
		const previousChains = cfgRetryFallbackChains.get(this);
		const previousEfforts = cfgFallbackEffortSelections.get(this);
		for (const changedRole of new Set([role, ...(previousRole ? [previousRole] : [])])) {
			for (const setting of [cfgRetryFallbackChains, cfgFallbackEffortSelections]) {
				const segments = [...setting.segments, changedRole];
				const key = JSON.stringify(segments);
				this.#captureGlobalMutation(key, this.#modifiedPathMutations, getByPath(this.#global, segments));
				this.#modified.set(key, segments);
				this.#releaseSoftPin(setting);
			}
			this.#pairedGlobalFallbackMutations.add(changedRole);
		}
		this.#global = staged;
		this.#persistedMutationGeneration++;
		this.#rebuildMerged();
		this.#fireIfChanged(cfgRetryFallbackChains, previousChains);
		this.#fireIfChanged(cfgFallbackEffortSelections, previousEfforts);
		this.#queueSave();
	}

	/** Persist the role's effort metadata in the global layer. */
	setRoleEffortSelection(role: string, selection: EffortSelection | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setRoleEffortSelection", role, selection });
		if (selection) validateEffortSelection(selection);
		const global = getByPath(this.#global, ["roleEffortSelections"]);
		const current: Record<string, EffortSelection> = {};
		if (isRecord(global)) {
			for (const [name, value] of Object.entries(global)) {
				validateEffortSelection(value);
				current[name] = value;
			}
		}
		if (selection) current[role] = selection;
		else delete current[role];
		const previous = cfgRoleEffortSelections.get(this);
		this.#captureGlobalMutation(
			role,
			this.#modifiedGlobalRoleEffortMutations,
			isRecord(global) ? global[role] : undefined,
		);
		setByPath(this.#global, cfgRoleEffortSelections.segments, current);
		this.#modifiedGlobalRoleEfforts.add(role);
		this.#releaseSoftPin(cfgRoleEffortSelections);
		this.#persistedMutationGeneration++;
		this.#rebuildMerged();
		this.#fireIfChanged(cfgRoleEffortSelections, previous);
		this.#queueSave();
	}

	/** Persist the role's effort metadata in the selected project, without changing global defaults. */
	setProjectRoleEffortSelection(role: string, selection: EffortSelection | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setProjectRoleEffortSelection", role, selection });
		if (selection) validateEffortSelection(selection);
		const previous = cfgRoleEffortSelections.get(this);
		const current = getByPath(this.#project, ["roleEffortSelections"]);
		const entries: Record<string, unknown> = isRecord(current) ? { ...current } : {};
		if (selection) entries[role] = selection;
		else delete entries[role];
		setByPath(this.#project, ["roleEffortSelections"], entries);
		this.#modifiedProjectRoleEfforts.add(role);
		this.#persistedMutationGeneration++;
		this.#rebuildMerged();
		this.#fireIfChanged(cfgRoleEffortSelections, previous);
		this.#queueProjectSave();
	}

	clearProjectRoleEffortSelection(role: string): void {
		this.setProjectRoleEffortSelection(role, undefined);
	}

	getRoleEffortSelection(role: string): EffortSelection | undefined {
		return cfgRoleEffortSelections.get(this)[role];
	}

	getProjectRoleEffortSelection(role: string): EffortSelection | undefined {
		const values = getByPath(this.#project, ["roleEffortSelections"]);
		return (
			((isRecord(values) ? values[role] : undefined) as EffortSelection | undefined) ??
			this.#parent?.getProjectRoleEffortSelection(role)
		);
	}

	getGlobalRoleEffortSelection(role: string): EffortSelection | undefined {
		const values = getByPath(this.#global, ["roleEffortSelections"]);
		return (
			((isRecord(values) ? values[role] : undefined) as EffortSelection | undefined) ??
			this.#parent?.getGlobalRoleEffortSelection(role)
		);
	}

	/** Replace roles in the configured storage layer and synchronize runtime overrides. */
	replaceModelRoles(modelRoles: ReadOnlyDict<string>): void {
		const project = cfgModelRoleStorage.get(this) === "project";
		const roles = new Set([...Object.keys(this.getModelRoles()), ...Object.keys(modelRoles)]);
		for (const role of roles) {
			const value = Object.hasOwn(modelRoles, role) ? modelRoles[role] : undefined;
			if (project) {
				if (value !== undefined) this.setProjectModelRole(role, value);
				else if (this.getProjectModelRole(role) || this.getModelRoleProvenance(role) === "runtime") {
					this.clearProjectModelRole(role);
				}
			} else if (
				value !== undefined ||
				this.getGlobalModelRole(role) !== undefined ||
				this.getModelRoleProvenance(role) === "runtime"
			) {
				this.setModelRole(role, value);
			}
		}
	}

	/**
	 * Detached in-memory copy with {@link replaceModelRoles} applied: same layer precedence, no saves,
	 * no notifications. Read its roles and their provenance; never write through it.
	 */
	previewModelRoles(modelRoles: ReadOnlyDict<string>): Settings {
		const preview = new Settings({ inMemory: true, cwd: this.#cwd, agentDir: this.#agentDir }, { projection: true });
		preview.#parent = this.#parent;
		// The role mutators replace their layer's modelRoles map instead of editing it in place.
		preview.#global = { ...this.#global };
		preview.#project = { ...this.#project };
		preview.#configOverlay = this.#configOverlay;
		preview.#overrides = { ...this.#overrides };
		preview.#savedRuntimeModelRoleOverrides = new Map(this.#savedRuntimeModelRoleOverrides);
		preview.#remerge();
		preview.replaceModelRoles(modelRoles);
		return preview;
	}

	/**
	 * Get a model role (helper for modelRoles record).
	 */
	getModelRole(role: ModelRole | string): string | undefined {
		const roles: unknown = cfgModelRoles.get(this);
		if (!isRecord(roles)) return undefined;
		return modelRoleValueFromUnknown(roles[role]);
	}
	/**
	 * Get a model role from only the global settings layer (an {@link overlay}'s own, else its parent's).
	 */
	getGlobalModelRole(role: ModelRole | string): string | undefined {
		const modelId = this.#modelRolesFromLayer(this.#global)[role];
		return modelId || this.#parent?.getGlobalModelRole(role);
	}

	/**
	 * Get a model role from only the current project settings layer (an {@link overlay}'s own, else its parent's).
	 */
	getProjectModelRole(role: ModelRole | string): string | undefined {
		const modelId = this.#modelRolesFromLayer(this.#project)[role];
		return modelId || this.#parent?.getProjectModelRole(role);
	}

	getSessionModelRole(role: string): string | undefined {
		const roles = this.readScopeValue(cfgModelRoles, "session");
		return isRecord(roles) ? modelRoleValueFromUnknown(roles[role]) : undefined;
	}

	getSessionRoleEffortSelection(role: string): EffortSelection | undefined {
		const values = this.readScopeValue(cfgRoleEffortSelections, "session");
		return (isRecord(values) ? values[role] : undefined) as EffortSelection | undefined;
	}

	getModelRoleScopeDetails(role: string, scope: SettingsScope): SettingsScopeDetails {
		const value = (scope: SettingsScope) => {
			const roles = this.readScopeValue(cfgModelRoles, scope);
			return isRecord(roles) ? roles[role] : undefined;
		};
		const winner = this.getModelRoleProvenance(role);
		const rank = { global: 0, project: 1, overlay: 2, session: 3, role: 3, runtime: 4, env: 5, default: -1 };
		return {
			global: value("global"),
			project: value("project"),
			session: value("session"),
			effective: this.getModelRole(role),
			winner,
			shadowed: rank[winner] > rank[scope],
		};
	}

	/**
	 * Report which layer actually supplies the effective model role across
	 * full merge precedence (runtime override → config overlay → session
	 * model preset → project → global → default). Unlike
	 * {@link getModelRoleSource}, this accounts for runtime, config-overlay
	 * and session-preset layers and detects ownership by key presence rather
	 * than normalized value, so a `null` tombstone in the overlay, runtime
	 * or preset layer correctly blocks lower layers. A role the session
	 * preset sets reports as `runtime`: it lasts as long as the session.
	 * The project layer is checked through {@link projectLayerForMerge}
	 * because a project null is a cleared value (falls back to global), not
	 * a tombstone.
	 */
	getModelRoleProvenance(role: ModelRole | string): SettingProvenance {
		if (this.#modelRoleLayerOwns(this.#overrides, role)) return "runtime";
		if (this.#modelRoleLayerOwns(this.#session, role)) return "session";
		if (this.#modelRoleLayerOwns(this.#configOverlay, role)) return "overlay";
		const preset = this.#sessionPresetValues(this.#ownLayers(), this.#sessionModelPreset, false);
		if (preset && Object.hasOwn(preset.modelRoles, role)) return "runtime";
		if (this.#modelRoleLayerOwns(projectLayerForMerge(this.#project), role)) return "project";
		if (this.#modelRoleLayerOwns(this.#global, role)) return "global";
		return this.#parent?.getModelRoleProvenance(role) ?? "default";
	}

	/**
	 * Get the persisted layer supplying a model role (project/global/default only).
	 */
	getModelRoleSource(role: ModelRole | string): "project" | "global" | "default" {
		if (this.getProjectModelRole(role)) return "project";
		if (this.getGlobalModelRole(role)) return "global";
		return "default";
	}

	/**
	 * Raw `modelPresets` entry for `name` from the highest-precedence layer that
	 * defines it (runtime override → config overlay → project → global), whole —
	 * same-name entries are NOT deep-merged across layers. A `null` entry on a
	 * tombstoning layer (runtime, overlay) hides the preset; a `null` anywhere
	 * else counts as unset. Falls back to the parent chain like the model-role
	 * layer helpers.
	 */
	getOwnedModelPreset(
		name: string,
	): { entry: unknown; source: "runtime" | "overlay" | "project" | "global" } | undefined {
		return this.#ownedModelPresetIn(this.#ownLayers(), name, false);
	}

	/**
	 * {@link getOwnedModelPreset} over `layers` in place of this instance's own. With `operator`, no
	 * project layer counts, the parent chain's included: the grant view never sees a project preset.
	 */
	#ownedModelPresetIn(
		layers: OwnLayers,
		name: string,
		operator: boolean,
	): { entry: unknown; source: "runtime" | "overlay" | "project" | "global" } | undefined {
		const ordered = [
			{ layer: layers.overrides, source: "runtime", tombstone: true },
			{ layer: layers.configOverlay, source: "overlay", tombstone: true },
			{ layer: operator ? {} : projectLayerForMerge(layers.project), source: "project", tombstone: false },
			{ layer: layers.global, source: "global", tombstone: false },
		] as const;
		for (const { layer, source, tombstone } of ordered) {
			const presets = getByPath(layer, ["modelPresets"]);
			if (!isRecord(presets) || !Object.hasOwn(presets, name)) continue;
			const entry = presets[name];
			if (entry === null || entry === undefined) {
				if (tombstone) return undefined;
				continue;
			}
			if ((source === "overlay" || source === "runtime") && hasLegacyClassifier(entry)) {
				const lower =
					source === "overlay"
						? this.#classifierContext(this.#global, this.#project)
						: this.#classifierContext(this.#global, this.#project, this.#configOverlay, this.#session);
				return {
					entry: getByPath(this.#projectClassifierLayer(layer, lower), ["modelPresets", name]),
					source,
				};
			}
			return { entry, source };
		}
		const parent = this.#parent;
		return parent ? parent.#ownedModelPresetIn(parent.#ownLayers(), name, operator) : undefined;
	}

	/**
	 * Get all model roles (helper for modelRoles record).
	 */
	getModelRoles(): ReadOnlyDict<string> {
		const roles: unknown = cfgModelRoles.get(this);
		if (!isRecord(roles)) return {};

		const normalized: Record<string, string> = {};
		for (const role in roles) {
			if (!Object.hasOwn(roles, role)) continue;
			const modelId = modelRoleValueFromUnknown(roles[role]);
			if (modelId !== undefined) {
				normalized[role] = modelId;
			}
		}
		return normalized;
	}

	/*
	 * Override model roles (helper for modelRoles record).
	 */
	overrideModelRoles(roles: ReadOnlyDict<string>): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "overrideModelRoles", roles: { ...roles } });
		const next = this.#runtimeModelRoleOverridesForEdit();
		for (const [role, modelId] of Object.entries(roles)) {
			if (modelId) {
				next[role] = modelId;
				this.#savedRuntimeModelRoleOverrides.delete(role);
			}
		}
		this.#setRuntimeModelRoleOverrides(next);
	}

	/** The model preset of the session these settings serve, if any. */
	get sessionModelPreset(): SessionModelPreset | undefined {
		return this.#sessionModelPreset;
	}

	/**
	 * Bind these settings to the model preset of the session they serve. Over the project and
	 * global config, below the `--config` overlay and runtime overrides (`--smol`): the preset's
	 * roles, as `modelPresets.<name>` defines them now (a later edit reaches the session), then the
	 * session's own role edits; a `null` role is unset. Roles neither sets come from `modelRoles`.
	 * The preset's `defaultThinkingLevel`, when it has one, replaces the configured one. Bind the
	 * root instance: on an overlay the preset sits over the parent's merged view, runtime overrides
	 * included.
	 */
	setSessionModelPreset(preset: SessionModelPreset | undefined): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "setSessionModelPreset", preset });
		const previous = this.#snapshot();
		this.#sessionModelPreset = preset;
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
	}

	/**
	 * Observe edits a config write made to the bound session preset instead of the config it masks
	 * (see {@link #editSessionModelPreset}), so the session can record them. Returns the unsubscribe.
	 */
	onSessionModelPresetEdit(listener: () => void): () => void {
		this.#sessionPresetEditListeners.add(listener);
		return () => {
			this.#sessionPresetEditListeners.delete(listener);
		};
	}

	/**
	 * Read-only view of these settings with the session put on `preset` (none when undefined) and its
	 * runtime role overrides dropped, as `/modelpreset switch` and `clear` do; these settings stay as
	 * they are.
	 */
	previewSessionModelPreset(preset: SessionModelPreset | undefined): Settings {
		const overrides = { ...this.#overrides };
		delete overrides.modelRoles;
		const view = new Settings({ inMemory: true, cwd: this.#cwd, agentDir: this.#agentDir }, { projection: true });
		view.#storage = this.#storage;
		view.#global = this.#mergeOverParent(
			this.#mergeOwnLayers({ ...this.#ownLayers(), overrides }, { preset }),
			preset !== undefined,
		);
		view.#rebuildMerged();
		return view;
	}

	/** The roles and default thinking level the bound session preset supplies over config, if any. */
	#boundSessionPresetValues(): SessionPresetValues | undefined {
		return this.#sessionPresetValues(this.#ownLayers(), this.#sessionModelPreset, false);
	}

	/** Whether the bound session preset decides `role`, so a project or global write of it never reaches the session. */
	#sessionPresetMasksRole(role: string): boolean {
		const values = this.#boundSessionPresetValues();
		return values !== undefined && Object.hasOwn(values.modelRoles, role);
	}

	/**
	 * Split a global `modelRoles` record write: the roles it assigns a new value that the bound session
	 * preset decides become `edits`, and `rest` is the record to write with those roles kept at their
	 * global values (undefined when nothing else changes). A role the write leaves out is removed from
	 * config as before: the preset never hid that. Undefined when the write assigns no masked role.
	 */
	#divertMaskedModelRoles(
		value: unknown,
	): { edits: Record<string, string | null>; rest: Record<string, unknown> | undefined } | undefined {
		const values = this.#boundSessionPresetValues();
		if (!values || !isRecord(value)) return undefined;
		const current = getByPath(this.#global, ["modelRoles"]);
		const global: Record<string, unknown> = isRecord(current) ? current : {};
		const edits: Record<string, string | null> = {};
		const rest: Record<string, unknown> = { ...value };
		let restChanged = false;
		for (const role of new Set([...Object.keys(global), ...Object.keys(value)])) {
			const next = modelRoleValueFromUnknown(value[role]);
			if (next === modelRoleValueFromUnknown(global[role])) continue;
			if (!Object.hasOwn(value, role) || !Object.hasOwn(values.modelRoles, role)) {
				restChanged = true;
				continue;
			}
			edits[role] = next ?? null;
			if (Object.hasOwn(global, role)) rest[role] = global[role];
			else delete rest[role];
		}
		if (Object.keys(edits).length === 0) return undefined;
		return { edits, rest: restChanged ? rest : undefined };
	}

	/**
	 * A project or global write of a role or `defaultThinkingLevel` the bound session preset decides
	 * would never reach the session: make it the session's own edit of its preset instead, as a
	 * `/models` role edit is, until `/modelpreset save` writes it back. A value the saved preset
	 * itself supplies drops the edit rather than pinning it, so the session stays on the saved preset.
	 */
	#editSessionModelPreset(edit: Pick<SessionModelPreset, "roles" | "defaultThinkingLevel">): void {
		const current = this.#sessionModelPreset;
		if (!current) return;
		const saved = this.#sessionPresetValues(this.#ownLayers(), { preset: current.preset }, false);
		const next: SessionModelPreset = { preset: current.preset };
		const roles: Record<string, string | null> = { ...current.roles };
		for (const [role, value] of Object.entries(edit.roles ?? {})) {
			if (saved && Object.hasOwn(saved.modelRoles, role) && saved.modelRoles[role] === value) delete roles[role];
			else roles[role] = value;
		}
		if (Object.keys(roles).length > 0) next.roles = roles;
		let level = current.defaultThinkingLevel;
		if (edit.defaultThinkingLevel !== undefined) {
			level = edit.defaultThinkingLevel === saved?.defaultThinkingLevel ? undefined : edit.defaultThinkingLevel;
		}
		if (level !== undefined) next.defaultThinkingLevel = level;
		if (next.defaultThinkingLevel === current.defaultThinkingLevel && settingValuesEqual(next.roles, current.roles)) {
			return;
		}
		this.setSessionModelPreset(next);
		for (const listener of Array.from(this.#sessionPresetEditListeners)) {
			try {
				listener();
			} catch (error) {
				logger.warn("Settings: session preset edit listener failed", { error: String(error) });
			}
		}
	}

	/** Drop the runtime override (a launch flag such as `--smol`) of `role`, so the layers below decide it. */
	clearModelRoleOverride(role: string): void {
		if (this.#mirror) return this.#forward(this.#mirror, { op: "clearModelRoleOverride", role });
		this.#savedRuntimeModelRoleOverrides.delete(role);
		this.#updateRuntimeModelRoleOverride(role, undefined);
	}

	/**
	 * Roles and default thinking level session preset `preset` supplies over `layers`: the preset's,
	 * from the highest layer owning its name, under the session's own role edits. None when unbound,
	 * or when `layers` lack the preset and the session holds no edits of its own. For the
	 * `operator` (grant) view, a preset only a project config defines is lacking.
	 */
	#sessionPresetValues(
		layers: OwnLayers,
		preset: SessionModelPreset | undefined,
		operator: boolean,
	): SessionPresetValues | undefined {
		if (!preset) return undefined;
		const entry = this.#ownedModelPresetIn(layers, preset.preset, operator)?.entry;
		const base = isRecord(entry) && isRecord(entry.modelRoles) ? entry : undefined;
		if (!base && !hasSessionModelPresetEdits(preset)) return undefined;
		const modelRoles: Record<string, string | null> = {};
		copyPresetModelRoles(base?.modelRoles, modelRoles);
		copyPresetModelRoles(preset.roles, modelRoles);
		// The preset parser accepts aliases (`med`); merge the level it resolves them to.
		const level = preset.defaultThinkingLevel ?? base?.defaultThinkingLevel;
		return {
			modelRoles,
			defaultThinkingLevel: typeof level === "string" ? parseConfiguredThinkingLevel(level) : level,
		};
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Loading
	// ─────────────────────────────────────────────────────────────────────────

	async #load(): Promise<Settings> {
		// Project settings discovery is independent of the persist chain, while
		// the persist steps themselves remain sequential. Wait for both branches
		// to settle so simultaneous failures produce one catchable error without
		// abandoning the other rejection.
		const [globalResult, projectResult] = await Promise.allSettled([
			this.#persist ? this.#loadGlobalSettings() : Promise.resolve(),
			this.#readProjectSettings(true),
		]);
		if (globalResult.status === "rejected") throw globalResult.reason;
		if (projectResult.status === "rejected") throw projectResult.reason;

		this.#configOverlay = await this.#loadConfigOverlays();
		// Global and overlay `disabledProviders` decide which providers feed the project layer.
		this.#project = this.#adoptProjectRead(projectResult.value);

		// Build merged view (global → project → overrides; project wins over global)
		this.#rebuildMerged();
		this.#validateAll();
		return this;
	}
	async #loadGlobalSettings(): Promise<void> {
		this.#storage = await AgentStorage.open(getAgentDbPath(this.#agentDir));
		const existingConfig = await this.#loadExistingMainYaml();
		if (existingConfig) {
			this.#global = existingConfig;
		} else {
			await this.#migrateFromLegacy();
			this.#global = (await this.#loadExistingMainYaml()) ?? {};
		}
		await this.#seedLastChangelogVersionMarker();
		this.#loadedGlobalSettings = true;
	}

	async #loadReadOnly(): Promise<Settings> {
		const [globalResult, projectResult] = await Promise.allSettled([
			this.#loadExistingMainYaml(),
			this.#readProjectSettings(true),
		]);
		if (globalResult.status === "rejected") throw globalResult.reason;
		if (projectResult.status === "rejected") throw projectResult.reason;
		if (globalResult.value) {
			this.#global = globalResult.value;
		}
		if (this.#configPath !== null) this.#loadedGlobalSettings = structuredClone(this.#global);

		this.#configOverlay = await this.#loadConfigOverlays();
		this.#project = this.#adoptProjectRead(projectResult.value);
		this.#rebuildMerged();
		this.#validateAll();
		return this;
	}

	#readYamlGeneration(filePath: string): YamlGeneration {
		try {
			const source = fs.readFileSync(filePath, "utf8");
			const stat = fs.statSync(filePath, { bigint: true });
			return {
				kind: "content",
				source,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
				inode: stat.ino,
				size: stat.size,
			};
		} catch (error) {
			return isEnoent(error) ? { kind: "missing" } : { kind: "unreadable" };
		}
	}

	#captureGlobalMutation(key: string, mutations: Map<string, PendingYamlMutation>, baseValue: unknown): void {
		if (!this.#persist || !this.#configPath) return;
		mutations.set(key, {
			generation: this.#readYamlGeneration(this.#globalTomlPath ?? this.#configPath),
			baseValue: structuredClone(baseValue),
		});
	}

	/**
	 * Whether a global write of `value` at `segments` would leave config.yml unchanged: the global
	 * layer already holds it and so does the file on disk (unparseable, legacy-shaped, or externally
	 * edited files report false, so the write is staged and the save re-reads and merges as usual).
	 */
	#globalWriteIsNoop(segments: readonly string[], value: unknown): boolean {
		if (!settingValuesEqual(getByPath(this.#global, segments), value)) return false;
		if (!this.#persist || !this.#configPath) return true;
		if (this.#globalTomlPath) return false;
		let source: string;
		try {
			source = fs.readFileSync(this.#configPath, "utf8");
		} catch (error) {
			return isEnoent(error) && value === undefined;
		}
		let onDisk: unknown;
		try {
			onDisk = YAML.parse(source);
		} catch {
			return false;
		}
		return settingValuesEqual(isRecord(onDisk) ? getByPath(onDisk, segments) : undefined, value);
	}

	async #loadYaml(filePath: string): Promise<RawSettings> {
		const loaded = await this.#loadYamlIfPresentForStartup(filePath);
		return loaded ?? {};
	}

	async #loadYamlIfPresent(filePath: string, captureLegacyChangelogVersion = true): Promise<YamlLoadResult> {
		let content: string;
		let generation: YamlContentGeneration;
		try {
			content = await fs.promises.readFile(filePath, "utf8");
			const stat = await fs.promises.stat(filePath, { bigint: true });
			generation = {
				kind: "content",
				source: content,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
				inode: stat.ino,
				size: stat.size,
			};
		} catch (error) {
			if (isEnoent(error)) return { kind: "missing" };
			return { kind: "unreadable", error };
		}

		let parsed: unknown;
		try {
			parsed = YAML.parse(content);
		} catch (error) {
			return { kind: "invalid", error, generation };
		}
		if (parsed === null || parsed === undefined) {
			return { kind: "loaded", settings: {}, generation };
		}
		if (typeof parsed !== "object" || Array.isArray(parsed)) {
			return {
				kind: "invalid",
				error: new Error("Settings YAML must contain a mapping at the document root"),
				generation,
			};
		}
		return {
			kind: "loaded",
			settings: this.#migrateRawSettings(parsed as RawSettings, captureLegacyChangelogVersion),
			generation,
		};
	}

	async #resolveYamlWritePath(filePath: string): Promise<string> {
		const quarantinedTarget = this.#quarantinedYamlTargets.get(filePath);
		if (quarantinedTarget) return quarantinedTarget;
		try {
			return await fs.promises.realpath(filePath);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		// realpath fails for a dangling symlink. Resolve its target so recreating
		// a quarantined config repairs the target without replacing the
		// user-managed link. Walk the symlink chain hop by hop: realpath already
		// handled the case where every referent exists, so we only reach here when
		// the final referent is missing. Follow each existing intermediate link
		// until the referent is a non-symlink or does not exist, so the write
		// lands on the final target and preserves every intermediate link instead
		// of clobbering one into a regular file.
		try {
			if ((await fs.promises.lstat(filePath)).isSymbolicLink()) {
				let current = filePath;
				for (let hops = 0; ; hops++) {
					// realpath() rejects a fully-linked cycle up front, so we only
					// reach the manual walk on a chain that dangles today. It can
					// still turn cyclic mid-walk if another process retargets an
					// intermediate link, at which point readlink() would alternate
					// forever. Cap the hops and surface an ELOOP so a cycle has
					// bounded behavior instead of hanging flush().
					if (hops >= MAX_SYMLINK_HOPS) {
						const cyclic = new Error(
							`ELOOP: symlink chain for ${filePath} exceeds ${MAX_SYMLINK_HOPS} hops (possible cycle)`,
						) as Error & { code?: string };
						cyclic.code = "ELOOP";
						throw cyclic;
					}
					let target: string;
					try {
						target = await fs.promises.readlink(current);
					} catch (error) {
						if (!isEnoent(error)) throw error;
						// An intermediate link vanished mid-walk: it was confirmed a
						// symlink by the lstat below on the prior hop, then removed
						// before this readlink. Land on the deepest hop we resolved
						// rather than collapsing to the chain head, which would let the
						// atomic rename replace the first user-managed symlink.
						return current === filePath ? path.resolve(filePath) : current;
					}
					// Resolve the target one physical segment at a time so an
					// intermediate directory symlink is followed by the filesystem
					// BEFORE a later `..` pops its PHYSICAL parent. Both absolute and
					// relative targets take the same walk: normalizing the whole
					// string up front (path.resolve) collapses `alias/..` lexically
					// to the anchor, but a POSIX kernel follows `alias` first and then
					// pops its real parent, so the two disagree whenever an alias
					// precedes a `..` — the lexical result can escape to an unrelated
					// sibling and let the write clobber a foreign file. Windows does
					// collapse them lexically; physicalTargetSegments() applies the
					// host's rule. An absolute target seeds the accumulator at its
					// filesystem anchor; a relative one seeds at the link's REAL
					// parent dir.
					let acc: string;
					if (path.isAbsolute(target)) {
						acc = path.parse(target).root;
					} else {
						const lexicalDir = path.dirname(current);
						acc = lexicalDir;
						try {
							acc = await fs.promises.realpath(lexicalDir);
						} catch (error) {
							if (!isEnoent(error)) throw error;
						}
					}
					// realpath() on the deepest existing prefix keeps `acc` canonical so
					// each `..` pops the real parent. Once a NAMED component does not
					// exist on disk the walk is FROZEN: the remainder is joined
					// lexically, but nothing past the miss was physically traversable,
					// so any construct that requires ENTERING the frozen component — a
					// `..`, or a trailing `/` or `/.` that demands it be a directory —
					// cannot be satisfied by the filesystem and must surface ENOTDIR
					// rather than lexically landing a regular file at a mislocated path.
					let frozen = false;
					for (const segment of physicalTargetSegments(target)) {
						if (segment === "" || segment === ".") {
							if (frozen) {
								// A trailing `/` (empty segment) or `/.` demands the
								// preceding component be a traversable directory. Before the
								// freeze that component was confirmed on disk, so the
								// requirement holds and the segment is inert. After the
								// freeze the component is a nonexistent/dangling name that
								// can never be a directory (`config.yml -> missing/`):
								// dropping the segment and writing a regular file there
								// mislocates and falsely reports success while the logical
								// config path stays unusable with ENOTDIR. Surface it.
								throw symlinkWalkNotDir(
									`symlink target requires an unresolved component to be a directory for ${filePath}`,
								);
							}
							// The walk is not frozen, so `acc` was resolved by realpath()
							// and exists on disk — but existence is not enough. A trailing
							// `/` or `/.` demands `acc` be a directory, and a concurrent
							// process can win a TOCTOU race: the initial realpath(filePath)
							// saw the target missing, then the target was created as a
							// REGULAR FILE before this segment walk reached it, so
							// realpath(candidate) succeeded and left `frozen` false. The
							// preceding component is now a regular file, not a directory,
							// and dropping the segment would land the atomic rename on top
							// of it while the logical config path is really ENOTDIR. Verify
							// the requirement holds instead of assuming it.
							await assertSymlinkWalkDirectory(acc, filePath);
							continue;
						}
						if (segment === "..") {
							if (frozen) {
								// `..` after a component that could not be physically
								// traversed — a missing name or a dangling symlink — whether
								// the `..` follows it immediately (`link/..`) or after further
								// lexical names (`missing/child/..`). The kernel cannot take
								// the parent of a path it never entered: `missing/child/..`
								// fails because `missing` was never a directory to descend,
								// so the lexically appended `child` is not a real component to
								// pop. Popping and continuing would leave `acc` on a
								// mislocated path and land a regular file there while
								// reporting success. Surface the ENOTDIR the filesystem
								// raises instead.
								throw symlinkWalkNotDir(
									`cannot resolve '..' past an unresolved component in symlink target for ${filePath}`,
								);
							}
							// `acc` was resolved by realpath() and exists on disk, but a
							// `..` demands it be a traversable directory to pop its parent.
							// A concurrent process can win a TOCTOU race: the initial
							// realpath(filePath) saw the component missing, then it was
							// created as a REGULAR FILE before realpath(candidate) reached
							// it, so that call succeeded and left `frozen` false. The
							// kernel cannot take the parent of `regularfile/..` — it fails
							// with ENOTDIR — so lexically popping and continuing would let
							// the atomic rename land on a mislocated sibling
							// (`config.yml -> racetarget/../victim.yml`) while the logical
							// config path is really ENOTDIR. Verify before popping.
							await assertSymlinkWalkDirectory(acc, filePath);
							acc = path.dirname(acc);
							continue;
						}
						if (frozen) {
							acc = path.join(acc, segment);
							continue;
						}
						const candidate = path.join(acc, segment);
						try {
							acc = await fs.promises.realpath(candidate);
						} catch (error) {
							if (!isEnoent(error)) throw error;
							acc = candidate;
							frozen = true;
						}
					}
					const resolved = acc;
					let nextIsSymlink = false;
					try {
						nextIsSymlink = (await fs.promises.lstat(resolved)).isSymbolicLink();
					} catch (error) {
						if (!isEnoent(error)) throw error;
					}
					if (!nextIsSymlink) return resolved;
					current = resolved;
				}
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		return path.resolve(filePath);
	}

	async #withYamlWriteLock<T>(filePath: string, fn: (writePath: string) => Promise<T>): Promise<T> {
		const writePath = await this.#resolveYamlWritePath(filePath);
		return await withFileLock(writePath, async () => fn(writePath));
	}

	async #loadYamlIfPresentForStartup(filePath: string): Promise<RawSettings | null> {
		const result = await this.#loadYamlIfPresent(filePath);
		if (result.kind === "invalid") {
			this.#warnAtStartup(`Settings: ${filePath}: ${String(result.error)}; ignoring this file`);
			// A broken file still exists. Do not mistake it for a missing config
			// and write legacy settings over it, or select a different YAML file.
			return {};
		}
		return this.#unwrapYamlLoadResult(filePath, result);
	}

	/**
	 * Read a YAML settings file while its write lock is held. Invalid files are
	 * moved aside before reporting failure, so a later write can never truncate
	 * the only copy of the user's configuration.
	 */
	async #loadYamlIfPresentForWriteLocked(filePath: string, writePath: string): Promise<LockedYamlLoadResult> {
		let result = await this.#loadYamlIfPresent(writePath);
		const generation = yamlGenerationFromLoadResult(result);
		if (result.kind === "invalid") {
			result = await this.#quarantineInvalidYamlLocked(writePath, result);
			this.#quarantinedYamlTargets.set(filePath, writePath);
		}
		return {
			settings: this.#unwrapYamlLoadResult(filePath, result),
			generation,
		};
	}

	async #quarantineInvalidYamlLocked(
		filePath: string,
		result: Extract<YamlLoadResult, { kind: "invalid" }>,
	): Promise<Extract<YamlLoadResult, { kind: "invalid" }>> {
		const backupPath = `${filePath}.broken-${Date.now()}-${process.pid}-${randomUUID()}`;
		try {
			await fs.promises.rename(filePath, backupPath);
		} catch (error) {
			throw new Error(
				`Settings config is invalid and could not be moved aside: ${filePath}; refusing to overwrite it: ${String(error)}`,
			);
		}
		logger.warn("Settings: moved invalid config aside", {
			path: filePath,
			backupPath,
			error: String(result.error),
		});
		return { ...result, backupPath };
	}

	#unwrapYamlLoadResult(filePath: string, result: YamlLoadResult): RawSettings | null {
		switch (result.kind) {
			case "missing":
				return null;
			case "loaded":
				return result.settings;
			case "invalid":
				throw new Error(
					`Settings config is invalid: ${filePath}${result.backupPath ? ` (moved to ${result.backupPath})` : ""}: ${String(result.error)}`,
				);
			case "unreadable":
				throw new Error(`Failed to read settings config ${filePath}: ${String(result.error)}`);
		}
	}

	async #readExistingMainYaml(startup: boolean, previous = this.#globalSettingsFiles): Promise<MainYamlReadResult> {
		if (!this.#configPath) return { settings: null, configPath: null, files: new Map() };
		const files = await checkSettingsFiles(
			[...MAIN_CONFIG_FILENAMES, SETTINGS_TOML, CONFIG_TOML].map(name => path.join(this.#agentDir, name)),
			previous,
		);
		const source = await settingsTomlSource(this.#agentDir);
		const toml = source ? parseSettingsToml(source.content, source.filePath) : {};
		this.#migrateRawSettings(toml, false);
		for (const filename of MAIN_CONFIG_FILENAMES) {
			const configPath = path.join(this.#agentDir, filename);
			const loaded = startup
				? await this.#loadYamlIfPresentForStartup(configPath)
				: this.#unwrapYamlLoadResult(configPath, await this.#loadYamlIfPresent(configPath, false));
			if (loaded) {
				const settings = this.#migrateClassifierPair(loaded, toml);
				if (startup) {
					this.#checkStartupValues(settings, this.#rejectedGlobalSettings, setting =>
						source && Object.hasOwn(toml, setting.segments[0]) ? source.filePath : configPath,
					);
				}
				return { settings, configPath, toml, tomlPath: source?.filePath, files };
			}
		}
		if (startup && source) this.#checkStartupValues(toml, this.#rejectedGlobalSettings, () => source.filePath);
		return {
			settings: source ? this.#migrateClassifierPair({}, toml) : null,
			toml,
			configPath: path.join(this.#agentDir, MAIN_CONFIG_FILENAMES[0]),
			tomlPath: source?.filePath,
			files,
		};
	}

	async #loadExistingMainYaml(): Promise<RawSettings | null> {
		const result = await this.#readExistingMainYaml(true);
		this.#configPath = result.configPath;
		this.#globalToml = result.toml ?? {};
		this.#globalTomlPath = result.tomlPath;
		this.#globalSettingsFiles = result.files;
		return result.settings;
	}

	/**
	 * `rejectNewWarnings` fails the read (without logging the warnings) when a
	 * project settings file newly fails to parse, so a keep-last-good reload can
	 * retain the previous project layer. `cwd` (default: the current scope)
	 * selects the project to read. The read leaves the project fields untouched:
	 * the caller commits the result (`#commitProjectRead`, `warningsSeen`
	 * included) only when it adopts the layer.
	 */
	async #readProjectSettings(
		startup: boolean,
		options: { rejectNewWarnings?: boolean; cwd?: string; files?: SettingsFileStamps } = {},
	): Promise<ProjectSettingsDiscovery> {
		const cwd = options.cwd ?? this.#cwd;
		// Resolve once: capability discovery, fs-cache invalidation, and the
		// warning prefix below must all derive from the same absolute scope so
		// relative cwds (e.g. ".") produce absolute provider paths that match.
		const discoveryCwd = path.resolve(cwd);
		const projectConfigDir = getProjectAgentDir(cwd);
		const projectConfigPath = path.join(projectConfigDir, "config.yml");
		const knownSources = [
			projectConfigPath,
			path.join(projectConfigDir, SETTINGS_TOML),
			path.join(projectConfigDir, CONFIG_TOML),
			path.join(projectConfigDir, "settings.json"),
			path.join(discoveryCwd, ".claude", "settings.json"),
			...(cwd === this.#cwd ? this.#projectSourcePaths : []),
		];
		const files = await checkSettingsFiles(new Set(knownSources), options.files ?? this.#projectSettingsFiles);
		invalidateCapabilityFsCache(projectConfigPath);
		invalidateCapabilityFsCache(path.join(projectConfigDir, "settings.json"));
		for (const sourcePath of this.#projectSourcePaths) invalidateCapabilityFsCache(sourcePath);
		let projectItems: SettingsCapabilityItem[] = [];
		let rejectedWarnings: string[] | undefined;
		let warningsSeen = this.#projectSettingsWarningsSeen;
		try {
			const result = await loadCapability(settingsCapability.id, {
				cwd: discoveryCwd,
				includeDisabledProviders: true,
			});
			// `loadCapability` aggregates warnings across every level, but this
			// method only merges project items — user-level parse failures belong
			// to the global layer and would misattribute here. Warnings embed
			// their source file's absolute path, so keep only warnings rooted at
			// the discovery cwd (a bare substring would over-match relative
			// scopes such as `cwd: "."` and sibling dir prefixes). Remember what
			// was surfaced so reloads stay quiet while new failures still log.
			// Level attribution below the path layer (e.g. a user-scoped dir
			// mounted inside the project) needs warning metadata from the
			// providers, which `LoadResult.warnings` does not carry.
			const cwdRoot = discoveryCwd.endsWith(path.sep) ? discoveryCwd : discoveryCwd + path.sep;
			const projectWarnings = (result.warnings ?? []).filter(warning => warning.includes(cwdRoot));
			const newWarnings = projectWarnings.filter(warning => !this.#projectSettingsWarningsSeen.has(warning));
			if (options.rejectNewWarnings && newWarnings.length > 0) {
				rejectedWarnings = newWarnings;
			} else {
				for (const warning of newWarnings) logger.warn(`Settings: ${warning}`);
				warningsSeen = new Set(projectWarnings);
				projectItems = (result.items as SettingsCapabilityItem[]).filter(item => item.level === "project");
			}
		} catch {
			projectItems = [];
			// Capability discovery is best-effort; the native project config below
			// remains authoritative for its model-role layer and must not be hidden.
		}
		if (rejectedWarnings) {
			throw new Error(`Project settings failed to parse: ${rejectedWarnings.join("; ")}`);
		}
		// A native config this instance moved aside reads as missing until a save recreates it;
		// keep its last good contents, as `#saveProjectNow` does.
		const nativeProject = startup
			? await this.#loadYaml(projectConfigPath)
			: (this.#unwrapYamlLoadResult(projectConfigPath, await this.#loadYamlIfPresent(projectConfigPath, false)) ??
				(this.#quarantinedYamlTargets.has(projectConfigPath) ? structuredClone(this.#projectFileSettings) : {}));
		const source = await settingsTomlSource(projectConfigDir);
		const toml = source ? parseSettingsToml(source.content, source.filePath) : {};
		const newSources = new Set(projectItems.map(item => item.path).filter(filePath => !files.has(filePath)));
		this.#migrateRawSettings(toml, false);
		for (const [filePath, stamp] of await checkSettingsFiles(newSources, this.#projectSettingsFiles)) {
			files.set(filePath, stamp);
		}
		return {
			cwd,
			startup,
			items: projectItems,
			nativeModelRoles: getByPath(nativeProject, ["modelRoles"]),
			fileSettings: structuredClone(overlaySettingsToml(nativeProject, toml)),
			toml,
			tomlPath: source?.filePath,
			warningsSeen,
			files,
		};
	}

	/**
	 * Merges a project read, leaving out items from providers `disabledProviders` disables. That
	 * setting may come from any layer, the project's own native config included, so it resolves
	 * over `layers` with the merged project; the read itself runs without waiting for them.
	 */
	#resolveProjectRead(read: ProjectSettingsDiscovery, layers: Omit<OwnLayers, "project">): ProjectSettingsReadResult {
		let project = this.#mergeProjectItems(read.items, read.nativeModelRoles);
		const lower = this.#classifierContext(layers.global);
		const prepare = (raw: RawSettings) =>
			this.#migrateClassifierPair(
				this.#migrateRawSettings(raw, read.startup),
				structuredClone(read.toml),
				lower,
				true,
			);
		project.settings = prepare(project.settings);
		const disabled = this.#disabledProviderIds({ ...layers, project: project.settings }, read.cwd);
		if (read.items.some(item => disabled.has(item._source.provider))) {
			const filtered = this.#mergeProjectItems(
				read.items.filter(item => !disabled.has(item._source.provider)),
				read.nativeModelRoles,
			);
			filtered.settings = prepare(filtered.settings);
			const projectSwitch = getByPath(project.settings, cfgDisabledProviders.segments);
			if (projectSwitch !== undefined) {
				const remaining = this.#disabledProviderIds({ ...layers, project: filtered.settings }, read.cwd);
				// A project provider may disable itself; preserve only its switch when removing
				// its other settings would undo that decision. Do not pin a global/overlay switch.
				let changed = disabled.size !== remaining.size;
				if (!changed) {
					for (const id of disabled) {
						if (!remaining.has(id)) {
							changed = true;
							break;
						}
					}
				}
				if (changed) setByPath(filtered.settings, cfgDisabledProviders.segments, projectSwitch);
			}
			project = filtered;
		}
		return {
			settings: project.settings,
			fileSettings: read.fileSettings,
			toml: read.toml,
			tomlPath: read.tomlPath,
			shellPathSource: Object.hasOwn(read.toml, "shellPath") ? read.tomlPath : project.shellPathSource,
			sourcePaths: [
				...new Set([
					...(read.cwd === this.#cwd ? this.#projectSourcePaths : []),
					...read.items.map(item => item.path),
					...(read.tomlPath ? [read.tomlPath] : []),
				]),
			],
			warningsSeen: read.warningsSeen,
			files: read.files,
		};
	}

	/** Project-level settings `items` merged in discovery order, then the native project config's model roles. */
	#mergeProjectItems(
		items: readonly SettingsCapabilityItem[],
		nativeModelRoles: unknown,
	): { settings: RawSettings; sourcePaths: string[]; shellPathSource: string | undefined } {
		let settings: RawSettings = {};
		const sourcePaths: string[] = [];
		let shellPathSource: string | undefined;
		for (const item of items) {
			settings = this.#deepMerge(settings, dropSettingsGroupShadows(item.data as RawSettings, item.path), {
				arrays: "combine",
			});
			sourcePaths.push(item.path);
			if (Object.hasOwn(item.data, "shellPath")) shellPathSource = item.path;
		}
		if (nativeModelRoles !== undefined) settings = this.#deepMerge(settings, { modelRoles: nativeModelRoles });
		return { settings, sourcePaths, shellPathSource };
	}

	/** Provider ids `disabledProviders` resolves to for `cwd` when `layers` are merged (over the overlay parent). */
	#disabledProviderIds(layers: OwnLayers, cwd: string): ReadonlySet<string> {
		const value = configuredValue(this.#mergeOverParent(this.#mergeOwnLayers(layers)), cfgDisabledProviders, cwd);
		return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
	}

	/** Resolves `read` over `layers` (default: this instance's own) and commits it; returns the project layer. */
	#adoptProjectRead(
		read: ProjectSettingsDiscovery,
		layers: Omit<OwnLayers, "project"> = this.#ownLayers(),
	): RawSettings {
		const result = this.#resolveProjectRead(read, layers);
		if (read.startup) {
			const nativePath = path.join(getProjectAgentDir(read.cwd), "config.yml");
			this.#checkStartupValues(
				result.settings,
				this.#rejectedProjectSettings,
				setting => {
					if (setting.definition.globalOnly) return undefined;
					if (Object.hasOwn(read.toml, setting.segments[0])) return read.tomlPath;
					const source = read.items.findLast(item => getByPath(item.data, setting.segments) !== undefined);
					return source?.path === nativePath ? nativePath : undefined;
				},
				read.cwd,
			);
		}
		this.#commitProjectRead(result);
		return result.settings;
	}

	/** Adopts the read-side state of a project read whose layer is being committed. */
	#commitProjectRead(result: ProjectSettingsReadResult): void {
		this.#projectFileSettings = result.fileSettings;
		this.#projectToml = result.toml;
		this.#projectTomlPath = result.tomlPath;
		this.#projectShellPathSource = result.shellPathSource;
		this.#projectSourcePaths = result.sourcePaths;
		this.#projectSettingsWarningsSeen = result.warningsSeen;
		this.#projectSettingsFiles = result.files;
		if (this.#ignoredProjectGlobalOnly.has(this.#cwd)) return;
		const ignored = allSettings().filter(
			setting => setting.definition.globalOnly && getByPath(result.settings, setting.segments) !== undefined,
		);
		if (ignored.length > 0) {
			this.#ignoredProjectGlobalOnly.add(this.#cwd);
			logger.warn("Settings: ignoring global-only keys in project settings", {
				cwd: this.#cwd,
				settings: ignored.map(setting => setting.id),
			});
		}
	}

	async #readConfigOverlays(captureLegacyChangelogVersion = true): Promise<ConfigOverlaySource[]> {
		const sources: ConfigOverlaySource[] = [];
		for (const filePath of this.#configFiles) {
			const settings = this.#migrateRawSettings(await readConfigOverlay(filePath), captureLegacyChangelogVersion);
			sources.push({ path: filePath, settings });
		}
		return sources;
	}

	/** Use the live global layer at every overlay position that names the main config. */
	#mergeConfigOverlays(
		sources: readonly ConfigOverlaySource[],
		global: RawSettings,
		configPath = this.#configPath,
	): ConfigOverlayReadResult {
		const writablePath = configPath && path.resolve(configPath);
		let writableSources: readonly ConfigOverlaySource[] | undefined;
		let shellPathSource: string | undefined;
		let settings: RawSettings = {};
		for (const source of sources) {
			const writable = source.path === writablePath;
			if (writable) writableSources = sources;
			const overlay = writable ? global : source.settings;
			settings = this.#deepMerge(settings, overlay, { arrays: "combine" });
			if (Object.hasOwn(overlay, "shellPath")) shellPathSource = source.path;
		}
		if (
			sources.length > 1 &&
			sources.some(source => hasLegacyClassifier(source.path === writablePath ? global : source.settings))
		) {
			this.#configOverlaySources.set(
				settings,
				sources.map(source => (source.path === writablePath ? global : source.settings)),
			);
		}
		return { settings, shellPathSource, writableSources };
	}

	#writableConfigOverlay(global: RawSettings, source?: string): ConfigOverlayReadResult | undefined {
		if (!this.#writableOverlaySources) return undefined;
		const overlay = this.#mergeConfigOverlays(this.#writableOverlaySources, global);
		// Retain any last-good values kept by an earlier reload of the other overlays.
		this.#keepReadableValues(overlay.settings, this.#configOverlay, source);
		return overlay;
	}

	#refreshWritableConfigOverlay(): void {
		const overlay = this.#writableConfigOverlay(this.#global);
		if (!overlay) return;
		this.#configOverlay = overlay.settings;
		this.#overlayShellPathSource = overlay.shellPathSource;
	}

	async #loadConfigOverlays(): Promise<RawSettings> {
		const result = this.#mergeConfigOverlays(await this.#readConfigOverlays(), this.#global);
		this.#overlayShellPathSource = result.shellPathSource;
		this.#writableOverlaySources = result.writableSources;
		return result.settings;
	}

	async #migrateFromLegacy(): Promise<void> {
		if (!this.#configPath) return;

		let settings: RawSettings = {};
		let migrated = false;
		let migratedSettingsJson = false;

		const settingsJsonPath = path.join(this.#agentDir, "settings.json");
		try {
			const parsed: unknown = JSONC.parse(await Bun.file(settingsJsonPath).text());
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const legacy = this.#migrateRawSettings(parsed as RawSettings);
				this.#migrateLiveClassifierSettings(legacy, {});
				settings = this.#deepMerge(settings, legacy);
				migrated = true;
				migratedSettingsJson = true;
			} else {
				logger.warn("Settings: ignoring non-object legacy settings.json", { path: settingsJsonPath });
			}
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("Settings: failed to read legacy settings.json", {
					path: settingsJsonPath,
					error: String(error),
				});
			}
		}

		try {
			const dbSettings = this.#storage instanceof AgentStorage ? this.#storage.getSettings() : null;
			if (dbSettings) {
				const legacy = this.#migrateRawSettings(dbSettings as RawSettings);
				this.#migrateLiveClassifierSettings(legacy, extendClassifierContext({}, settings));
				settings = this.#deepMerge(settings, legacy);
				migrated = true;
			}
		} catch (error) {
			logger.warn("Settings: failed to read legacy agent.db settings", { error: String(error) });
		}

		if (migrated && Object.keys(settings).length > 0) {
			try {
				await this.#writeYamlAtomically(this.#configPath, settings);
				logger.debug("Settings: migrated to config.yml", { path: this.#configPath });
			} catch (error) {
				logger.warn("Settings: failed to write migrated config.yml", {
					path: this.#configPath,
					error: String(error),
				});
				return;
			}

			if (migratedSettingsJson) {
				try {
					await fs.promises.rename(settingsJsonPath, `${settingsJsonPath}.bak`);
				} catch (error) {
					logger.warn("Settings: failed to archive settings.json after migration", {
						path: settingsJsonPath,
						error: String(error),
					});
				}
			}

			try {
				if (this.#storage instanceof AgentStorage) this.#storage.clearMigratedSettings();
			} catch (error) {
				logger.warn("Settings: failed to clear migrated agent.db settings", { error: String(error) });
			}
		}
	}

	/** Apply schema migrations to raw settings */
	#migrateRawSettings(raw: RawSettings, captureLegacyChangelogVersion = true): RawSettings {
		// Preserve the existing updater preferences across the channel/mode cutover.
		const update = isRecord(raw.update) ? raw.update : undefined;
		if (update?.channel === "canary") update.channel = "nightly";
		if (typeof update?.auto === "boolean") update.auto = update.auto ? "auto" : "off";
		if (raw["update.channel"] === "canary") raw["update.channel"] = "nightly";
		if (typeof raw["update.auto"] === "boolean") raw["update.auto"] = raw["update.auto"] ? "auto" : "off";

		// queueMode -> steeringMode
		if ("queueMode" in raw && !("steeringMode" in raw)) {
			raw.steeringMode = raw.queueMode;
			delete raw.queueMode;
		}
		// doubleEscapeAction: legacy "branch" -> "rewind". The old branch backtrack
		// was superseded by the in-transcript rewind selector; "tree" survives as a
		// current action (opens the session tree) beside "rewind" and "none".
		if (raw.doubleEscapeAction === "branch") {
			raw.doubleEscapeAction = "rewind";
		}

		// lastChangelogVersion moved out of config.yml into the
		// <agentDir>/last-changelog-version marker file so version bumps no
		// longer dirty user-tracked configs. Capture for marker seeding (see
		// #seedLastChangelogVersionMarker), then strip the key — the next
		// config save drops it from disk.
		if (captureLegacyChangelogVersion && typeof raw.lastChangelogVersion === "string") {
			this.#legacyLastChangelogVersion ??= raw.lastChangelogVersion;
		}
		delete raw.lastChangelogVersion;

		// collapseChangelog (boolean) -> startup.changelogMode (enum). Preserve
		// every explicit legacy choice while giving new installs the schema's
		// "summary" default: true -> summary, false -> expanded. A separately
		// configured new mode always wins.
		const startupObj = isRecord(raw.startup) ? (raw.startup as Record<string, unknown>) : undefined;
		const legacyCollapseChangelog = typeof raw.collapseChangelog === "boolean" ? raw.collapseChangelog : undefined;
		const flatChangelogMode = raw["startup.changelogMode"];
		const normalizedFlatChangelogMode =
			flatChangelogMode === "summary" || flatChangelogMode === "expanded" || flatChangelogMode === "hidden"
				? flatChangelogMode
				: undefined;
		if (legacyCollapseChangelog !== undefined || normalizedFlatChangelogMode !== undefined) {
			if (!startupObj) {
				raw.startup = {};
			}
			const target = raw.startup as Record<string, unknown>;
			if (target.changelogMode === undefined) {
				target.changelogMode =
					normalizedFlatChangelogMode ??
					(legacyCollapseChangelog !== undefined ? (legacyCollapseChangelog ? "summary" : "expanded") : undefined);
			}
		}
		delete raw.collapseChangelog;
		delete raw["startup.changelogMode"];

		// encourageEdits was retired: the system prompt always forbids python edits.
		delete raw.encourageEdits;

		// provider.appendOnlyContext was retired: every session now pins a committed
		// request head and transforms messages prefix-causally.
		if (isRecord(raw.provider)) {
			const providerObj = raw.provider as Record<string, unknown>;
			delete providerObj.appendOnlyContext;
			if (Object.keys(providerObj).length === 0) delete raw.provider;
		}
		delete raw["provider.appendOnlyContext"];

		// Migrate old flat "theme" string to nested theme.dark/theme.light
		if (typeof raw.theme === "string") {
			const oldTheme = raw.theme;
			if (oldTheme === "light" || oldTheme === "dark") {
				// Built-in defaults — just remove, let new defaults apply
				delete raw.theme;
			} else {
				// Custom theme — detect luminance to place in correct slot
				const slot = isLightTheme(oldTheme) ? "light" : "dark";
				raw.theme = { [slot]: oldTheme };
			}
		}

		// Remove the retired image-tool mode settings and preserve its request
		// timeout under the read image-question setting. Nested values win over
		// quoted-dotted legacy values; an existing new setting wins over both.
		const inspectImageObj = isRecord(raw.inspect_image) ? (raw.inspect_image as Record<string, unknown>) : undefined;
		const legacyQuestionTimeoutMs =
			typeof inspectImageObj?.timeoutMs === "number"
				? inspectImageObj.timeoutMs
				: typeof raw["inspect_image.timeoutMs"] === "number"
					? (raw["inspect_image.timeoutMs"] as number)
					: undefined;
		const imagesObj = isRecord(raw.images) ? (raw.images as Record<string, unknown>) : undefined;
		if (legacyQuestionTimeoutMs !== undefined && imagesObj?.questionTimeoutMs === undefined) {
			raw.images = { ...imagesObj, questionTimeoutMs: legacyQuestionTimeoutMs };
		}
		delete raw.inspect_image;
		delete raw["inspect_image.enabled"];
		delete raw["inspect_image.mode"];
		delete raw["inspect_image.timeoutMs"];

		const taskObj = raw.task as Record<string, unknown> | undefined;
		const isolationObj = taskObj?.isolation as Record<string, unknown> | undefined;

		// task.simple: removed — the task tool no longer accepts a per-call
		// schema (workflows drive structured output via eval agent()) and the
		// batch/context shape is gated by task.batch instead.
		if (taskObj && "simple" in taskObj) {
			delete taskObj.simple;
		}

		// task.eager / todo.eager: boolean -> enum (default | preferred | always).
		// `true` reproduced the previous "on" behavior, which is now `always`.
		if (taskObj && typeof taskObj.eager === "boolean") {
			taskObj.eager = taskObj.eager ? "always" : "default";
		}
		const todoObj = raw.todo as Record<string, unknown> | undefined;
		if (todoObj && typeof todoObj.eager === "boolean") {
			todoObj.eager = todoObj.eager ? "always" : "default";
		}

		// features.unexpectedStopDetection (boolean) -> enum none|mechanical|smart.
		// `true` reproduced the previous small-model-classified behavior, which is
		// now "smart"; `false` maps to "none" so explicitly disabled configs remain
		// off rather than inheriting the new "mechanical" default.
		// Handles nested and quoted-dotted sources, like the legacy image settings above.
		const featuresObj = isRecord(raw.features) ? (raw.features as Record<string, unknown>) : undefined;
		const legacyUnexpectedStop =
			typeof featuresObj?.unexpectedStopDetection === "boolean"
				? featuresObj.unexpectedStopDetection
				: typeof raw["features.unexpectedStopDetection"] === "boolean"
					? (raw["features.unexpectedStopDetection"] as boolean)
					: undefined;
		if (legacyUnexpectedStop !== undefined) {
			if (!featuresObj) {
				raw.features = {};
			}
			const target = raw.features as Record<string, unknown>;
			const current = target.unexpectedStopDetection;
			const currentIsMode = typeof current === "string" && ["none", "mechanical", "smart"].includes(current);
			if (!currentIsMode) {
				target.unexpectedStopDetection = legacyUnexpectedStop ? "smart" : "none";
			}
			delete raw["features.unexpectedStopDetection"];
		}
		// Split the legacy combined isolation setting into enablement and backend.
		// Handle both nested YAML and quoted dotted keys. Explicit enabled and
		// backend values win; legacy backend names are normalized everywhere.
		const legacyIsolationBackends: Record<string, string> = {
			worktree: "rcopy",
			"fuse-overlay": "overlayfs",
			"fuse-projfs": "projfs",
		};
		const legacyIsolationModePath = ["task", "isolation", "mode"].join(".");
		const legacyIsolationMode =
			typeof isolationObj?.mode === "string"
				? isolationObj.mode
				: typeof raw[legacyIsolationModePath] === "string"
					? (raw[legacyIsolationModePath] as string)
					: undefined;
		const flatIsolationEnabled = raw["task.isolation.enabled"];
		const explicitIsolationEnabled =
			typeof isolationObj?.enabled === "boolean"
				? isolationObj.enabled
				: typeof flatIsolationEnabled === "boolean"
					? flatIsolationEnabled
					: undefined;
		if (legacyIsolationMode !== undefined || explicitIsolationEnabled !== undefined) {
			if (!isRecord(raw.task)) raw.task = {};
			const targetTask = raw.task as Record<string, unknown>;
			if (!isRecord(targetTask.isolation)) targetTask.isolation = {};
			const targetIsolation = targetTask.isolation as Record<string, unknown>;
			targetIsolation.enabled = explicitIsolationEnabled ?? legacyIsolationMode !== "none";
			delete targetIsolation.mode;
		}
		delete raw[legacyIsolationModePath];
		delete raw["task.isolation.enabled"];

		const rootIsolation = isRecord(raw.isolation) ? (raw.isolation as Record<string, unknown>) : undefined;
		const configuredBackend =
			typeof rootIsolation?.backend === "string"
				? rootIsolation.backend
				: typeof raw["isolation.backend"] === "string"
					? (raw["isolation.backend"] as string)
					: undefined;
		const derivedBackend =
			legacyIsolationMode === undefined || legacyIsolationMode === "none"
				? undefined
				: (legacyIsolationBackends[legacyIsolationMode] ?? legacyIsolationMode);
		const backend = configuredBackend ?? derivedBackend;
		if (backend !== undefined) {
			if (!rootIsolation) raw.isolation = {};
			(raw.isolation as Record<string, unknown>).backend = legacyIsolationBackends[backend] ?? backend;
		}
		delete raw["isolation.backend"];

		// edit.mode: removed "atom" and "vim" variants map back to "hashline"
		const editObj = raw.edit as Record<string, unknown> | undefined;
		if (editObj) {
			if (editObj.mode === "atom" || editObj.mode === "vim") {
				editObj.mode = "hashline";
			}
			const modelVariants = editObj.modelVariants as Record<string, unknown> | undefined;
			if (modelVariants && typeof modelVariants === "object" && !Array.isArray(modelVariants)) {
				for (const [pattern, variant] of Object.entries(modelVariants)) {
					if (variant === "atom" || variant === "vim") {
						modelVariants[pattern] = "hashline";
					}
				}
			}
		}
		if (raw["edit.mode"] === "atom" || raw["edit.mode"] === "vim") {
			raw["edit.mode"] = "hashline";
		}

		// compaction.strategy / compaction.remoteEnabled → compaction.methodOrder.
		// The old single strategy could not express a capability-dependent fallback
		// chain. Preserve explicit legacy intent while new installs use the
		// server → snapcompact → handoff → shake → soft default.
		const compactionObj = isRecord(raw.compaction) ? raw.compaction : undefined;
		const configuredMethodOrder = compactionObj?.methodOrder ?? raw["compaction.methodOrder"];
		const legacyStrategy = compactionObj?.strategy ?? raw["compaction.strategy"];
		const legacyRemoteEnabled = compactionObj?.remoteEnabled ?? raw["compaction.remoteEnabled"];
		if (!Array.isArray(configuredMethodOrder)) {
			const remoteEnabled = legacyRemoteEnabled !== false;
			const strategy = legacyStrategy === "shake-summary" ? "shake" : legacyStrategy;
			let methodOrder: CompactionMethod[] | undefined;
			switch (strategy) {
				case "context-full":
					methodOrder = remoteEnabled ? ["remote", "soft"] : ["soft"];
					break;
				case "handoff":
					methodOrder = remoteEnabled ? ["handoff", "remote", "soft"] : ["handoff", "soft"];
					break;
				case "shake":
					methodOrder = remoteEnabled ? ["shake", "remote", "soft"] : ["shake", "soft"];
					break;
				case "snapcompact":
					methodOrder = remoteEnabled ? ["snapcompact", "remote", "soft"] : ["snapcompact", "soft"];
					break;
				case "off":
					methodOrder = [];
					break;
				default:
					if (legacyRemoteEnabled === false) {
						methodOrder = DEFAULT_COMPACTION_METHOD_ORDER.filter(method => method !== "remote");
					}
			}
			if (methodOrder) {
				const root = compactionObj ?? {};
				root.methodOrder = methodOrder;
				raw.compaction = root;
			}
		} else if (!compactionObj || compactionObj.methodOrder === undefined) {
			const root = compactionObj ?? {};
			root.methodOrder = configuredMethodOrder;
			raw.compaction = root;
		}
		if (compactionObj) {
			delete compactionObj.strategy;
			delete compactionObj.remoteEnabled;
		}
		delete raw["compaction.strategy"];
		delete raw["compaction.remoteEnabled"];
		delete raw["compaction.methodOrder"];

		// snapcompact.systemPrompt: boolean -> scoped enum.
		const snapcompactObj = raw.snapcompact as Record<string, unknown> | undefined;
		if (snapcompactObj && typeof snapcompactObj.systemPrompt === "boolean") {
			snapcompactObj.systemPrompt = snapcompactObj.systemPrompt ? "all" : "none";
		}
		if (typeof raw["snapcompact.systemPrompt"] === "boolean") {
			raw["snapcompact.systemPrompt"] = raw["snapcompact.systemPrompt"] ? "all" : "none";
		}

		// display.hideToolActivity (boolean) -> display.toolActivity (detailed |
		// concise | hidden): true hid tool calls, false drew full cards. Nested
		// values win over quoted-dotted ones; an explicit new mode wins over both.
		const displayObj = isRecord(raw.display) ? raw.display : undefined;
		const legacyHideToolActivity =
			typeof displayObj?.hideToolActivity === "boolean"
				? displayObj.hideToolActivity
				: typeof raw["display.hideToolActivity"] === "boolean"
					? raw["display.hideToolActivity"]
					: undefined;
		if (displayObj) delete displayObj.hideToolActivity;
		delete raw["display.hideToolActivity"];
		if (
			legacyHideToolActivity !== undefined &&
			displayObj?.toolActivity === undefined &&
			raw["display.toolActivity"] === undefined
		) {
			raw.display = { ...displayObj, toolActivity: legacyHideToolActivity ? "hidden" : "detailed" };
		}

		// display.showTokenUsage / display.showTurnTime (booleans) -> display.usage.items. The
		// turn footer always showed, so its items stay; `showTokenUsage` added the request row's
		// metrics and `showTurnTime` its Δ. Nested values win over quoted-dotted ones; an explicit
		// item list wins over both.
		const usageDisplayObj = isRecord(raw.display) ? raw.display : undefined;
		const legacyUsageFlag = (leaf: string): boolean | undefined => {
			const nested = usageDisplayObj?.[leaf];
			const flat = raw[`display.${leaf}`];
			if (usageDisplayObj) delete usageDisplayObj[leaf];
			delete raw[`display.${leaf}`];
			return typeof nested === "boolean" ? nested : typeof flat === "boolean" ? flat : undefined;
		};
		const legacyShowTokenUsage = legacyUsageFlag("showTokenUsage");
		const legacyShowTurnTime = legacyUsageFlag("showTurnTime");
		const usageObj = isRecord(usageDisplayObj?.usage) ? usageDisplayObj.usage : undefined;
		// An explicit `false` writes the turn defaults so it still overrides a lower layer's `true`.
		// Without request rows, Δ never showed: `showTurnTime` alone changes nothing.
		const hasExplicitItems = usageObj?.items !== undefined || raw["display.usage.items"] !== undefined;
		if (legacyShowTokenUsage !== undefined && !hasExplicitItems) {
			const items = ["turn.time", "turn.tokens", "turn.cost"];
			if (legacyShowTokenUsage) {
				items.push(
					"request.stamp",
					"request.input",
					"request.output",
					"request.cache",
					"request.ttft",
					"request.rate",
				);
				if (legacyShowTurnTime) items.push("request.delta");
			}
			raw.display = { ...usageDisplayObj, usage: { ...usageObj, items } };
		}

		// inlineToolDescriptors: boolean -> enum (auto | on | off). The old
		// `true`/`false` mapped directly onto inline-on/inline-off, so preserve
		// the user's explicit choice; new installs get the `auto` default that
		// turns it on only for Gemini models.
		if (typeof raw.inlineToolDescriptors === "boolean") {
			raw.inlineToolDescriptors = raw.inlineToolDescriptors ? "on" : "off";
		}

		// find.enabled: boolean -> enum (auto | on | off). Preserve an explicit
		// choice; unset installs get `auto`, which enables `find` only when the
		// judge role resolves to a native System One model.
		const findObj = isRecord(raw.find) ? raw.find : undefined;
		if (findObj && typeof findObj.enabled === "boolean") {
			findObj.enabled = findObj.enabled ? "on" : "off";
		}
		if (typeof raw["find.enabled"] === "boolean") {
			raw["find.enabled"] = raw["find.enabled"] ? "on" : "off";
		}

		// spelling.autocomplete: boolean -> engine enum. `true` was the macOS
		// dictionary completion, which the cross-platform `auto` engine replaces.
		const spellingObj = isRecord(raw.spelling) ? raw.spelling : undefined;
		if (spellingObj && typeof spellingObj.autocomplete === "boolean") {
			spellingObj.autocomplete = spellingObj.autocomplete ? "auto" : "off";
		}
		if (typeof raw["spelling.autocomplete"] === "boolean") {
			raw["spelling.autocomplete"] = raw["spelling.autocomplete"] ? "auto" : "off";
		}

		// statusLine: rename "plan_mode" segment to "mode"
		const statusLineObj = raw.statusLine as Record<string, unknown> | undefined;
		if (statusLineObj) {
			for (const key of ["leftSegments", "rightSegments"] as const) {
				const segments = statusLineObj[key];
				if (Array.isArray(segments)) {
					statusLineObj[key] = segments.map(seg => (seg === "plan_mode" ? "mode" : seg));
				}
			}
			const segmentOptions = statusLineObj.segmentOptions as Record<string, unknown> | undefined;
			if (segmentOptions && "plan_mode" in segmentOptions && !("mode" in segmentOptions)) {
				segmentOptions.mode = segmentOptions.plan_mode;
				delete segmentOptions.plan_mode;
			}
		}

		// providers.parallelFetch (boolean) replaced by the providers.fetch reader
		// priority enum. The new default ("auto") supersedes both old values —
		// Parallel is now a deep fallback in the auto chain rather than the first
		// choice — so drop the legacy key (flat and nested) and let the enum
		// default apply.
		const providersObj = raw.providers as Record<string, unknown> | undefined;
		if (providersObj && "parallelFetch" in providersObj) {
			delete providersObj.parallelFetch;
		}
		delete raw["providers.parallelFetch"];

		// `providers.stencilDeltaTunnel` became `providers.deltaTunnel` once auth gateways joined the omp
		// pass on the tunnel. An explicit new key wins; the old one (nested or quoted-dotted) is dropped.
		const legacyTunnel = providersObj?.stencilDeltaTunnel ?? raw["providers.stencilDeltaTunnel"];
		if (providersObj) delete providersObj.stencilDeltaTunnel;
		delete raw["providers.stencilDeltaTunnel"];
		if (
			typeof legacyTunnel === "boolean" &&
			providersObj?.deltaTunnel === undefined &&
			raw["providers.deltaTunnel"] === undefined
		) {
			if (providersObj) providersObj.deltaTunnel = legacyTunnel;
			else raw.providers = { deltaTunnel: legacyTunnel };
		}

		// Retired local title models (replaced by the LFM2.5/Falcon refresh) map to
		// their closest current equivalents. Without this a pinned retired key
		// passes through as a stale string and title generation silently skips
		// every turn instead of falling back (no online fallback by design).
		const RETIRED_TINY_TITLE_MODELS: Record<string, string> = {
			"lfm2-350m": "lfm2.5-350m",
			"lfm2-700m": "lfm2.5-350m",
			"qwen3-0.6b": "lfm2.5-350m",
			"qwen2.5-0.5b": "lfm2.5-230m",
			"gemma-270m": "falcon-h1-90m",
		};
		const migrateTinyModelValue = (value: unknown): string | undefined =>
			typeof value === "string" ? RETIRED_TINY_TITLE_MODELS[value] : undefined;
		// Quoted-dotted flat keys (`"providers.tinyModel"` in YAML/legacy JSON)
		// promote into the nested setting; nested wins when both are present.
		const flatTinyModel = migrateTinyModelValue(raw["providers.tinyModel"]);
		if (flatTinyModel !== undefined) {
			const providersRoot = isRecord(raw.providers) ? raw.providers : {};
			if (typeof providersRoot.tinyModel !== "string") providersRoot.tinyModel = flatTinyModel;
			raw.providers = providersRoot;
			delete raw["providers.tinyModel"];
		}
		if (providersObj) {
			const migrated = migrateTinyModelValue(providersObj.tinyModel);
			if (migrated !== undefined) providersObj.tinyModel = migrated;
		}

		// Legacy single saved-reset `autoRedeem` (boolean or tri-state) -> the 5h and
		// weekly window keys not set yet. The Fable window is new and stays `unset`.
		for (const group of ["codexResets", "claudeResets"] as const) {
			const nested = isRecord(raw[group]) ? raw[group] : undefined;
			const dotted = `${group}.autoRedeem`;
			const legacy = nested?.autoRedeem ?? raw[dotted];
			if (nested) delete nested.autoRedeem;
			delete raw[dotted];
			if (legacy === undefined) continue;
			const mode = typeof legacy === "boolean" ? (legacy ? "yes" : "no") : legacy;
			for (const key of ["autoRedeem5h", "autoRedeemWeekly"]) {
				if (nested?.[key] !== undefined || raw[`${group}.${key}`] !== undefined) continue;
				if (nested) nested[key] = mode;
				else raw[`${group}.${key}`] = mode;
			}
		}

		// Map legacy `memories.enabled` boolean to the explicit `memory.backend`
		// enum if the latter hasn't been set yet. Idempotent: subsequent
		// migrations are no-ops once memory.backend is materialised.
		const memoryBackendObj = raw.memory as Record<string, unknown> | undefined;
		const memoryBackendSet = memoryBackendObj && typeof memoryBackendObj.backend === "string";
		const memoriesObj = raw.memories as Record<string, unknown> | undefined;
		if (!memoryBackendSet && memoriesObj && typeof memoriesObj.enabled === "boolean") {
			const next = memoriesObj.enabled ? "local" : "off";
			const memoryRoot = (memoryBackendObj ?? {}) as Record<string, unknown>;
			memoryRoot.backend = next;
			raw.memory = memoryRoot;
		}

		// Rename the legacy local `mnemosyne` memory backend to `mnemopi`.
		// - `memory.backend: "mnemosyne"` now selects the renamed backend.
		// - the top-level `mnemosyne` settings object becomes `mnemopi`.
		// Idempotent: skips the object move once `mnemopi` is materialised.
		if (memoryBackendObj && memoryBackendObj.backend === "mnemosyne") {
			memoryBackendObj.backend = "mnemopi";
		}
		if ("mnemosyne" in raw && !("mnemopi" in raw)) {
			raw.mnemopi = raw.mnemosyne;
			delete raw.mnemosyne;
		}

		// hindsight: dynamicBankId/agentName -> scoping enum + bankId
		// - dynamicBankId=true  → scoping="per-project" (closest semantic match;
		//   the legacy `agent::project::channel::user` tuple was per-project in
		//   practice — the channel/user env vars were rarely set).
		// - hindsight.agentName was only used as the agent slot in the legacy
		//   dynamic tuple; if the user customised it we surface it as the new
		//   bankId base when no explicit bankId is set.
		const hindsightObj = raw.hindsight as Record<string, unknown> | undefined;
		if (hindsightObj) {
			if ("dynamicBankId" in hindsightObj) {
				if (!("scoping" in hindsightObj) && hindsightObj.dynamicBankId === true) {
					hindsightObj.scoping = "per-project";
				}
				delete hindsightObj.dynamicBankId;
			}
			if ("agentName" in hindsightObj) {
				const agentName = hindsightObj.agentName;
				if (
					!("bankId" in hindsightObj) &&
					typeof agentName === "string" &&
					agentName.trim().length > 0 &&
					agentName !== "omp"
				) {
					hindsightObj.bankId = agentName;
				}
				delete hindsightObj.agentName;
			}
			// mentalModelRefreshIntervalMs removed: the mental-model block is now
			// frozen for the session lifetime rather than re-listed on a timer that
			// rewrote the cached prompt prefix mid-session (#11961).
			delete hindsightObj.mentalModelRefreshIntervalMs;
		}

		// power.preventIdleSleep / power.preventSystemSleep / power.declareUserActive
		// / power.preventDisplaySleep (four booleans) → power.sleepPrevention enum.
		// The enum is cumulative: each level adds the flags of all lower levels.
		// Migration picks the highest level whose condition is met, scanning from
		// most to least aggressive so a single enum value captures the old state.
		if (
			!("sleepPrevention" in ((raw.power as Record<string, unknown>) ?? {})) &&
			raw["power.sleepPrevention"] === undefined
		) {
			const powerObj = raw.power as Record<string, unknown> | undefined;
			const getFlag = (key: string): boolean | undefined => {
				const nested = powerObj?.[key];
				const flat = raw[`power.${key}`];
				const value = nested ?? flat;
				return typeof value === "boolean" ? value : undefined;
			};
			const idle = getFlag("preventIdleSleep");
			const system = getFlag("preventSystemSleep");
			const user = getFlag("declareUserActive");
			const display = getFlag("preventDisplaySleep");
			const anySet = idle !== undefined || system !== undefined || user !== undefined || display !== undefined;
			if (anySet) {
				const mode = system || user ? "system" : display ? "display" : idle !== false ? "idle" : "off";
				const powerRoot = (powerObj ?? {}) as Record<string, unknown>;
				powerRoot.sleepPrevention = mode;
				raw.power = powerRoot;
			}
			// Clean up old keys (nested + flat)
			if (powerObj) {
				delete powerObj.preventIdleSleep;
				delete powerObj.preventSystemSleep;
				delete powerObj.declareUserActive;
				delete powerObj.preventDisplaySleep;
			}
			delete raw["power.preventIdleSleep"];
			delete raw["power.preventSystemSleep"];
			delete raw["power.declareUserActive"];
			delete raw["power.preventDisplaySleep"];
		}

		// `images.autoResize` became the opt-out `images.noAutoResize`. An old value is dropped, not carried
		// over: full-size images are an explicit opt-in under the new key.
		const images = raw.images;
		if (isRecord(images)) delete images.autoResize;
		delete raw["images.autoResize"];

		// Migration for renamed settings grep.* from search.*. (`find.*` is no
		// longer migrated to `glob.*`: `find` is the semantic search tool now.)
		// 1. Nested settings: search -> grep (per-property merge to avoid clobbering)
		const ensureRawObject = (key: "grep"): Record<string, unknown> => {
			const current = raw[key];
			if (isRecord(current)) {
				return current;
			}
			const created: Record<string, unknown> = {};
			raw[key] = created;
			return created;
		};

		if ("search" in raw) {
			const searchObj = raw.search;
			if (isRecord(searchObj)) {
				const grepObj = ensureRawObject("grep");
				const searchKeys: Array<"enabled" | "contextBefore" | "contextAfter"> = [
					"enabled",
					"contextBefore",
					"contextAfter",
				];
				for (const key of searchKeys) {
					if (key in searchObj && !(key in grepObj)) {
						grepObj[key] = searchObj[key];
					}
				}
			}
			delete raw.search;
		}

		// 2. Flat settings keys: map them to the proper nested target so get/set resolves them correctly
		if ("search.enabled" in raw) {
			const grepObj = ensureRawObject("grep");
			if (!("enabled" in grepObj)) {
				grepObj.enabled = raw["search.enabled"];
			}
			delete raw["search.enabled"];
		}
		if ("search.contextBefore" in raw) {
			const grepObj = ensureRawObject("grep");
			if (!("contextBefore" in grepObj)) {
				grepObj.contextBefore = raw["search.contextBefore"];
			}
			delete raw["search.contextBefore"];
		}
		if ("search.contextAfter" in raw) {
			const grepObj = ensureRawObject("grep");
			if (!("contextAfter" in grepObj)) {
				grepObj.contextAfter = raw["search.contextAfter"];
			}
			delete raw["search.contextAfter"];
		}

		// Also clean up any empty nested objects we might have created or left behind
		if (raw.glob && typeof raw.glob === "object" && Object.keys(raw.glob).length === 0) {
			delete raw.glob;
		}
		if (raw.grep && typeof raw.grep === "object" && Object.keys(raw.grep).length === 0) {
			delete raw.grep;
		}
		// readHashLines: removed. Hashline anchors are now driven solely by
		// edit.mode === "hashline"; the separate read toggle only ever produced
		// the incoherent "hashline edits without addressable anchors" state.
		delete raw.readHashLines;

		// serviceTier (single enum with scoped openai-only/claude-only sentinels)
		// → per-family tier.openai/tier.anthropic/tier.google; serviceTierSubagent
		// → tier.subagent; serviceTierAdvisor → tier.advisor. `fastModeScope` is
		// dropped — per-family scoping is now expressed by the three tier settings.
		const tierObj = isRecord(raw.tier) ? raw.tier : {};
		let tierTouched = false;
		const setTier = (family: string, value: unknown): void => {
			if (value !== undefined && !(family in tierObj)) {
				tierObj[family] = value;
				tierTouched = true;
			}
		};
		if (typeof raw.serviceTier === "string") {
			switch (raw.serviceTier) {
				case "priority":
					setTier("openai", "priority");
					setTier("anthropic", "priority");
					setTier("google", "priority");
					break;
				case "openai-only":
					setTier("openai", "priority");
					break;
				case "claude-only":
					setTier("anthropic", "priority");
					break;
				case "auto":
				case "default":
				case "flex":
				case "scale":
					setTier("openai", raw.serviceTier);
					break;
			}
			delete raw.serviceTier;
		}
		const mapInheritTier = (value: unknown): unknown =>
			value === "openai-only" || value === "claude-only" ? "priority" : value;
		if ("serviceTierSubagent" in raw) {
			setTier("subagent", mapInheritTier(raw.serviceTierSubagent));
			delete raw.serviceTierSubagent;
		}
		if ("serviceTierAdvisor" in raw) {
			setTier("advisor", mapInheritTier(raw.serviceTierAdvisor));
			delete raw.serviceTierAdvisor;
		}
		if (tierTouched) raw.tier = tierObj;
		delete raw.fastModeScope;

		// advisor.subagents (blanket advisor on every spawned subagent) → per-agent
		// task.agentAdvisor, migrated to the bundled generic `task` agent. An
		// explicit boolean maps to "on"/"off" IN THE SAME LAYER — migration runs
		// per file, so a project-level `false` must keep overriding a global
		// `true` after both layers migrate.
		{
			const advisorObj = isRecord(raw.advisor) ? raw.advisor : undefined;
			const legacySubagents =
				advisorObj && "subagents" in advisorObj ? advisorObj.subagents : raw["advisor.subagents"];
			if (typeof legacySubagents === "boolean") {
				const taskObj = isRecord(raw.task) ? raw.task : {};
				const agentAdvisor = isRecord(taskObj.agentAdvisor) ? taskObj.agentAdvisor : {};
				if (!("task" in agentAdvisor)) agentAdvisor.task = legacySubagents ? "on" : "off";
				taskObj.agentAdvisor = agentAdvisor;
				raw.task = taskObj;
			}
			if (advisorObj) delete advisorObj.subagents;
			delete raw["advisor.subagents"];
		}

		// task.completionProbeMs (poll period, 0 = off) → task.completionProbe
		// (on/off with a built-in backoff schedule). Mapped IN THE SAME LAYER so a
		// project-level `0` keeps overriding a global period; an explicit new key wins.
		{
			const taskObj = isRecord(raw.task) ? raw.task : undefined;
			const legacyProbeMs =
				taskObj && "completionProbeMs" in taskObj ? taskObj.completionProbeMs : raw["task.completionProbeMs"];
			if (typeof legacyProbeMs === "number") {
				const target = taskObj ?? {};
				if (!("completionProbe" in target) && !("task.completionProbe" in raw)) {
					target.completionProbe = legacyProbeMs > 0;
				}
				raw.task = target;
			}
			if (taskObj) delete taskObj.completionProbeMs;
			delete raw["task.completionProbeMs"];
		}

		// Per-agent records accept booleans from early persisted toggles and
		// hand-written YAML, though the runtime contract is "on"/"off"/model pattern.
		// Normalize each layer before merging so project-level false still overrides global true.
		{
			const taskObj = isRecord(raw.task) ? raw.task : undefined;
			if (taskObj) {
				for (const key of ["agentPrewalk", "agentAdvisor", "agentPrewalkAuto"]) {
					const overrides = isRecord(taskObj[key]) ? taskObj[key] : undefined;
					if (!overrides) continue;
					for (const agentName in overrides) {
						const value = overrides[agentName];
						if (typeof value === "boolean") overrides[agentName] = value ? "on" : "off";
					}
				}
			}
		}

		// v17 renames that used to nest under a boolean parent path:
		//   dev.autoqa.consent -> dev.autoqaConsent
		//   todo.reminders.max -> todo.remindersMax
		migrateNestedLeafRename(
			raw,
			"dev",
			"autoqa",
			"consent",
			"autoqaConsent",
			value => value === "unset" || value === "granted" || value === "denied",
		);
		migrateNestedLeafRename(
			raw,
			"todo",
			"reminders",
			"max",
			"remindersMax",
			value => typeof value === "number" && Number.isFinite(value),
		);

		migrateRetiredSpeechSettings(raw);
		migrateBooleanSecretsEnabled(raw);

		// BM25 tool discovery removal: tools.discoveryMode / tools.essentialOverride /
		// mcp.discoveryMode / mcp.discoveryDefaultServers are gone with no
		// replacement (`tools.commands` stays at its own default). Dead keys are
		// deleted so they stop lingering in config.yml.
		const toolsObj = raw.tools as Record<string, unknown> | undefined;
		if (toolsObj) {
			delete toolsObj.discoveryMode;
			delete toolsObj.essentialOverride;
		}
		delete raw["tools.discoveryMode"];
		delete raw["tools.essentialOverride"];
		const mcpObj = raw.mcp as Record<string, unknown> | undefined;
		if (mcpObj) {
			delete mcpObj.discoveryMode;
			delete mcpObj.discoveryDefaultServers;
		}
		delete raw["mcp.discoveryMode"];
		delete raw["mcp.discoveryDefaultServers"];

		// Retired provider/model selectors now live in modelRoles plus explicit
		// retry chains. Read nested and quoted-dotted forms from the same layer;
		// an owned nested key wins even when its value is undefined. Every legacy
		// key is removed after inspection so it cannot leak back into config.yml.
		function migrateKindRoleSettings(): void {
			const providerSettings = isRecord(raw.providers) ? raw.providers : undefined;
			const ttsSettings = isRecord(raw.tts) ? raw.tts : undefined;
			const sttSettings = isRecord(raw.stt) ? raw.stt : undefined;
			const legacy = (root: Record<string, unknown> | undefined, key: string, flatKey: string): unknown =>
				root && Object.hasOwn(root, key) ? root[key] : raw[flatKey];
			const removeLegacy = (root: Record<string, unknown> | undefined, key: string, flatKey: string): void => {
				if (root) delete root[key];
				delete raw[flatKey];
			};
			const dedupe = (values: readonly string[]): string[] => [...new Set(values)];

			const roles = isRecord(raw.modelRoles) ? raw.modelRoles : {};
			const retrySettings = isRecord(raw.retry) ? raw.retry : {};
			const fallbackChains = isRecord(retrySettings.fallbackChains) ? retrySettings.fallbackChains : {};
			let rolesChanged = false;
			let fallbackChainsChanged = false;
			const setRoleChain = (role: string, candidates: readonly string[]): void => {
				if (candidates.length === 0) return;
				if (!Object.hasOwn(roles, role)) {
					roles[role] = candidates[0];
					rolesChanged = true;
				}
				if (!Object.hasOwn(fallbackChains, role)) {
					fallbackChains[role] = candidates.slice(1);
					fallbackChainsChanged = true;
				}
			};

			const legacyWebSearch = legacy(providerSettings, "webSearch", "providers.webSearch");
			const legacyWebOrder = legacy(providerSettings, "webSearchOrder", "providers.webSearchOrder");
			const legacyWebExclude = legacy(providerSettings, "webSearchExclude", "providers.webSearchExclude");
			const legacyGeminiModel = legacy(providerSettings, "webSearchGeminiModel", "providers.webSearchGeminiModel");
			// Legacy settings named a provider; its swap target is the catalog's
			// resolved per-model policy (`web-search-model` / `image-model` / tts
			// seed kind), uniform across that provider's bundled rows.
			const bundledSelector = (
				provider: string,
				pick: (model: Model<Api>) => string | undefined,
			): string | undefined => {
				for (const model of getBundledModels(provider as GeneratedProvider)) {
					const id = pick(model);
					if (id) return `${provider}/${id}`;
				}
				return undefined;
			};
			const webSearchSelector = (provider: string): string[] => {
				const selector = bundledSelector(provider, model => model.webSearchModel);
				return selector ? [selector] : [];
			};
			const geminiSelectors = (model: string): string[] => [`google/${model}`];
			const webSelectors = (provider: string, geminiModel: string): string[] => {
				switch (provider) {
					case "gemini":
						return geminiSelectors(geminiModel);
					case "anthropic":
						return webSearchSelector("anthropic");
					case "codex":
						return webSearchSelector("openai-codex");
					case "xai":
						return webSearchSelector("xai");
					case "auto":
						return [];
					default:
						return isRegisteredSearchEngine(provider) ? [`web/${provider}`] : [];
				}
			};
			const geminiModel =
				typeof legacyGeminiModel === "string" && legacyGeminiModel.trim()
					? legacyGeminiModel.trim()
					: (getBundledModels("google").find(model => model.webSearchModel)?.webSearchModel ?? "");
			const excludedWebProviders = new Set(
				Array.isArray(legacyWebExclude)
					? legacyWebExclude.filter(
							(value): value is string =>
								typeof value === "string" && webSelectors(value, geminiModel).length > 0,
						)
					: [],
			);
			const isWebSelectorExcluded = (selector: string): boolean => {
				if (excludedWebProviders.has("gemini") && geminiSelectors(geminiModel).includes(selector)) return true;
				if (excludedWebProviders.has("anthropic") && selector.startsWith("anthropic/")) return true;
				if (excludedWebProviders.has("codex") && selector.startsWith("openai-codex/")) return true;
				if (excludedWebProviders.has("xai") && (selector.startsWith("xai/") || selector.startsWith("xai-oauth/"))) {
					return true;
				}
				for (const provider of excludedWebProviders) {
					if (selector === `web/${provider}`) return true;
				}
				return false;
			};
			const orderedWebProviders = Array.isArray(legacyWebOrder)
				? legacyWebOrder
				: typeof legacyWebSearch === "string" && legacyWebSearch !== "auto"
					? [legacyWebSearch]
					: [];
			const orderedWebSelectors = orderedWebProviders.flatMap(value =>
				typeof value === "string" ? webSelectors(value, geminiModel) : [],
			);
			// The Gemini model only shapes an ordered `gemini` entry; the defaults hold no chat models.
			if (orderedWebSelectors.length > 0 || excludedWebProviders.size > 0) {
				setRoleChain(
					"web",
					dedupe([...orderedWebSelectors, ...roleDefaultModels().web]).filter(
						selector => !isWebSelectorExcluded(selector),
					),
				);
			}

			const legacyImage = legacy(providerSettings, "image", "providers.image");
			const legacyImageOrder = legacy(providerSettings, "imageOrder", "providers.imageOrder");
			const legacyImageProviders: Record<string, string> = {
				openai: "openai",
				"openai-codex": "openai-codex",
				xai: "xai",
				gemini: "google",
				deepinfra: "deepinfra",
			};
			const imageSelector = (provider: string): string | undefined => {
				// OpenRouter rows carry no gemini image-model swap (the gemini class
				// binds to Google transports only), so its legacy target stays literal.
				if (provider === "openrouter") return "openrouter/google/gemini-nano-banana-3";
				const catalogProvider = legacyImageProviders[provider];
				return catalogProvider ? bundledSelector(catalogProvider, model => model.imageModel) : undefined;
			};
			const orderedImageProviders = Array.isArray(legacyImageOrder)
				? legacyImageOrder
				: typeof legacyImage === "string" && legacyImage !== "auto"
					? [legacyImage]
					: [];
			const orderedImageSelectors = orderedImageProviders.flatMap(value =>
				typeof value === "string" ? (imageSelector(value) ?? []) : [],
			);
			if (orderedImageSelectors.length > 0) {
				setRoleChain("image", dedupe([...orderedImageSelectors, ...roleDefaultModels().image]));
			}

			const legacyTtsProvider = legacy(providerSettings, "tts", "providers.tts");
			const speechSelector =
				legacyTtsProvider === "local" || legacyTtsProvider === "xai" || legacyTtsProvider === "deepinfra"
					? bundledSelector(legacyTtsProvider, model => (modelKind(model) === "tts" ? model.id : undefined))
					: undefined;
			if (speechSelector) setRoleChain("speech", [speechSelector]);

			const legacySttModel = legacy(sttSettings, "modelName", "stt.modelName");
			const dictationSelector =
				legacySttModel === "fast" || legacySttModel === "whisper-base"
					? "local/whisper-base"
					: legacySttModel === "balanced" || legacySttModel === "whisper-small"
						? "local/whisper-small"
						: legacySttModel === "turbo" || legacySttModel === "whisper-large-v3-turbo"
							? "local/whisper-large-v3-turbo"
							: legacySttModel === "xai"
								? // OAuth first, then the API-key provider (docs/neopi-fork.md).
									"xai-oauth/grok-stt,xai/grok-stt"
								: undefined;
			if (dictationSelector && !Object.hasOwn(roles, "dictation")) {
				roles.dictation = dictationSelector;
				rolesChanged = true;
			}

			const legacyJudgmentProvider = legacy(providerSettings, "judgmentProvider", "providers.judgmentProvider");
			const legacyAutoThinkingModel = legacy(providerSettings, "autoThinkingModel", "providers.autoThinkingModel");
			const legacyUnexpectedStopModel = legacy(
				providerSettings,
				"unexpectedStopModel",
				"providers.unexpectedStopModel",
			);
			const nonDefaultJudge =
				(typeof legacyJudgmentProvider === "string" && legacyJudgmentProvider !== "auto") ||
				(typeof legacyAutoThinkingModel === "string" && legacyAutoThinkingModel !== "online") ||
				(typeof legacyUnexpectedStopModel === "string" && legacyUnexpectedStopModel !== "online");
			if (nonDefaultJudge) {
				const judgeCandidates: string[] = [];
				if (legacyJudgmentProvider !== "llm") judgeCandidates.push("typesafe/jev-1.14.0");
				if (typeof legacyAutoThinkingModel === "string" && legacyAutoThinkingModel !== "online") {
					judgeCandidates.push(`local/${legacyAutoThinkingModel}`);
				}
				if (typeof legacyUnexpectedStopModel === "string" && legacyUnexpectedStopModel !== "online") {
					judgeCandidates.push(`local/${legacyUnexpectedStopModel}`);
				}
				judgeCandidates.push("@tiny", "@smol", "@default");
				setRoleChain("judge", dedupe(judgeCandidates));
			}

			const prependLocalRole = (role: "tiny" | "memory", model: unknown): void => {
				if (typeof model !== "string" || model === "online" || model.length === 0) return;
				const selector = `local/${model}`;
				const configured = typeof roles[role] === "string" ? roles[role] : undefined;
				const patterns = configured
					? configured
							.split(",")
							.map(pattern => pattern.trim())
							.filter(Boolean)
					: [];
				roles[role] = dedupe([selector, ...patterns]).join(",");
				rolesChanged = true;
			};
			prependLocalRole("tiny", legacy(providerSettings, "tinyModel", "providers.tinyModel"));
			prependLocalRole("memory", legacy(providerSettings, "memoryModel", "providers.memoryModel"));

			for (const key of [
				"webSearch",
				"webSearchOrder",
				"webSearchExclude",
				"webSearchGeminiModel",
				"image",
				"imageOrder",
				"tts",
				"judgmentProvider",
				"autoThinkingModel",
				"unexpectedStopModel",
				"tinyModel",
				"memoryModel",
			]) {
				removeLegacy(providerSettings, key, `providers.${key}`);
			}
			removeLegacy(ttsSettings, "localModel", "tts.localModel");
			removeLegacy(sttSettings, "modelName", "stt.modelName");

			if (rolesChanged) raw.modelRoles = roles;
			if (fallbackChainsChanged) {
				retrySettings.fallbackChains = fallbackChains;
				raw.retry = retrySettings;
			}
			if (providerSettings && Object.keys(providerSettings).length === 0) delete raw.providers;
			if (ttsSettings && Object.keys(ttsSettings).length === 0) delete raw.tts;
			if (sttSettings && Object.keys(sttSettings).length === 0) delete raw.stt;
		}
		migrateKindRoleSettings();

		// The old web-provider migration persisted this pair of fuzzy defaults.
		// Qualified selectors are now exact, so replace the pair without changing
		// independently configured selectors or other role chains.
		{
			const retry = isRecord(raw.retry) ? raw.retry : undefined;
			const chains = retry && isRecord(retry.fallbackChains) ? retry.fallbackChains : undefined;
			const web = chains?.web;
			if (chains && Array.isArray(web)) {
				const index = web.findIndex(
					(selector, i) => selector === "openai-codex/gpt-5.6" && web[i + 1] === "openai-codex/gpt-5.5",
				);
				if (index !== -1) {
					chains.web = [...web.slice(0, index), "openai-codex/gpt-5.6-sol", ...web.slice(index + 2)];
				}
			}
		}

		// Consolidate the retired Exa suite toggles onto the sole remaining
		// provider switch. The old runtime required both `enabled` and
		// `enableSearch`, so preserve that AND semantics when both are present.
		// Researcher and Websets were removed with the standalone Exa tools.
		const exaObj = isRecord(raw.exa) ? raw.exa : undefined;
		const exaEnabledValues = [
			exaObj?.enabled,
			raw["exa.enabled"],
			exaObj?.enableSearch,
			raw["exa.enableSearch"],
		].filter((value): value is boolean => typeof value === "boolean");
		const hasFlatExaSetting =
			"exa.enabled" in raw ||
			"exa.enableSearch" in raw ||
			"exa.enableResearcher" in raw ||
			"exa.enableWebsets" in raw;
		if (exaObj || hasFlatExaSetting) {
			const exaRoot = exaObj ?? {};
			if (exaEnabledValues.length > 0) {
				exaRoot.enabled = exaEnabledValues.every(Boolean);
			}
			delete exaRoot.enableSearch;
			delete exaRoot.enableResearcher;
			delete exaRoot.enableWebsets;
			if (Object.keys(exaRoot).length > 0) {
				raw.exa = exaRoot;
			} else {
				delete raw.exa;
			}
			delete raw["exa.enabled"];
			delete raw["exa.enableSearch"];
			delete raw["exa.enableResearcher"];
			delete raw["exa.enableWebsets"];
		}

		// computer.backend and model-specific controller routing were removed
		// when the computer tool moved to one native desktop implementation.
		const computerObj = isRecord(raw.computer) ? raw.computer : undefined;
		if (computerObj && "backend" in computerObj) {
			delete computerObj.backend;
			if (Object.keys(computerObj).length === 0) {
				delete raw.computer;
			}
		}
		delete raw["computer.backend"];

		// computer.backgroundFallback became computer.takeover, which added the
		// opt-in `foreground` and `always` modes. `refuse` carries over; the old
		// `takeover` is the default `fallback`, so it is dropped.
		const computerSettings = isRecord(raw.computer) ? raw.computer : undefined;
		const fallback = computerSettings?.backgroundFallback ?? raw["computer.backgroundFallback"];
		if (fallback === "refuse" && computerSettings?.takeover === undefined && raw["computer.takeover"] === undefined) {
			if (computerSettings) computerSettings.takeover = "refuse";
			else raw.computer = { takeover: "refuse" };
		}
		if (computerSettings) {
			delete computerSettings.backgroundFallback;
			if (Object.keys(computerSettings).length === 0) delete raw.computer;
		}
		delete raw["computer.backgroundFallback"];

		delete raw["hindsight.mentalModelRefreshIntervalMs"];

		return raw;
	}

	/**
	 * One-time migration: seed the last-changelog-version marker file from the
	 * legacy config.yml key. An existing marker always wins — it is the newer
	 * source of truth.
	 */
	async #seedLastChangelogVersionMarker(): Promise<void> {
		const legacy = this.#legacyLastChangelogVersion;
		if (!legacy) return;
		const markerPath = getLastChangelogVersionPath(this.#agentDir);
		try {
			if ((await Bun.file(markerPath).text()).trim()) return;
		} catch (error) {
			if (!isEnoent(error)) return;
		}
		try {
			await Bun.write(markerPath, legacy);
		} catch (error) {
			logger.warn("Settings: failed to seed last-changelog-version marker", { error: String(error) });
		}
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Saving
	// ─────────────────────────────────────────────────────────────────────────

	async #writeYamlAtomically(
		filePath: string,
		settings: RawSettings,
		source?: string,
		mutations?: readonly YamlPathMutation[],
	): Promise<void> {
		const content =
			source !== undefined && mutations !== undefined
				? patchYamlDocument(source, mutations)
				: stringifyYamlConfig(settings);
		// Reverted changes or an external edit can already hold the requested values.
		if (content === source) return;
		await writeFileAtomically(filePath, content);
	}

	async #withSettingsWriteLock<T>(configPath: string, fn: (yamlWritePath: string) => Promise<T>): Promise<T> {
		return this.#withYamlWriteLock(configPath, async yamlWritePath => {
			const source = await settingsTomlSource(path.dirname(configPath));
			if (!source) return fn(yamlWritePath);
			const tomlWritePath = await this.#resolveYamlWritePath(source.filePath);
			// Distinct scopes may point at the same physical TOML file.
			if (tomlWritePath === yamlWritePath) throw new Error("TOML and YAML settings must be distinct files");
			return withFileLock(tomlWritePath, () => fn(yamlWritePath));
		});
	}

	/** Keep TOML selection and writes inside the existing logical YAML lock. */
	async #settingsWriteTarget(
		configPath: string,
		yamlWritePath: string,
		expectedTomlPath: string | undefined,
		lower?: ClassifierContext,
	): Promise<{
		loaded: LockedYamlLoadResult;
		writePath: string;
		tomlSource?: string;
		toml?: RawSettings;
		yamlMigration?: YamlSiblingMigration;
		sourceMatches: boolean;
	}> {
		const yaml = await this.#loadYamlIfPresentForWriteLocked(configPath, yamlWritePath);
		const source = await settingsTomlSource(path.dirname(configPath));
		if (!source) {
			if (yaml.settings) yaml.settings = this.#migrateClassifierPair(yaml.settings, {}, lower, lower !== undefined);
			return { loaded: yaml, writePath: yamlWritePath, sourceMatches: !expectedTomlPath };
		}
		const toml = parseSettingsToml(source.content, source.filePath);
		this.#migrateRawSettings(toml, false);
		const yamlBefore =
			yaml.settings && hasLegacyClassifier(yaml.settings) ? structuredClone(yaml.settings) : undefined;
		const settings = this.#migrateClassifierPair(yaml.settings ?? {}, toml, lower, lower !== undefined);
		let yamlMigration: YamlSiblingMigration | undefined;
		if (yamlBefore && yaml.settings && yaml.generation.kind === "content") {
			const source = yaml.generation.source;
			const content = patchClassifierYaml(source, yamlBefore, yaml.settings);
			if (source !== content) yamlMigration = { path: yamlWritePath, content };
		}
		return {
			loaded: {
				settings,
				generation: this.#readYamlGeneration(source.filePath),
			},
			writePath: await this.#resolveYamlWritePath(source.filePath),
			tomlSource: source.content,
			toml,
			yamlMigration,
			sourceMatches: source.filePath === expectedTomlPath,
		};
	}

	async #writeSettingsTarget(
		target: { writePath: string; tomlSource?: string; toml?: RawSettings; yamlMigration?: YamlSiblingMigration },
		settings: RawSettings,
		source: string | undefined,
		mutations: readonly YamlPathMutation[],
	): Promise<void> {
		if (target.tomlSource === undefined) {
			await this.#writeYamlAtomically(
				target.writePath,
				settings,
				source,
				source === undefined ? undefined : mutations,
			);
			return;
		}
		const overlay = { ...target.toml };
		for (const mutation of mutations) {
			const key = mutation.path[0];
			if (key === undefined) throw new Error("Cannot replace the TOML document root");
			// Top-level TOML keys replace YAML wholesale. Copy the effective table
			// when first editing a nested key, and mask a removed root with null.
			overlay[key] = structuredClone(settings[key] ?? null);
			if (key === "modelRoles" && Object.hasOwn(settings, LEGACY_CLASSIFIER_MARKER)) {
				overlay[LEGACY_CLASSIFIER_MARKER] = settings[LEGACY_CLASSIFIER_MARKER];
			}
		}
		const content = patchSettingsToml(target.tomlSource, overlay);
		if (content !== target.tomlSource) await writeFileAtomically(target.writePath, content);
		const yaml = target.yamlMigration;
		if (yaml) await writeFileAtomically(yaml.path, yaml.content);
		target.toml = overlay;
	}

	#queueSave(): void {
		if (!this.#persist || !this.#configPath) return;

		// Debounce: wait 100ms for more changes
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => {
			this.#saveTimer = undefined;
			this.#chainSave().catch(err => {
				logger.warn("Settings: background save failed", { error: String(err) });
			});
		}, 100);
	}

	/**
	 * Runs {@link #saveNow} after the in-flight save, so saves never overlap: every global write
	 * made after a save's snapshot is still pending when that save adopts the file.
	 */
	#chainSave(): Promise<void> {
		const previousSave = this.#savePromise;
		const savePromise = previousSave ? previousSave.then(() => this.#saveNow()) : this.#saveNow();
		this.#savePromise = savePromise;
		const settle = () => {
			if (this.#savePromise === savePromise) this.#savePromise = undefined;
		};
		savePromise.then(settle, settle);
		return savePromise;
	}

	async #saveNow(): Promise<void> {
		if (this.#savesCancelled || !this.#persist || !this.#configPath) return;
		if (
			this.#modified.size === 0 &&
			this.#modifiedGlobalModelRoles.size === 0 &&
			this.#modifiedGlobalRoleEfforts.size === 0
		)
			return;

		const configPath = this.#configPath;
		const modifiedPaths = [...this.#modified];
		const pathValuesAtStart = new Map(
			modifiedPaths.map(([key, segments]) => [key, structuredClone(getByPath(this.#global, segments))]),
		);
		const modifiedModelRoles = [...this.#modifiedGlobalModelRoles];
		const modifiedPathMutations = new Map(this.#modifiedPathMutations);
		const modifiedModelRoleMutations = new Map(this.#modifiedGlobalModelRoleMutations);
		const globalRolesAtStart = this.#modelRolesFromLayer(this.#global);
		const modifiedRoleEfforts = [...this.#modifiedGlobalRoleEfforts];
		const pairedRoles = new Set(this.#pairedGlobalRoleMutations);
		const pairedFallbacks = new Set(this.#pairedGlobalFallbackMutations);
		this.#pairedGlobalFallbackMutations.clear();
		const modifiedRoleEffortMutations = new Map(this.#modifiedGlobalRoleEffortMutations);
		const globalEffortsAtStart = getByPath(this.#global, cfgRoleEffortSelections.segments);
		const receipts = new Map(this.#globalReceipts);
		for (const [key, receipt] of receipts) this.#globalInFlightReceipts.set(key, receipt);
		this.#globalReceipts.clear();
		const effortValuesAtStart: Record<string, unknown> = isRecord(globalEffortsAtStart)
			? { ...globalEffortsAtStart }
			: {};
		this.#modified.clear();
		this.#modifiedGlobalModelRoles.clear();
		this.#modifiedPathMutations.clear();
		this.#modifiedGlobalModelRoleMutations.clear();
		this.#modifiedGlobalRoleEfforts.clear();
		this.#pairedGlobalRoleMutations.clear();
		this.#modifiedGlobalRoleEffortMutations.clear();

		try {
			await this.#withSettingsWriteLock(configPath, async writePath => {
				// Re-read to preserve external changes. If this instance moved a
				// malformed file aside, recover from its last in-memory state
				// rather than recreating the config from only the pending path.
				const target = await this.#settingsWriteTarget(configPath, writePath, this.#globalTomlPath);
				const { loaded } = target;
				const migrationMutations =
					target.tomlSource !== undefined || loaded.generation.kind === "missing"
						? []
						: loaded.settings !== null && loaded.generation.kind === "content"
							? yamlMigrationMutations(loaded.generation.source, loaded.settings)
							: null;
				const canPatchLoadedDocument = !this.#quarantinedYamlTargets.has(configPath) && migrationMutations !== null;
				const current =
					loaded.settings ?? (this.#quarantinedYamlTargets.has(configPath) ? structuredClone(this.#global) : {});
				let shouldWrite = false;
				const writtenPaths: (readonly string[])[] = [];

				const blockedFallbackPaths = new Set<string>();
				for (const role of pairedFallbacks) {
					const paths = [cfgRetryFallbackChains, cfgFallbackEffortSelections].map(setting => [
						...setting.segments,
						role,
					]);
					if (
						paths.some(
							segments =>
								(target.tomlSource !== undefined &&
									!Bun.deepEquals(
										getByPath(current, segments),
										modifiedPathMutations.get(JSON.stringify(segments))?.baseValue,
									)) ||
								!pendingChangeApplies(
									modifiedPathMutations.get(JSON.stringify(segments)),
									segments,
									current,
									loaded.generation,
									[],
								),
						)
					) {
						for (const segments of paths) blockedFallbackPaths.add(JSON.stringify(segments));
					}
				}
				// Apply pending changes unless a newer file generation also
				// changed that setting. Disjoint external edits still merge.
				for (const [modKey, segments] of modifiedPaths) {
					const mutation = modifiedPathMutations.get(modKey);
					if (
						!target.sourceMatches ||
						blockedFallbackPaths.has(modKey) ||
						(receipts.has(modKey) && !Bun.deepEquals(getByPath(current, segments), mutation?.baseValue)) ||
						(target.tomlSource !== undefined &&
							!Bun.deepEquals(getByPath(current, segments), mutation?.baseValue)) ||
						!pendingChangeApplies(mutation, segments, current, loaded.generation, writtenPaths)
					) {
						logger.warn("Settings: skipped stale change after external config edit", {
							path: configPath,
							setting: segments.join("."),
						});
						this.#conflictReceipt(receipts, "global", segments);
						continue;
					}
					const value = pathValuesAtStart.get(modKey);
					if (value === undefined) deleteByPath(current, segments);
					else setByPath(current, segments, value);
					writtenPaths.push(segments);
					shouldWrite = true;
				}

				// Merge only the model roles captured by this save. Then retain
				// any role changed while the async read/lock was pending before
				// replacing #global, so the follow-up save still sees its value.
				const latestGlobalRoles = this.#modelRolesFromLayer(this.#global);
				const rolesToPreserve = new Set(this.#modifiedGlobalModelRoles);
				for (const role in globalRolesAtStart) {
					if (globalRolesAtStart[role] !== latestGlobalRoles[role]) {
						rolesToPreserve.add(role);
					}
				}
				for (const role in latestGlobalRoles) {
					if (globalRolesAtStart[role] !== latestGlobalRoles[role]) {
						rolesToPreserve.add(role);
					}
				}
				const currentRoles = getByPath(current, ["modelRoles"]);
				const currentRoleValues: Record<string, unknown> = isRecord(currentRoles) ? currentRoles : {};
				const currentEfforts = getByPath(current, cfgRoleEffortSelections.segments);
				const currentEffortValues: Record<string, unknown> = isRecord(currentEfforts) ? currentEfforts : {};
				const canApplyMutation = (
					mutation: PendingYamlMutation | undefined,
					value: unknown,
					segments: readonly string[],
				): boolean =>
					target.sourceMatches &&
					(target.tomlSource === undefined || Bun.deepEquals(value, mutation?.baseValue)) &&
					mutation !== undefined &&
					mutation.generation.kind !== "unreadable" &&
					(receipts.has(JSON.stringify(segments))
						? Bun.deepEquals(value, mutation.baseValue)
						: yamlGenerationsMatch(mutation.generation, loaded.generation) ||
							Bun.deepEquals(value, mutation.baseValue));
				const pairCanApply = (role: string): boolean =>
					!pairedRoles.has(role) ||
					(canApplyMutation(modifiedModelRoleMutations.get(role), currentRoleValues[role], ["modelRoles", role]) &&
						canApplyMutation(modifiedRoleEffortMutations.get(role), currentEffortValues[role], [
							"roleEffortSelections",
							role,
						]));
				const rolesToApply = modifiedModelRoles.filter(role => {
					if (
						pairCanApply(role) &&
						canApplyMutation(modifiedModelRoleMutations.get(role), currentRoleValues[role], ["modelRoles", role])
					) {
						return true;
					}
					logger.warn("Settings: skipped stale change after external config edit", {
						path: configPath,
						setting: `modelRoles.${role}`,
					});
					this.#conflictReceipt(receipts, "global", ["modelRoles", role]);
					return false;
				});
				const effortsToApply = modifiedRoleEfforts.filter(role => {
					if (
						pairCanApply(role) &&
						canApplyMutation(modifiedRoleEffortMutations.get(role), currentEffortValues[role], [
							"roleEffortSelections",
							role,
						])
					) {
						return true;
					}
					logger.warn("Settings: skipped stale change after external config edit", {
						path: configPath,
						setting: `roleEffortSelections.${role}`,
					});
					this.#conflictReceipt(receipts, "global", ["roleEffortSelections", role]);
					return false;
				});
				const latestEfforts = getByPath(this.#global, cfgRoleEffortSelections.segments);
				const latestEffortValues: Record<string, unknown> = isRecord(latestEfforts) ? latestEfforts : {};
				const effortsToPreserve = new Set(this.#modifiedGlobalRoleEfforts);
				for (const role of new Set([...Object.keys(effortValuesAtStart), ...Object.keys(latestEffortValues)])) {
					if (!settingValuesEqual(effortValuesAtStart[role], latestEffortValues[role]))
						effortsToPreserve.add(role);
				}
				if (rolesToApply.length > 0 || rolesToPreserve.size > 0) {
					const mergedRoles: Record<string, unknown> = { ...currentRoleValues };
					for (const role of rolesToApply) {
						if (Object.hasOwn(globalRolesAtStart, role)) {
							mergedRoles[role] = globalRolesAtStart[role];
						} else {
							delete mergedRoles[role];
						}
					}
					for (const role of rolesToPreserve) {
						if (Object.hasOwn(latestGlobalRoles, role)) {
							mergedRoles[role] = latestGlobalRoles[role];
						} else {
							delete mergedRoles[role];
						}
					}
					setByPath(current, ["modelRoles"], mergedRoles);
					shouldWrite = true;
				}

				if (effortsToApply.length > 0 || effortsToPreserve.size > 0) {
					const mergedEfforts: Record<string, unknown> = { ...currentEffortValues };
					for (const role of effortsToApply) {
						if (Object.hasOwn(effortValuesAtStart, role)) mergedEfforts[role] = effortValuesAtStart[role];
						else delete mergedEfforts[role];
					}
					for (const role of effortsToPreserve) {
						if (Object.hasOwn(latestEffortValues, role)) mergedEfforts[role] = latestEffortValues[role];
						else delete mergedEfforts[role];
					}
					setByPath(current, cfgRoleEffortSelections.segments, mergedEfforts);
					shouldWrite = true;
				}
				for (const [key, receipt] of receipts) {
					if (this.#globalInFlightReceipts.get(key) === receipt) this.#globalInFlightReceipts.delete(key);
				}
				if (shouldWrite) {
					const changedPaths = [
						...writtenPaths,
						...[...new Set([...rolesToApply, ...rolesToPreserve])].map(role => ["modelRoles", role]),
						...[...new Set([...effortsToApply, ...effortsToPreserve])].map(role => [
							"roleEffortSelections",
							role,
						]),
					];
					const mutations: YamlPathMutation[] = [...(migrationMutations ?? [])];
					for (const path of changedPaths) {
						const value = getByPath(current, path);
						mutations.push(
							value === undefined ? { path, operation: "delete" } : { path, operation: "set", value },
						);
					}
					const canPatchDocument = canPatchLoadedDocument;
					const source = loaded.generation.kind === "content" ? loaded.generation.source : "";
					await this.#writeSettingsTarget(target, current, canPatchDocument ? source : undefined, mutations);
				}
				this.#quarantinedYamlTargets.delete(configPath);
				// This write changed the file only at `writtenPaths`. A change staged after this save's snapshot at
				// an overlapping path (the same one, an entry of a record written whole, or the reverse) is dropped
				// once the file holds its live value; otherwise, unless an external edit already conflicts with it,
				// it is rebased onto the file just written, so the next save doesn't take this write for such an edit.
				let writtenGeneration: YamlGeneration | undefined;
				for (const [modKey, segments] of this.#modified) {
					const overlapping = writtenPaths.some(
						other => isPathPrefix(other, segments) || isPathPrefix(segments, other),
					);
					if (!overlapping) continue;
					const written = getByPath(current, segments);
					const mutation = this.#modifiedPathMutations.get(modKey);
					if (settingValuesEqual(getByPath(this.#global, segments), written)) {
						this.#modified.delete(modKey);
						this.#modifiedPathMutations.delete(modKey);
					} else if (pendingChangeApplies(mutation, segments, current, loaded.generation, writtenPaths)) {
						writtenGeneration ??= this.#readYamlGeneration(target.writePath);
						this.#modifiedPathMutations.set(modKey, {
							generation: writtenGeneration,
							baseValue: structuredClone(written),
						});
					}
				}
				// A newer paired edit can have one half absorbed by this write while
				// the other remains dirty. Keep the satisfied half as a no-op mutation
				// so the next save still validates both records against the same file.
				for (const role of this.#pairedGlobalFallbackMutations) {
					const paths = [cfgRetryFallbackChains, cfgFallbackEffortSelections].map(setting => [
						...setting.segments,
						role,
					]);
					if (paths.every(segments => !this.#modified.has(JSON.stringify(segments)))) {
						this.#pairedGlobalFallbackMutations.delete(role);
						continue;
					}
					for (const segments of paths) {
						const modKey = JSON.stringify(segments);
						if (this.#modified.has(modKey)) continue;
						writtenGeneration ??= this.#readYamlGeneration(target.writePath);
						this.#modified.set(modKey, segments);
						this.#modifiedPathMutations.set(modKey, {
							generation: writtenGeneration,
							baseValue: structuredClone(getByPath(current, segments)),
						});
					}
				}
				this.#globalToml = target.toml ?? {};
				this.#adoptSavedGlobal(current, configPath);
				// These pending roles were included in this write. Remove each
				// only if no newer local change arrived while the write was in flight.
				const globalRolesAfterWrite = this.#modelRolesFromLayer(this.#global);
				for (const role of rolesToPreserve) {
					if (latestGlobalRoles[role] === globalRolesAfterWrite[role]) {
						this.#modifiedGlobalModelRoles.delete(role);
						this.#modifiedGlobalModelRoleMutations.delete(role);
					}
				}
				const globalEffortsAfterWrite = getByPath(this.#global, cfgRoleEffortSelections.segments);
				const effortValuesAfterWrite: Record<string, unknown> = isRecord(globalEffortsAfterWrite)
					? globalEffortsAfterWrite
					: {};
				for (const role of effortsToPreserve) {
					if (!settingValuesEqual(latestEffortValues[role], effortValuesAfterWrite[role])) continue;
					this.#modifiedGlobalRoleEfforts.delete(role);
					this.#modifiedGlobalRoleEffortMutations.delete(role);
					this.#pairedGlobalRoleMutations.delete(role);
				}
			});
		} catch (error) {
			for (const [key, receipt] of receipts) {
				if (!this.#globalReceipts.has(key)) this.#globalReceipts.set(key, receipt);
			}
			logger.warn("Settings: save failed", { error: String(error) });
			// A quarantined file is now missing by our own action, not because
			// another writer superseded the mutation. Retry against that state.
			const retryGeneration = this.#quarantinedYamlTargets.has(configPath)
				? this.#readYamlGeneration(configPath)
				: undefined;
			for (const role of pairedFallbacks) this.#pairedGlobalFallbackMutations.add(role);
			// Re-add failed paths for retry, retaining any newer mutation's generation.
			for (const [p, segments] of modifiedPaths) {
				this.#modified.set(p, segments);
				if (!this.#modifiedPathMutations.has(p)) {
					const mutation = modifiedPathMutations.get(p) ?? {
						generation: { kind: "unreadable" },
						baseValue: undefined,
					};
					this.#modifiedPathMutations.set(
						p,
						retryGeneration ? { ...mutation, generation: retryGeneration } : mutation,
					);
				}
			}
			for (const role of modifiedModelRoles) {
				this.#modifiedGlobalModelRoles.add(role);
				if (!this.#modifiedGlobalModelRoleMutations.has(role)) {
					const mutation = modifiedModelRoleMutations.get(role) ?? {
						generation: { kind: "unreadable" },
						baseValue: undefined,
					};
					this.#modifiedGlobalModelRoleMutations.set(
						role,
						retryGeneration ? { ...mutation, generation: retryGeneration } : mutation,
					);
				}
			}
			for (const role of modifiedRoleEfforts) {
				this.#modifiedGlobalRoleEfforts.add(role);
				if (pairedRoles.has(role)) this.#pairedGlobalRoleMutations.add(role);
				if (!this.#modifiedGlobalRoleEffortMutations.has(role)) {
					const mutation = modifiedRoleEffortMutations.get(role) ?? {
						generation: { kind: "unreadable" },
						baseValue: undefined,
					};
					this.#modifiedGlobalRoleEffortMutations.set(
						role,
						retryGeneration ? { ...mutation, generation: retryGeneration } : mutation,
					);
				}
			}
			throw error;
		}
	}

	/**
	 * Adopts `saved` (config.yml as a save just wrote it) as the live global layer, first
	 * re-applying every global write still pending — made after that save's snapshot, since saves
	 * never overlap ({@link #chainSave}) — so a live value never regresses to its on-disk one. An
	 * invalid result keeps the live layer, which is last good and already holds the save's writes,
	 * like a keep-last-good reload; the file keeps the external edit for the user to fix.
	 * Notifies every setting whose effective value changed.
	 */
	#adoptSavedGlobal(saved: RawSettings, source: string): void {
		this.#applyPendingGlobalWrites(saved);
		this.#keepReadableValues(saved, this.#global, source);
		const overlay = this.#writableConfigOverlay(saved, source);
		const layers = { ...this.#ownLayers(), global: saved, configOverlay: overlay?.settings ?? this.#configOverlay };
		if (!this.#acceptsLayers(layers, source)) return;
		const previous = this.#snapshot();
		this.#global = saved;
		this.#configOverlay = layers.configOverlay;
		if (overlay) this.#overlayShellPathSource = overlay.shellPathSource;
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
	}

	/** Re-applies every global write still pending a save onto `target`, a global layer read from disk. */
	#applyPendingGlobalWrites(target: RawSettings): void {
		if (this.#modifiedGlobalModelRoles.size > 0) {
			const liveRoles = getByPath(this.#global, ["modelRoles"]);
			const targetRoles = getByPath(target, ["modelRoles"]);
			const roles: Record<string, unknown> = isRecord(targetRoles) ? targetRoles : {};
			for (const role of this.#modifiedGlobalModelRoles) {
				if (isRecord(liveRoles) && Object.hasOwn(liveRoles, role)) roles[role] = liveRoles[role];
				else delete roles[role];
			}
			setByPath(target, ["modelRoles"], roles);
		}
		if (this.#modifiedGlobalRoleEfforts.size > 0) {
			const liveEfforts = getByPath(this.#global, cfgRoleEffortSelections.segments);
			const targetEfforts = getByPath(target, cfgRoleEffortSelections.segments);
			const efforts: Record<string, unknown> = isRecord(targetEfforts) ? targetEfforts : {};
			for (const role of this.#modifiedGlobalRoleEfforts) {
				if (isRecord(liveEfforts) && Object.hasOwn(liveEfforts, role)) efforts[role] = liveEfforts[role];
				else delete efforts[role];
			}
			setByPath(target, cfgRoleEffortSelections.segments, efforts);
		}
		for (const segments of this.#modified.values()) {
			const value = getByPath(this.#global, segments);
			if (value === undefined) deleteByPath(target, segments);
			else setByPath(target, segments, value);
		}
	}

	/** Re-applies every project model role still pending a save onto `target`, a project layer read from disk. */
	#applyPendingProjectWrites(target: RawSettings): void {
		const liveRoles = getByPath(this.#project, ["modelRoles"]);
		for (const role of this.#modifiedProjectModelRoles) {
			setByPath(target, ["modelRoles", role], isRecord(liveRoles) ? liveRoles[role] : undefined);
		}
		const liveEfforts = getByPath(this.#project, ["roleEffortSelections"]);
		for (const role of this.#modifiedProjectRoleEfforts) {
			const segments = ["roleEffortSelections", role];
			const value = isRecord(liveEfforts) ? liveEfforts[role] : undefined;
			if (value === undefined) deleteByPath(target, segments);
			else setByPath(target, segments, value);
		}
		for (const segments of this.#modifiedProjectValues.values()) {
			const value = getByPath(this.#project, segments);
			if (value === undefined) deleteByPath(target, segments);
			else setByPath(target, segments, value);
		}
	}

	#queueProjectSave(): void {
		if (!this.#persist) return;

		clearTimeout(this.#projectSaveTimer);
		this.#projectSaveTimer = setTimeout(() => {
			this.#projectSaveTimer = undefined;
			const savePromise = this.#saveProjectNow();
			this.#projectSavePromise = savePromise;
			savePromise
				.catch(err => {
					logger.warn("Settings: background project save failed", { error: String(err) });
				})
				.finally(() => {
					if (this.#projectSavePromise === savePromise) {
						this.#projectSavePromise = undefined;
					}
				});
		}, 100);
	}

	async #saveProjectNow(): Promise<void> {
		if (
			this.#savesCancelled ||
			!this.#persist ||
			(this.#modifiedProjectModelRoles.size === 0 &&
				this.#modifiedProjectRoleEfforts.size === 0 &&
				this.#modifiedProjectValues.size === 0)
		)
			return;

		const projectConfigPath = path.join(getProjectAgentDir(this.#cwd), "config.yml");
		const modifiedModelRoles = [...this.#modifiedProjectModelRoles];
		const modifiedRoleEfforts = [...this.#modifiedProjectRoleEfforts];
		const modifiedValues = new Map(this.#modifiedProjectValues);
		const projectValues = structuredClone(this.#project);
		const pendingMutations = new Map(this.#modifiedProjectMutations);
		const pairedRoles = new Set(this.#pairedProjectRoleMutations);
		const receipts = new Map(this.#projectReceipts);
		for (const [key, receipt] of receipts) this.#projectInFlightReceipts.set(key, receipt);
		this.#projectReceipts.clear();
		this.#modifiedProjectMutations.clear();
		this.#pairedProjectRoleMutations.clear();
		this.#modifiedProjectValues.clear();
		this.#modifiedProjectRoleEfforts.clear();
		this.#modifiedProjectModelRoles.clear();

		try {
			await fs.promises.mkdir(path.dirname(projectConfigPath), { recursive: true });
			await this.#withSettingsWriteLock(projectConfigPath, async writePath => {
				const target = await this.#settingsWriteTarget(
					projectConfigPath,
					writePath,
					this.#projectTomlPath,
					this.#classifierContext(this.#global),
				);
				const { loaded } = target;
				const migrationMutations =
					target.tomlSource !== undefined || loaded.generation.kind === "missing"
						? []
						: loaded.settings !== null && loaded.generation.kind === "content"
							? yamlMigrationMutations(loaded.generation.source, loaded.settings)
							: null;
				const canPatchLoadedDocument =
					!this.#quarantinedYamlTargets.has(projectConfigPath) && migrationMutations !== null;
				const projectSettings =
					loaded.settings ??
					(this.#quarantinedYamlTargets.has(projectConfigPath) ? structuredClone(this.#projectFileSettings) : {});

				const applies = (segments: readonly string[]): boolean => {
					const pending = pendingMutations.get(JSON.stringify(segments));
					return (
						target.sourceMatches &&
						pending !== undefined &&
						Bun.deepEquals(getByPath(projectSettings, segments), pending.baseValue)
					);
				};
				const blockedRoles = new Set(
					[...pairedRoles].filter(
						role => !applies(["modelRoles", role]) || !applies(["roleEffortSelections", role]),
					),
				);
				const appliedPaths = new Set<string>();
				const accept = (segments: readonly string[], role?: string): boolean => {
					if ((role !== undefined && blockedRoles.has(role)) || !applies(segments)) {
						logger.warn("Settings: skipped stale project change after external config edit", {
							path: projectConfigPath,
							setting: segments.join("."),
						});
						this.#conflictReceipt(receipts, "project", segments);
						return false;
					}
					appliedPaths.add(JSON.stringify(segments));
					return true;
				};
				const projectRoles = getByPath(projectValues, ["modelRoles"]);
				const mutations: YamlPathMutation[] = [...(migrationMutations ?? [])];
				for (const role of modifiedModelRoles) {
					const path = ["modelRoles", role];
					if (!accept(path, role)) continue;
					const value = isRecord(projectRoles) ? projectRoles[role] : undefined;
					if (value === undefined) {
						deleteByPath(projectSettings, path);
						mutations.push({ path, operation: "delete" });
					} else {
						setByPath(projectSettings, path, value);
						mutations.push({ path, operation: "set", value });
					}
				}
				const roleEfforts = getByPath(projectValues, ["roleEffortSelections"]);
				for (const role of modifiedRoleEfforts) {
					const path = ["roleEffortSelections", role];
					if (!accept(path, role)) continue;
					const value = isRecord(roleEfforts) ? roleEfforts[role] : undefined;
					if (value === undefined) {
						deleteByPath(projectSettings, path);
						mutations.push({ path, operation: "delete" });
					} else {
						setByPath(projectSettings, path, value);
						mutations.push({ path, operation: "set", value });
					}
				}
				for (const segments of modifiedValues.values()) {
					const value = getByPath(projectValues, segments);
					const path = [...segments];
					if (!accept(path)) continue;
					if (value === undefined) {
						deleteByPath(projectSettings, path);
						mutations.push({ path, operation: "delete" });
					} else {
						setByPath(projectSettings, path, value);
						mutations.push({ path, operation: "set", value });
					}
				}

				const canPatchDocument = canPatchLoadedDocument;
				const source = loaded.generation.kind === "content" ? loaded.generation.source : "";
				for (const [key, receipt] of receipts) {
					if (this.#projectInFlightReceipts.get(key) === receipt) this.#projectInFlightReceipts.delete(key);
				}
				// A batch whose every change was refused leaves the file exactly as the outside writer left it.
				if (mutations.length > 0) {
					await this.#writeSettingsTarget(
						target,
						projectSettings,
						canPatchDocument ? source : undefined,
						mutations,
					);
				}
				this.#projectFileSettings = structuredClone(projectSettings);
				this.#projectToml = target.toml ?? {};
				for (const [key, pending] of this.#modifiedProjectMutations) {
					if (appliedPaths.has(key)) {
						this.#modifiedProjectMutations.set(key, {
							...pending,
							baseValue: structuredClone(getByPath(projectSettings, pending.segments)),
						});
					}
				}
				this.#quarantinedYamlTargets.delete(projectConfigPath);
			});
			invalidateCapabilityFsCache(projectConfigPath);
		} catch (error) {
			for (const role of modifiedModelRoles) {
				this.#modifiedProjectModelRoles.add(role);
			}
			for (const role of modifiedRoleEfforts) this.#modifiedProjectRoleEfforts.add(role);
			for (const [id, segments] of modifiedValues) this.#modifiedProjectValues.set(id, segments);
			for (const [key, pending] of pendingMutations) {
				if (!this.#modifiedProjectMutations.has(key)) this.#modifiedProjectMutations.set(key, pending);
			}
			for (const role of pairedRoles) this.#pairedProjectRoleMutations.add(role);
			for (const [key, receipt] of receipts) {
				if (!this.#projectReceipts.has(key)) this.#projectReceipts.set(key, receipt);
			}
			throw error;
		}

		const previous = this.#snapshot();
		const project = this.#resolveProjectRead(await this.#readProjectSettings(false), this.#ownLayers());
		this.#applyPendingProjectWrites(project.settings);
		this.#commitProjectRead(project);
		this.#project = project.settings;
		for (const role of modifiedModelRoles) {
			if (
				!this.#modifiedProjectModelRoles.has(role) &&
				this.#savedRuntimeModelRoleOverrides.has(role) &&
				Bun.deepEquals(
					getByPath(this.#overrides, ["modelRoles", role]),
					getByPath(projectValues, ["modelRoles", role]),
				)
			) {
				this.#updateRuntimeModelRoleOverride(role, this.getProjectModelRole(role));
			}
		}
		this.#rebuildMerged();
		this.#fireChangesSince(previous);
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Utilities
	// ─────────────────────────────────────────────────────────────────────────

	/** Re-merges after a change to this instance's own layers or scope, then tells {@link onLayersChange} observers. */
	#rebuildMerged(): void {
		this.#remerge();
		this.#layerGeneration++;
		if (this.#layerListeners.size === 0) return;
		for (const listener of Array.from(this.#layerListeners)) {
			try {
				listener();
			} catch (error) {
				logger.warn("Settings: layer-change listener failed", { error: String(error) });
			}
		}
	}

	/** Rebuilds the merged view from the own layers over the parent's current view. */
	#remerge(): void {
		this.#revision++;
		this.#fileScopeViews?.clear();
		if (this.#parent) this.#syncedParentRevision = this.#parent.revision;
		this.#merged = this.#mergeOverParent(this.#mergeOwnLayers(this.#ownLayers()));
	}

	#ownLayers(): OwnLayers {
		return {
			global: this.#global,
			project: this.#project,
			globalToml: this.#globalToml,
			projectToml: this.#projectToml,
			configOverlay: this.#configOverlay,
			overrides: this.#overrides,
			session: this.#session,
		};
	}

	/**
	 * `layers` (global, project, session model preset, `--config` overlay, runtime) merged in precedence
	 * order. The preset is `options.preset` when given (undefined for none), else the bound one;
	 * `operator` builds the grant view.
	 */
	#mergeOwnLayers(layers: OwnLayers, options: { preset?: SessionModelPreset; operator?: boolean } = {}): RawSettings {
		// TOML is folded into each mutable scope at read time, before setters run.
		const global = this.#withStartupDefaults(layers.global, this.#rejectedGlobalSettings);
		const project = this.#withStartupDefaults(projectLayerForMerge(layers.project), this.#rejectedProjectSettings);
		let merged = this.#deepMerge(global, project, { arrays: "layer" });
		const preset = "preset" in options ? options.preset : this.#sessionModelPreset;
		const presetValues = this.#sessionPresetValues(layers, preset, options.operator === true);
		if (presetValues) {
			// `merged` is a fresh object and the role record is rebuilt, never edited: the layers stay untouched.
			const configRoles = merged.modelRoles;
			merged.modelRoles = { ...(isRecord(configRoles) ? configRoles : {}), ...presetValues.modelRoles };
			if (cfgDefaultThinkingLevel.accepts(presetValues.defaultThinkingLevel)) {
				merged.defaultThinkingLevel = presetValues.defaultThinkingLevel;
			}
		}
		let classifier = this.#classifierContext(global, project);
		for (const [index, raw] of [layers.configOverlay, layers.session, layers.overrides].entries()) {
			const projected = this.#projectClassifierLayer(raw, classifier);
			classifier = extendClassifierContext(classifier, projected);
			merged = this.#deepMerge(merged, projected, { arrays: index === 0 ? "layer" : "replace" });
		}
		return withoutClassifierMarker(merged);
	}

	/**
	 * `own` merged over an overlay parent's current view (itself for a root instance). On a session
	 * preset (`onPreset`: whether one is bound, by default) the parent's view leaves out every inherited
	 * preset: this preset replaces the parent session's rather than merging over its roles.
	 */
	#mergeOverParent(own: RawSettings, onPreset = this.#sessionModelPreset !== undefined): RawSettings {
		if (!this.#parent) return own;
		return this.#deepMerge(onPreset ? this.#parent.#presetlessView(false) : this.#parent.#mergedView(), own);
	}

	/** Merged layers up the parent chain with no session preset applied; `operator` builds the grant view's. */
	#presetlessView(operator: boolean): RawSettings {
		const layers = operator ? { ...this.#ownLayers(), project: {} } : this.#ownLayers();
		const own = this.#mergeOwnLayers(layers, { preset: undefined, operator });
		return this.#parent ? this.#deepMerge(this.#parent.#presetlessView(operator), own) : own;
	}

	#classifierContext(...layers: readonly RawSettings[]): ClassifierContext {
		const parent = this.#parent;
		const lower = parent
			? parent.#classifierContext(
					parent.#global,
					parent.#project,
					parent.#configOverlay,
					parent.#session,
					parent.#overrides,
				)
			: {};
		return layers.reduce(
			(context, layer) =>
				(this.#configOverlaySources.get(layer) ?? [layer]).reduce(extendClassifierContext, context),
			lower,
		);
	}

	#projectClassifierLayer(raw: RawSettings, lower: ClassifierContext): RawSettings {
		const sources = this.#configOverlaySources.get(raw);
		if (sources) {
			let merged: RawSettings = {};
			for (const source of sources) {
				const projected = this.#projectClassifierLayer(source, lower);
				lower = extendClassifierContext(lower, projected);
				merged = this.#deepMerge(merged, projected, { arrays: "combine" });
			}
			return merged;
		}
		if (!hasLegacyClassifier(raw)) return raw;
		const projected = structuredClone(raw);
		this.#migrateLiveClassifierSettings(projected, lower);
		return projected;
	}

	#migrateClassifierPair(
		yaml: RawSettings,
		toml: RawSettings,
		lower: ClassifierContext = {},
		project = false,
	): RawSettings {
		const combined = overlayClassifierSettings(yaml, toml);
		if (!hasLegacyClassifier(yaml) && !hasLegacyClassifier(toml)) return combined;
		// YAML and TOML form one scope. Compute its selector before removing either physical key.
		const effective = extendClassifierContext(lower, project ? projectLayerForMerge(combined) : combined);
		if (hasLegacyClassifier(yaml)) this.#migrateLiveClassifierSettings(yaml, lower, effective);
		if (hasLegacyClassifier(toml)) this.#migrateLiveClassifierSettings(toml, lower, effective);
		return overlayClassifierSettings(yaml, toml);
	}

	#noticedClassifierModels = new Set<string>();
	#noticedClassifierListEntries = new Set<string>();

	#migrateLiveClassifierSettings(raw: RawSettings, lower: ClassifierContext, effective?: ClassifierContext): void {
		const dropped = new Set<string>();
		const inlined = new Set<string>();
		migrateLiveClassifierSettings(raw, effective ?? extendClassifierContext(lower, raw), dropped, inlined);
		this.#noticeDroppedClassifier(dropped);
		for (const entry of inlined) {
			if (this.#noticedClassifierListEntries.has(entry)) continue;
			this.#noticedClassifierListEntries.add(entry);
			this.#warnAtStartup(`Replaced a retired Classifier list entry: ${entry}`);
		}
	}

	#noticeDroppedClassifier(dropped: ReadonlySet<string>): void {
		const newlyDropped = [...dropped].filter(selector => !this.#noticedClassifierModels.has(selector));
		if (!newlyDropped.length) return;
		for (const selector of newlyDropped) this.#noticedClassifierModels.add(selector);
		this.#warnAtStartup(
			`Removed Classifier model settings (${newlyDropped.join(", ")}). Live narration now uses Judge. To use any of these models, assign them to Judge or its fallbacks in /roles.`,
		);
	}

	#warnAtStartup(message: string): void {
		this.#startupWarnings.push(message);
		logger.warn(message);
		for (const listener of this.#configWarningListeners) listener();
	}

	#checkStartupValues(
		layer: RawSettings,
		rejected: Map<AnySetting, unknown>,
		fileFor: (setting: AnySetting) => string | undefined,
		cwd = this.#cwd,
	): void {
		for (const setting of allSettings()) {
			const value = getByPath(layer, setting.segments);
			if (value === undefined || value === null) continue;
			const file = fileFor(setting);
			if (!file) continue;
			try {
				const { validateConfigured, validate, type } = setting.definition;
				(validateConfigured ?? validate)?.(configuredValue(layer, setting, cwd));
				if (!setting.accepts(value)) {
					const expected = setting.enumValues ? `one of ${setting.enumValues.join(", ")}` : `a ${type}`;
					throw new Error(`${setting.id}: expected ${expected}`);
				}
			} catch (error) {
				rejected.set(setting, value);
				const reason = error instanceof Error ? error.message : String(error);
				this.#warnAtStartup(
					`Settings: ${file}: ${reason.includes(setting.id) ? reason : `${setting.id}: ${reason}`}; using the default`,
				);
			}
		}
	}

	#withStartupDefaults(layer: RawSettings, rejected: ReadonlyMap<AnySetting, unknown>): RawSettings {
		if (!rejected.size) return layer;
		const defaults: RawSettings = {};
		for (const [setting, invalidValue] of rejected) {
			if (Bun.deepEquals(getByPath(layer, setting.segments), invalidValue)) {
				// An explicit unset masks lower layers and lets the registry supply
				// the default; deleting the key would expose a lower value instead.
				setByPath(defaults, setting.segments, null);
			}
		}
		return this.#deepMerge(layer, defaults);
	}

	/**
	 * Checks every value configured in `merged` (path-scoped entries resolved for `cwd`) against its
	 * definition: `validate` throws, unknown `items` warn. Defaults to the live layers.
	 */
	#validateAll(merged: RawSettings = this.#mergedView(), cwd: string = this.#cwd): void {
		for (const setting of allSettings()) {
			const raw = getByPath(merged, setting.segments);
			if (raw !== undefined && raw !== null) setting.checkRaw(raw);
			setting.checkConfigured(this, configuredValue(merged, setting, cwd));
		}
	}

	/**
	 * `overrides` deep-merged over `base`. Keys follow the higher layer's order, then base-only keys:
	 * record order is meaningful to some consumers (`retry.fallbackChains` is searched in order).
	 * `arrays` decides how an array setting declaring `merge` combines with the lower value:
	 *  - `"replace"` (default): the higher array replaces it, like every other value.
	 *  - `"combine"`: the setting's `merge` strategy applies over the lower array as found.
	 *  - `"layer"`: as `"combine"`, and a lower layer leaving the setting unset (or `null`) contributes its default.
	 * `prefix` is the dotted path of `base`/`overrides` within the settings tree.
	 */
	#deepMerge(
		base: RawSettings,
		overrides: RawSettings,
		options: { readonly arrays?: "replace" | "combine" | "layer"; readonly prefix?: string } = {},
	): RawSettings {
		const { arrays = "replace", prefix = "" } = options;
		const result: RawSettings = {};
		for (const key of Object.keys(overrides)) {
			const override = overrides[key];
			const baseVal = Object.hasOwn(base, key) ? base[key] : undefined;

			if (override === undefined) continue;
			const settingPath = prefix ? `${prefix}.${key}` : key;

			const isOverrideRecord = typeof override === "object" && override !== null && !Array.isArray(override);
			const isBaseRecord = typeof baseVal === "object" && baseVal !== null && !Array.isArray(baseVal);
			if (
				isOverrideRecord &&
				(isBaseRecord ||
					(arrays === "layer" && baseVal === undefined && Object.hasOwn(settingsGroupOnlyPrefixes(), settingPath)))
			) {
				// Effort selections are discriminated values: a project "fixed"
				// must replace global "auto", not inherit its allowed/selector fields.
				setOwn(
					result,
					key,
					"mode" in override &&
						(override.mode === "auto" || override.mode === "fixed" || override.mode === "inherit") &&
						isBaseRecord &&
						"mode" in baseVal
						? override
						: this.#deepMerge((isBaseRecord ? baseVal : {}) as RawSettings, override as RawSettings, {
								arrays,
								prefix: settingPath,
							}),
				);
			} else if (arrays !== "replace" && Array.isArray(override)) {
				const setting = lookupSetting(settingPath);
				const strategy = setting?.definition.type === "array" ? setting.definition.merge : undefined;
				const fallbackBase =
					arrays === "layer" &&
					(baseVal === undefined || baseVal === null) &&
					override.length > 0 &&
					setting?.definition.type === "array"
						? setting.default
						: undefined;
				// A scoped-only lower list stands for its entries plus the default; keep that once higher entries join it.
				const effectiveBase = Array.isArray(baseVal)
					? setting
						? [...baseVal, ...scopedListDefault(setting, baseVal)]
						: baseVal
					: fallbackBase;
				if (override.length > 0 && strategy === "prepend" && Array.isArray(effectiveBase)) {
					setOwn(result, key, [...override, ...effectiveBase]);
				} else if (override.length > 0 && strategy === "append" && Array.isArray(effectiveBase)) {
					setOwn(result, key, [...effectiveBase, ...override]);
				} else {
					setOwn(result, key, override);
				}
			} else {
				setOwn(result, key, override);
			}
		}
		for (const key of Object.keys(base)) if (!Object.hasOwn(result, key)) setOwn(result, key, base[key]);
		return result;
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Global Singleton
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Weak registry of every constructed instance except in-memory projections, so
 * `resetSettingsForTest` can disarm stray background saves on isolated
 * instances too and {@link findScopedSettings} can resolve a session by scope.
 * WeakRefs never retain instances; the set is cleared on every test reset.
 */
const liveSettingsInstances = new Set<WeakRef<Settings>>();

const activeSettingsScope = new AsyncLocalStorage<Settings>();

/**
 * Run extension-owned work with the settings instance of its active session.
 *
 * Legacy Pi extensions synchronously call `SettingsManager.create(ctx.cwd)`;
 * `cwd` alone cannot distinguish concurrent sessions that use different
 * settings for the same project. The async scope supplies that missing session
 * identity without process-global mutation.
 */
export function withActiveSettings<T>(instance: Settings | undefined, fn: () => T): T {
	return instance ? activeSettingsScope.run(instance, fn) : fn();
}

let globalInstance: Settings | null = null;
let globalInstancePromise: Promise<Settings> | null = null;
let boundSettingsInstance: Settings | null = null;
let boundSettingsMethods = new Map<PropertyKey, unknown>();
/** Releases the effects hold {@link Settings.installGlobalMirror} took for the current global mirror. */
let releaseGlobalMirrorEffects: (() => void) | undefined;

function clearBoundSettingsMethods(): void {
	boundSettingsInstance = null;
	boundSettingsMethods = new Map<PropertyKey, unknown>();
}

export function isSettingsInitialized(): boolean {
	return globalInstance !== null;
}

/**
 * Resolve the settings visible to a legacy Pi `SettingsManager.create()` call.
 *
 * An active extension session is authoritative because `cwd`/`agentDir` cannot
 * uniquely identify concurrent SDK sessions with per-session overrides. Outside
 * extension execution, the most recently constructed matching instance is the
 * best available scope; an unscoped lookup falls back to the global singleton.
 */
export function findScopedSettings(cwd?: string, agentDir?: string): Settings | undefined {
	const active = activeSettingsScope.getStore();
	if (active) return active;

	const wantCwd = cwd === undefined ? undefined : path.normalize(cwd);
	const wantAgentDir = agentDir === undefined ? undefined : path.normalize(agentDir);
	if (wantCwd === undefined && wantAgentDir === undefined) return globalInstance ?? undefined;

	let found: Settings | undefined;
	for (const ref of liveSettingsInstances) {
		const instance = ref.deref();
		if (
			instance &&
			(wantCwd === undefined || instance.getCwd() === wantCwd) &&
			(wantAgentDir === undefined || instance.getAgentDir() === wantAgentDir)
		) {
			found = instance;
		}
	}
	return found;
}

/**
 * Reset the global singleton for testing.
 * @internal
 */
export function resetSettingsForTest(): void {
	// Disarm every constructed instance's debounced saves — including isolated
	// (non-singleton) instances: an armed timer or chained in-flight save on a
	// dropped instance fires mid-way through the NEXT test and races its file
	// locks/spies (cross-file pollution).
	for (const ref of liveSettingsInstances) {
		ref.deref()?.cancelPendingSaves();
	}
	liveSettingsInstances.clear();
	globalInstance = null;
	globalInstancePromise = null;
	releaseGlobalMirrorEffects = undefined;
	clearBoundSettingsMethods();
	// Effect-owned process state (theme, redaction, request limits, …) returns to its defaults.
	resetRegistryForTest(Settings.isolated());
}

/**
 * Exposes the dangling-symlink target segment splitter for platform-specific
 * tests: the root-double-count and POSIX-backslash bugs only reproduce with an
 * explicit `path.win32` / `path.posix` engine, which cannot be forced from the
 * host OS otherwise.
 * @internal
 */
export const __physicalTargetSegmentsForTesting = physicalTargetSegments;

/**
 * The global settings singleton.
 * Must call `Settings.init()` before using.
 */
export const settings = new Proxy({} as Settings, {
	get(_target, prop) {
		if (!globalInstance) {
			throw new Error("Settings not initialized. Call Settings.init() first.");
		}
		if (boundSettingsInstance !== globalInstance) {
			clearBoundSettingsMethods();
			boundSettingsInstance = globalInstance;
		}
		const value = (globalInstance as unknown as Record<PropertyKey, unknown>)[prop];
		if (typeof value === "function") {
			const cached = boundSettingsMethods.get(prop);
			if (cached) return cached;
			const bound = value.bind(globalInstance);
			boundSettingsMethods.set(prop, bound);
			return bound;
		}
		return value;
	},
});

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════
