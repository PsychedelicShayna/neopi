import * as fs from "node:fs";
import * as path from "node:path";
import { OmpErrors, type Type } from "@oh-my-pi/omptype";
import { getAgentDir, isEnoent, isRecord, logger, stringifyYamlConfig } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { parseSettingsToml, patchSettingsToml, tomlSiblingPath } from "@oh-my-pi/pi-utils/settings-toml";
import { JSONC, YAML } from "bun";
import { writeFileAtomically, writeFileAtomicallySync } from "../utils/atomic-file";

/** Minimal subset of the AJV ConfigSchemaError shape this module actually relies on. */
interface ConfigSchemaError {
	instancePath: string;
	message: string | undefined;
}

/**
 * Module-private cache of JSON → YAML migrations this process already ran.
 * Prevents `ConfigFile.relocate()` / repeated `tryLoad()` calls from re-running
 * the migration over and over on the boot path.
 */
const migratedPaths = new Set<string>();

function migrationKey(jsonPath: string, ymlPath: string): string {
	return `${jsonPath}\u0000${ymlPath}`;
}

/**
 * Synchronous JSON → YAML migration kept for callers that still want the
 * eager path (settings init, tests that observe migration completion).
 * Idempotent — re-running is a no-op.
 */
function migrateJsonToYml(jsonPath: string, ymlPath: string) {
	const key = migrationKey(jsonPath, ymlPath);
	if (migratedPaths.has(key)) return;
	try {
		if (fs.existsSync(ymlPath)) {
			migratedPaths.add(key);
			return;
		}
		if (!fs.existsSync(jsonPath)) {
			migratedPaths.add(key);
			return;
		}

		const content = fs.readFileSync(jsonPath, "utf-8");
		const parsed = JSONC.parse(content);
		if (!parsed) {
			logger.warn("migrateJsonToYml: invalid json structure", { path: jsonPath });
			migratedPaths.add(key);
			return;
		}
		// The migrated config can carry inline API keys: publish it with
		// owner-only permissions and never leave a half-written file behind.
		writeFileAtomicallySync(ymlPath, stringifyYamlConfig(parsed));
		migratedPaths.add(key);
	} catch (error) {
		logger.warn("migrateJsonToYml: migration failed", { error: String(error) });
	}
}

export type ConfigSchemaSource =
	| { readonly kind: "eager"; readonly schema: Type }
	| { readonly kind: "deferred"; readonly resolve: () => Type };

/**
 * Rewrites the parsed file content before schema validation. A file may spell
 * something the schema cannot express (an enum value the schema does not know
 * yet), and a normalizer may drop it and report what it dropped so the file
 * still loads instead of failing the whole config.
 */
export type ConfigNormalizer = (value: unknown, report: (message: string) => void) => unknown;

export interface IConfigFile<T> {
	readonly id: string;
	readonly schema: Type;
	path?(): string;
	load(): T | null;
	invalidate?(): void;
}

export class ConfigError extends Error {
	readonly #message: string;
	constructor(
		public readonly id: string,
		public readonly schemaErrors: ConfigSchemaError[] | null | undefined,
		public readonly other?: { err: unknown; stage: string },
	) {
		let messages: string[] | undefined;
		let cause: Error | undefined;
		let klass: string;

		if (schemaErrors) {
			klass = "Schema";
			messages = schemaErrors.map(e => `${e.instancePath || "root"}: ${e.message}`);
		} else if (other) {
			klass = other.stage;
			if (other.err instanceof Error) {
				messages = [other.err.message];
				cause = other.err;
			} else {
				messages = [String(other.err)];
			}
		} else {
			klass = "Unknown";
		}

		const title = `Failed to load config file ${id}, ${klass} error:`;
		let message: string;
		switch (messages?.length ?? 0) {
			case 0:
				message = title.slice(0, -1);
				break;
			case 1:
				message = `${title} ${messages![0]}`;
				break;
			default:
				message = `${title}\n${messages!.map(m => `  - ${m}`).join("\n")}`;
		}

		super(message, { cause });
		this.name = "LoadError";
		this.#message = message;
	}

	override get message(): string {
		return this.#message;
	}

	override toString(): string {
		return this.message;
	}
}

export type LoadStatus = "ok" | "error" | "not-found";

export type LoadResult<T> =
	| { value?: null; error: ConfigError; status: "error" }
	| { value: T; warnings: readonly string[]; error?: undefined; status: "ok" }
	| { value?: null; error?: unknown; status: "not-found" };

/** Three-way merge: preserve disjoint disk edits, reject conflicting replacements. */
function mergeConfigEdit(current: unknown, expected: unknown, next: unknown, keyPath = "root"): unknown {
	if (Bun.deepEquals(expected, next)) return current;
	if (Bun.deepEquals(current, expected) || Bun.deepEquals(current, next)) return next;
	if (isRecord(current) && isRecord(next) && (expected === undefined || isRecord(expected))) {
		const merged = { ...current };
		for (const key of new Set([...Object.keys(expected ?? {}), ...Object.keys(next)])) {
			const value = mergeConfigEdit(current[key], expected?.[key], next[key], `${keyPath}.${key}`);
			if (value === undefined) delete merged[key];
			else Object.defineProperty(merged, key, { value, enumerable: true, writable: true, configurable: true });
		}
		return merged;
	}
	throw new Error(`Configuration changed on disk at ${keyPath}. Reopen the entry before saving.`);
}

export class ConfigFile<T> implements IConfigFile<T> {
	readonly #basePath: string;
	readonly #yamlFallbackPath: string | null;
	readonly #tomlPath: string | null;
	readonly #jsonMigrationPath: string | null;
	readonly #schemaSource: ConfigSchemaSource;
	#resolvedSchema?: Type;
	#cache?: LoadResult<T>;
	#auxValidate?: (value: T) => void;
	#normalize?: ConfigNormalizer;

	constructor(
		readonly id: string,
		schema: Type | ConfigSchemaSource,
		configPath: string = path.join(getAgentDir(), `${id}.yml`),
	) {
		this.#schemaSource = typeof schema === "function" ? { kind: "eager", schema } : schema;
		this.#basePath = configPath;
		if (configPath.endsWith(".yml")) {
			this.#yamlFallbackPath = `${configPath.slice(0, -4)}.yaml`;
			this.#jsonMigrationPath = `${configPath.slice(0, -4)}.json`;
		} else if (configPath.endsWith(".yaml")) {
			this.#yamlFallbackPath = null;
			this.#jsonMigrationPath = `${configPath.slice(0, -5)}.json`;
		} else if (configPath.endsWith(".json") || configPath.endsWith(".jsonc")) {
			this.#yamlFallbackPath = null;
			// JSON configs are still supported without migration.
			this.#jsonMigrationPath = null;
		} else {
			this.#yamlFallbackPath = null;
			throw new Error(`Invalid config file path: ${configPath}`);
		}
		this.#tomlPath = this.#jsonMigrationPath ? tomlSiblingPath(configPath) : null;
	}

	get schema(): Type {
		if (this.#schemaSource.kind === "eager") return this.#schemaSource.schema;
		if (!this.#resolvedSchema) this.#resolvedSchema = this.#schemaSource.resolve();
		return this.#resolvedSchema;
	}

	/**
	 * Run the JSON → YAML migration synchronously, if applicable. Idempotent.
	 * Sync callers (tests, settings init) hit this implicitly via {@link tryLoad}.
	 */
	#ensureMigrated(): void {
		if (!this.#jsonMigrationPath || this.#existingTomlPath()) return;
		if (this.#yamlFallbackPath && !fs.existsSync(this.#basePath) && fs.existsSync(this.#yamlFallbackPath)) {
			return;
		}
		migrateJsonToYml(this.#jsonMigrationPath, this.#basePath);
	}

	relocate(configPath?: string): ConfigFile<T> {
		if (!configPath || configPath === this.#basePath) return this;
		const result = new ConfigFile<T>(this.id, this.#schemaSource, configPath);
		result.#auxValidate = this.#auxValidate;
		result.#normalize = this.#normalize;
		result.#resolvedSchema = this.#resolvedSchema;
		result.#ensureMigrated();
		return result;
	}

	#existingTomlPath(): string | null {
		if (!this.#tomlPath) return null;
		try {
			return fs.lstatSync(this.#tomlPath, { throwIfNoEntry: false }) ? this.#tomlPath : null;
		} catch {
			// An inaccessible candidate is not known to be absent. Let the read report the error.
			return this.#tomlPath;
		}
	}

	#resolveReadPath(): string {
		const tomlPath = this.#existingTomlPath();
		if (tomlPath) return tomlPath;
		if (fs.existsSync(this.#basePath)) {
			return this.#basePath;
		}
		if (this.#yamlFallbackPath && fs.existsSync(this.#yamlFallbackPath)) {
			return this.#yamlFallbackPath;
		}
		return this.#basePath;
	}

	getMtimeMs(): number | null {
		try {
			return fs.statSync(this.#resolveReadPath()).mtimeMs;
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	withValidation(name: string, validate: (value: T) => void): this {
		const prev = this.#auxValidate;
		this.#auxValidate = (value: T) => {
			prev?.(value);
			try {
				validate(value);
			} catch (error) {
				throw new ConfigError(this.id, undefined, { err: error, stage: `Validate(${name})` });
			}
		};
		return this;
	}

	/**
	 * Normalize the parsed file before schema validation. The normalizer may
	 * rewrite the value — a file may spell something the schema cannot express
	 * — and report what it dropped, so the file still loads instead of failing
	 * the whole config. A successful {@link LoadResult} carries those findings.
	 * A failed parse carries none: the findings never leave the parse that
	 * produced them.
	 */
	withNormalization(name: string, normalize: ConfigNormalizer): this {
		const prev = this.#normalize;
		this.#normalize = (value: unknown, report: (message: string) => void) => {
			const normalized = prev ? prev(value, report) : value;
			try {
				return normalize(normalized, report);
			} catch (error) {
				throw new ConfigError(this.id, undefined, { err: error, stage: `Normalize(${name})` });
			}
		};
		return this;
	}

	createDefault(): T {
		const parsed = this.schema({});
		if (!(parsed instanceof Error)) return parsed as T;
		const fallback = this.schema(undefined);
		if (!(fallback instanceof Error)) return fallback as T;
		throw new ConfigError(this.id, undefined, {
			err: new Error("Schema produced no default value"),
			stage: "createDefault",
		});
	}

	#storeCache(result: LoadResult<T>): LoadResult<T> {
		this.#cache = result;
		return result;
	}

	#parseContent(content: string, readPath: string, preserveInput = false): LoadResult<T> {
		// Findings belong to this parse. They are attached only when it
		// succeeds and stored on the cached result, so a later reader of the
		// same load sees them. A file that reports `video` and then fails the
		// schema never publishes that `video` warning.
		const warnings: string[] = [];
		try {
			let parsed: unknown;
			if (readPath === this.#tomlPath) {
				parsed = parseSettingsToml(content, readPath);
			} else if (readPath.endsWith(".json") || readPath.endsWith(".jsonc")) {
				parsed = JSONC.parse(content.trim());
			} else if (readPath.endsWith(".yml") || readPath.endsWith(".yaml")) {
				parsed = YAML.parse(content.trim());
			} else {
				throw new Error(`Invalid config file path: ${readPath}`);
			}

			if (this.#normalize) {
				try {
					parsed = this.#normalize(parsed, message => warnings.push(message));
				} catch (error) {
					const wrapped =
						error instanceof ConfigError
							? error
							: new ConfigError(this.id, undefined, { err: error, stage: "Normalize" });
					return this.#storeCache({ error: wrapped, status: "error" });
				}
			}

			const checked = this.schema(parsed);
			if (checked instanceof OmpErrors) {
				const schemaErrors: ConfigSchemaError[] = checked.map(error => ({
					instancePath: error.path.length === 0 ? "root" : error.path.join("."),
					message: error.problem,
				}));
				const error = new ConfigError(this.id, schemaErrors);
				logger.warn("Failed to parse config file", { path: readPath, error });
				return { error, status: "error" };
			}
			const value = checked as T;
			try {
				this.#auxValidate?.(value);
			} catch (error) {
				const wrapped =
					error instanceof ConfigError
						? error
						: new ConfigError(this.id, undefined, { err: error, stage: "AuxValidate" });
				return { error: wrapped, status: "error" };
			}
			return preserveInput
				? { value: parsed as T, warnings, status: "ok" }
				: this.#storeCache({ value, warnings, status: "ok" });
		} catch (error) {
			logger.warn("Failed to parse config file", { path: readPath, error });
			return {
				error: new ConfigError(this.id, undefined, { err: error, stage: "Unexpected" }),
				status: "error",
			};
		}
	}

	#readContent(readPath: string): { content: string } | Exclude<LoadResult<T>, { status: "ok" }> {
		try {
			return { content: fs.readFileSync(readPath, "utf-8") };
		} catch (error) {
			if (readPath !== this.#tomlPath && isEnoent(error)) {
				return { status: "not-found" };
			}
			logger.warn("Failed to read config file", { path: readPath, error });
			return {
				error: new ConfigError(this.id, undefined, { err: error, stage: "Read" }),
				status: "error",
			};
		}
	}

	/** Editors request validated input, before schema morphs normalize or remove fields. */
	tryLoad(preserveInput = false): LoadResult<T> {
		if (!preserveInput && this.#cache) return this.#cache;
		this.#ensureMigrated();

		const readPath = this.#resolveReadPath();
		const source = this.#readContent(readPath);
		if (!("content" in source)) return this.#storeCache(source);
		const result = this.#parseContent(source.content, readPath, preserveInput);
		return preserveInput ? result : this.#storeCache(result);
	}

	load(): T | null {
		return this.tryLoad().value ?? null;
	}

	loadOrDefault(): T {
		return this.tryLoad().value ?? this.createDefault();
	}

	path(): string {
		return this.#resolveReadPath();
	}

	/** Validate and save under the same lock as Settings, preserving disjoint external edits. */
	async save(value: T, expected: T | null): Promise<void> {
		const filePath = this.path();
		await withFileLock(filePath, async () => {
			this.invalidate();
			if (this.path() !== filePath) {
				throw new Error("Configuration file changed on disk. Reopen the entry before saving.");
			}
			this.#ensureMigrated();
			const source = this.#readContent(filePath);
			const result = "content" in source ? this.#parseContent(source.content, filePath, true) : source;
			if (result.status === "error") throw result.error;
			const merged = mergeConfigEdit(result.value ?? null, expected, value) as T;
			const checked = this.schema(merged);
			if (checked instanceof OmpErrors)
				throw new ConfigError(
					this.id,
					checked.map(error => ({
						instancePath: error.path.join("."),
						message: error.problem,
					})),
				);
			this.#auxValidate?.(checked as T);
			let content: string;
			if (filePath === this.#tomlPath) {
				if (!("content" in source) || !isRecord(merged)) {
					throw new ConfigError(this.id, undefined, {
						err: new Error("Expected a TOML table"),
						stage: "Save",
					});
				}
				content = patchSettingsToml(source.content, merged);
			} else if (filePath.endsWith(".json") || filePath.endsWith(".jsonc")) {
				content = `${JSON.stringify(merged, null, 2)}\n`;
			} else {
				content = stringifyYamlConfig(merged);
			}
			if (this.path() !== filePath) {
				throw new Error("Configuration file changed on disk. Reopen the entry before saving.");
			}
			await writeFileAtomically(filePath, content);
			this.invalidate();
		});
	}

	invalidate() {
		this.#cache = undefined;
	}
}
