import { type Database, type Statement } from "bun:sqlite";
import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import { isRecord, openSqliteDatabase } from "@oh-my-pi/pi-utils";
import { BoundedJsonReadError, readBoundedJson } from "@oh-my-pi/pi-utils/bounded-json";
import { fingerprintCredential } from "../auth/credential-binding";
import type { AuthStorage } from "../auth-storage";
import type { Api, Model } from "../types";

const PROBE_BODY_BYTES = 64 * 1024;
const MAX_PRESETS = 64;
const MAX_OBSERVATIONS = 256;
const OBSERVATION_TTL_MS = 5 * 60_000;

const PROBE_ENDPOINTS = ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/pi/stream"] as const;
type ProbeEndpoint = (typeof PROBE_ENDPOINTS)[number];
const PROBE_FIELDS: Record<string, true> = { endpoint: true, model: true, credentialId: true, payload: true };
const MODEL = /^[a-z\d][a-z\d._-]*\/[a-z\d][a-z\d._:/-]*$/i;
const NAME = /^[a-z\d][a-z\d._-]{0,63}$/i;
const FINGERPRINT = /^[a-f\d]{64}$/;

export interface AuthGatewayProbe {
	endpoint: ProbeEndpoint;
	model: string;
	credentialId: number;
	payload: Record<string, unknown>;
}

interface ProbePreset extends AuthGatewayProbe {
	name: string;
	fingerprint: string;
}

export class ProbeInputError extends Error {
	constructor(
		readonly status: number,
		readonly code: "invalid_request" | "unsupported_endpoint" | "secret_field",
	) {
		super(code);
	}
}

export async function readProbeBody(req: Request): Promise<Record<string, unknown>> {
	let value: unknown;
	try {
		value = await readBoundedJson(new Response(req.body, { headers: req.headers }), PROBE_BODY_BYTES);
	} catch (error) {
		throw new ProbeInputError(
			error instanceof BoundedJsonReadError && error.kind === "size" ? 413 : 400,
			"invalid_request",
		);
	}
	if (!isRecord(value)) throw new ProbeInputError(400, "invalid_request");
	return value;
}

export function readProbe(value: Record<string, unknown>): AuthGatewayProbe {
	const { endpoint, model, credentialId, payload } = value;
	if (
		Object.keys(value).some(field => !Object.hasOwn(PROBE_FIELDS, field)) ||
		typeof endpoint !== "string" ||
		typeof model !== "string" ||
		model.length > 200 ||
		!MODEL.test(model) ||
		typeof credentialId !== "number" ||
		!Number.isSafeInteger(credentialId) ||
		credentialId < 1 ||
		!isRecord(payload) ||
		Object.hasOwn(payload, "model") ||
		Object.hasOwn(payload, "modelId")
	)
		throw new ProbeInputError(400, "invalid_request");
	const supported = PROBE_ENDPOINTS.find(path => endpoint === path);
	if (!supported) throw new ProbeInputError(400, "unsupported_endpoint");
	return { endpoint: supported, model, credentialId, payload };
}

export function readProbeName(value: unknown): string {
	if (typeof value !== "string" || !NAME.test(value)) throw new ProbeInputError(400, "invalid_request");
	return value;
}

// Saved probes have no inherited messages, authentication, or provider replay artifacts.
// JSON schemas are free-form, but tool envelopes and options admit only local definitions.
const JsonObject = type({ "[string]": "unknown" });
const FunctionFields = {
	name: "string >= 1",
	"description?": "string",
	"parameters?": JsonObject,
	"strict?": "boolean",
} as const;
const ToolMode = type("'auto' | 'none' | 'required'");
const WrappedToolChoice = type({ "+": "reject", type: "'function'", function: { "+": "reject", name: "string >= 1" } });
const NamedToolChoice = type({ "+": "reject", type: "'tool' | 'function'", name: "string >= 1" });
const Text = type({ "+": "reject", type: "'text'", text: "string" });
const TextContent = type("string").or(Text.array());
const DialogMessage = type({ "+": "reject", role: "'user' | 'assistant'", content: TextContent });
const ResponsesMessage = type({
	"+": "reject",
	"type?": "'message'",
	role: "'user' | 'assistant' | 'system' | 'developer'",
	content: type("string").or(type({ "+": "reject", type: "'input_text' | 'output_text'", text: "string" }).array()),
});
const SavedPayload = {
	"/v1/chat/completions": type({
		"+": "reject",
		"stream?": "boolean",
		"stream_options?": { "+": "reject", "include_usage?": "boolean" },
		"max_tokens?": "number",
		"max_completion_tokens?": "number",
		"temperature?": "number",
		"top_p?": "number",
		"stop?": "string | string[] <= 4",
		"presence_penalty?": "number",
		"frequency_penalty?": "number",
		"parallel_tool_calls?": "boolean",
		"reasoning_effort?": "'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'",
		"service_tier?": "'auto' | 'default' | 'flex' | 'scale' | 'priority'",
		"tools?": type({ "+": "reject", type: "'function'", function: { "+": "reject", ...FunctionFields } }).array(),
		"tool_choice?": ToolMode.or(WrappedToolChoice).or(NamedToolChoice),
		messages: type({
			"+": "reject",
			role: "'user' | 'assistant' | 'system' | 'developer'",
			content: TextContent,
		}).array(),
	}),
	"/v1/messages": type({
		"+": "reject",
		"stream?": "boolean",
		max_tokens: "number",
		"system?": TextContent,
		"temperature?": "number",
		"top_p?": "number",
		"top_k?": "number",
		"stop_sequences?": "string[]",
		"thinking?": { "+": "reject", type: "'enabled' | 'disabled' | 'adaptive'", "budget_tokens?": "number" },
		"output_config?": { "+": "reject", "effort?": "'low' | 'medium' | 'high' | 'xhigh' | 'max'" },
		"tools?": type({
			"+": "reject",
			name: "string >= 1",
			"description?": "string",
			input_schema: JsonObject,
		}).array(),
		"tool_choice?": type({
			"+": "reject",
			type: "'auto' | 'any' | 'none'",
			"disable_parallel_tool_use?": "boolean",
		}).or({ "+": "reject", type: "'tool'", name: "string >= 1", "disable_parallel_tool_use?": "boolean" }),
		messages: DialogMessage.array(),
	}),
	"/v1/responses": type({
		"+": "reject",
		"stream?": "boolean",
		"max_output_tokens?": "number | null",
		"instructions?": "string | null",
		"temperature?": "number | null",
		"top_p?": "number | null",
		"stop?": "string | string[] | null",
		"reasoning?": type({
			"+": "reject",
			"effort?": "string",
			"summary?": "'auto' | 'concise' | 'detailed' | 'none' | null",
		}).or("null"),
		"parallel_tool_calls?": "boolean",
		"service_tier?": "string",
		"presence_penalty?": "number",
		"frequency_penalty?": "number",
		"text?": JsonObject,
		"tools?": type({ "+": "reject", type: "'function'", ...FunctionFields }).array(),
		"tool_choice?": ToolMode.or(NamedToolChoice),
		input: type("string").or(ResponsesMessage.array()),
	}),
	"/v1/pi/stream": type({
		"+": "reject",
		"stream?": "boolean",
		context: type({
			"+": "reject",
			"systemPrompt?": "string[]",
			messages: type({ "+": "reject", role: "'user'", content: TextContent, timestamp: "number" }).array(),
			"tools?": type({
				"+": "reject",
				name: "string >= 1",
				description: "string",
				parameters: JsonObject,
				"strict?": "boolean",
			}).array(),
		}),
		"options?": type({
			"+": "reject",
			"maxTokens?": "number",
			"temperature?": "number",
			"topP?": "number",
			"topK?": "number",
			"stopSequences?": "string[]",
			"parallelToolCalls?": "boolean",
			"toolChoice?": ToolMode.or("'any'").or(NamedToolChoice).or(WrappedToolChoice),
		}),
	}),
} as const;

const PRIVATE_RECIPE_FIELD =
	/^(?:authorization|proxyauthorization|headers|apikey|xapikey|xgoogapikey|cookie|setcookie|bearer|credentials?|credentialid|token|accesstoken|refreshtoken|sessiontoken|password|clientsecret|secret|sessionid|sessionkey|cachekey|promptcachekey|previousresponseid|encryptedcontent|providerpayload|thinkingsignature)$/i;

function assertSavedPayload(probe: AuthGatewayProbe, assertText?: (value: string) => void): void {
	if (!SavedPayload[probe.endpoint].allows(probe.payload)) throw new ProbeInputError(400, "invalid_request");
	const visit = (value: unknown, depth: number): void => {
		if (depth > 48) throw new ProbeInputError(400, "invalid_request");
		if (typeof value === "string") assertText?.(value);
		else if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
		else if (isRecord(value)) {
			for (const [key, item] of Object.entries(value)) {
				if (PRIVATE_RECIPE_FIELD.test(key.replace(/[-_]/g, ""))) throw new ProbeInputError(400, "secret_field");
				if ((key === "$ref" || key === "$dynamicRef") && (typeof item !== "string" || !item.startsWith("#"))) {
					throw new ProbeInputError(400, "invalid_request");
				}
				assertText?.(key);
				visit(item, depth + 1);
			}
		} else if (typeof value === "number" && !Number.isFinite(value)) {
			throw new ProbeInputError(400, "invalid_request");
		}
	};
	visit(probe.payload, 0);
}

const BEARER_TEXT =
	/\bbearer\s+\S|\b(?:sk-(?:ant-|proj-|svcacct-)?|gh[pousr]_|github_pat_|eyJ[A-Za-z0-9_-]+\.)[A-Za-z0-9_-]{12,}/i;

export function assertPresetSafe(
	name: string,
	probe: AuthGatewayProbe,
	secrets: ReadonlySet<string>,
	isMemberToken: (value: string) => boolean,
): void {
	const variants = new Set<string>();
	const hexadecimal = new Set<string>();
	for (const secret of secrets) {
		if (!secret) continue;
		const bytes = Buffer.from(secret);
		variants.add(secret);
		variants.add(bytes.toString("base64"));
		variants.add(bytes.toString("base64").replace(/=+$/, ""));
		const url = bytes.toString("base64url");
		variants.add(url);
		variants.add(url.padEnd(Math.ceil(bytes.length / 3) * 4, "="));
		hexadecimal.add(bytes.toString("hex"));
	}
	const assertText = (value: string): void => {
		const decoded = value.replace(/(?:%[a-f\d]{2})+/gi, run =>
			Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"),
		);
		for (const text of value === decoded ? [value] : [value, decoded]) {
			if (BEARER_TEXT.test(text) || isMemberToken(text)) throw new ProbeInputError(400, "secret_field");
			for (const variant of variants) {
				if (text.includes(variant)) throw new ProbeInputError(400, "secret_field");
			}
			const lower = text.toLowerCase();
			for (const variant of hexadecimal) {
				if (lower.includes(variant)) throw new ProbeInputError(400, "secret_field");
			}
			for (const word of text.matchAll(/[\w-]{16,}/g)) {
				if (isMemberToken(word[0])) throw new ProbeInputError(400, "secret_field");
			}
			// Scoped bearers are stored only as digests; check common encodings at token boundaries.
			for (const match of text.matchAll(/[\w+/-]{16,}={0,2}/g)) {
				const token = match[0];
				if (
					isMemberToken(token) ||
					isMemberToken(Buffer.from(token, "base64").toString("utf8")) ||
					(/^(?:[a-f\d]{2})+$/i.test(token) && isMemberToken(Buffer.from(token, "hex").toString("utf8")))
				) {
					throw new ProbeInputError(400, "secret_field");
				}
			}
		}
	};
	assertText(name);
	assertText(probe.model);
	assertSavedPayload(probe, assertText);
}

/** A profile-local, bounded store. A recipe and its immutable row binding are one SQLite write. */
export class AuthGatewayProbePresets {
	readonly #db: Database;
	readonly #find: Statement<{ recipe: string; fingerprint: string }, [string, string]>;
	readonly #list: Statement<{ name: string; recipe: string }, [string]>;
	readonly #write: (name: string, model: string, recipe: string, fingerprint: string) => boolean;
	readonly #delete: Statement<unknown, [string, string]>;

	constructor(db: Database) {
		this.#db = db;
		db.run(`CREATE TABLE IF NOT EXISTS gateway_probe_presets (
			model TEXT NOT NULL, name TEXT NOT NULL, recipe TEXT NOT NULL, fingerprint TEXT NOT NULL,
			PRIMARY KEY (model, name)
		) STRICT`);
		this.#find = db.query("SELECT recipe, fingerprint FROM gateway_probe_presets WHERE model = ? AND name = ?");
		this.#list = db.query("SELECT name, recipe FROM gateway_probe_presets WHERE model = ? ORDER BY name");
		this.#delete = db.query("DELETE FROM gateway_probe_presets WHERE model = ? AND name = ?");
		const write = db.query(`INSERT INTO gateway_probe_presets VALUES (?1, ?2, ?3, ?4)
			ON CONFLICT (model, name) DO UPDATE SET recipe = excluded.recipe, fingerprint = excluded.fingerprint`);
		const count = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM gateway_probe_presets");
		this.#write = db.transaction((name, model, recipe, fingerprint) => {
			if (count.get()!.count >= MAX_PRESETS && !this.#find.get(model, name)) return false;
			write.run(model, name, recipe, fingerprint);
			return true;
		}).immediate;
	}

	static open(filePath: string): Promise<AuthGatewayProbePresets> {
		return openSqliteDatabase(filePath, async db => {
			await fs.chmod(filePath, 0o600);
			return new AuthGatewayProbePresets(db);
		});
	}

	close(): void {
		this.#db.close();
	}

	save(name: string, probe: AuthGatewayProbe, fingerprint: string): boolean {
		assertSavedPayload(probe);
		const recipe = JSON.stringify(probe);
		if (Buffer.byteLength(recipe) > PROBE_BODY_BYTES) throw new ProbeInputError(413, "invalid_request");
		return this.#write(name, probe.model, recipe, fingerprint);
	}

	list(model: string): Omit<ProbePreset, "fingerprint" | "payload">[] {
		return this.#list.all(model).map(({ name, recipe }) => {
			const { endpoint, credentialId } = readSavedRecipe(recipe);
			return { model, name, endpoint, credentialId };
		});
	}

	get(model: string, name: string): ProbePreset | undefined {
		const row = this.#find.get(model, name);
		if (!row) return undefined;
		const recipe = readSavedRecipe(row.recipe);
		if (recipe.model !== model || !FINGERPRINT.test(row.fingerprint)) throw new Error("Invalid saved probe");
		return { ...recipe, name, fingerprint: row.fingerprint };
	}

	delete(model: string, name: string): boolean {
		return this.#delete.run(model, name).changes !== 0;
	}
}

export function readProbeModel(value: unknown): string {
	if (typeof value !== "string" || value.length > 200 || !MODEL.test(value)) {
		throw new ProbeInputError(400, "invalid_request");
	}
	return value;
}

function readSavedRecipe(value: string): AuthGatewayProbe {
	if (Buffer.byteLength(value) > PROBE_BODY_BYTES) throw new Error("Invalid saved probe");
	const recipe: unknown = JSON.parse(value);
	if (!isRecord(recipe)) throw new Error("Invalid saved probe");
	const probe = readProbe(recipe);
	assertSavedPayload(probe);
	return probe;
}

type Stage =
	| "auth"
	| "ingress"
	| "model_resolution"
	| "credential_selection"
	| "upstream_request"
	| "upstream_response";
type ProbeCode =
	| ProbeInputError["code"]
	| "unauthorized"
	| "owner_required"
	| "model_not_found"
	| "unsupported_model"
	| "credential_unavailable"
	| "not_entitled"
	| "binding_changed"
	| "upstream_auth"
	| "credential_override"
	| "unsupported_adapter"
	| "upstream_rate_limit"
	| "upstream_error"
	| "no_response"
	| "upstream_refusal"
	| "aborted"
	| "internal_error";
type StageResult = { state: "ok" | "skipped" } | { state: "failed"; code: ProbeCode; status: number };
const STAGES: readonly Stage[] = [
	"auth",
	"ingress",
	"model_resolution",
	"credential_selection",
	"upstream_request",
	"upstream_response",
];

/** Never accepts response objects, headers, error text, prompt data or credential bytes. */
export class AuthGatewayProbeTrace {
	readonly #stages: Partial<Record<Stage, StageResult>> = {};
	readonly id: string;
	readonly endpoint: ProbeEndpoint | null;
	readonly credentialId: number | null;
	readonly expectedFingerprint?: string;
	model: { provider: string; id: string | null; listed: boolean } | null = null;
	binding: { fingerprint: string; expiresAt: number | null } | undefined;
	refreshed = false;
	attempts = 0;
	upstreamStatus: number | null = null;
	#lastAttemptStatus: number | null = null;
	#failedStage: Stage | null = null;
	#finished = false;

	constructor(id = crypto.randomUUID(), probe?: AuthGatewayProbe, expectedFingerprint?: string) {
		this.id = id;
		this.endpoint = probe?.endpoint ?? null;
		this.credentialId = probe?.credentialId ?? null;
		this.expectedFingerprint = expectedFingerprint;
	}

	ok(stage: Stage): void {
		this.#stages[stage] ??= { state: "ok" };
	}

	fail(stage: Stage, code: ProbeCode, status: number): void {
		if (this.#failedStage !== null) return;
		this.#failedStage = stage;
		this.#stages[stage] = { state: "failed", code, status };
	}

	selectModel(model: Model<Api>, listed: boolean): void {
		this.model = { provider: model.provider, id: listed ? model.id : null, listed };
		this.ok("model_resolution");
	}

	attempt(): void {
		if (this.#finished) return;
		this.attempts++;
		this.#lastAttemptStatus = null;
		this.ok("upstream_request");
	}

	receive(status: number): void {
		if (this.#finished) return;
		this.upstreamStatus = status;
		this.#lastAttemptStatus = status;
	}

	finish(httpStatus: number, refusal: boolean): void {
		if (this.#finished) return;
		this.#finished = true;
		if (this.#failedStage !== null) return;
		const upstream = this.#lastAttemptStatus;
		const status = upstream !== null && upstream >= 400 ? upstream : httpStatus;
		if (httpStatus === 499) {
			this.fail(
				upstream !== null
					? "upstream_response"
					: this.attempts > 0 || this.binding
						? "upstream_request"
						: "ingress",
				"aborted",
				499,
			);
		} else if (refusal) {
			this.fail("upstream_response", "upstream_refusal", status);
		} else if (httpStatus < 400 && upstream !== null && upstream < 400) {
			this.ok("upstream_response");
		} else if (upstream !== null) {
			this.fail(
				"upstream_response",
				status === 401 || status === 403
					? "upstream_auth"
					: status === 429
						? "upstream_rate_limit"
						: "upstream_error",
				status,
			);
		} else if (this.binding) {
			this.fail("upstream_request", "no_response", httpStatus >= 400 ? httpStatus : 502);
		} else {
			this.fail("ingress", httpStatus >= 500 ? "internal_error" : "invalid_request", httpStatus);
		}
	}

	result() {
		return {
			requestId: this.id,
			ok: this.#failedStage === null,
			failedStage: this.#failedStage,
			endpoint: this.endpoint,
			credentialId: this.credentialId,
			model: this.model,
			refreshed: this.refreshed,
			attempts: this.attempts,
			upstreamStatus: this.upstreamStatus,
			stages: STAGES.map(stage => ({ stage, ...(this.#stages[stage] ?? { state: "skipped" }) })),
		};
	}

	get terminalHttpStatus(): number | null {
		return this.#lastAttemptStatus;
	}
}

interface ProbeObservation {
	at: number;
	requestId: string;
	status: "working" | "rate_limited" | "rejected";
	model: AuthGatewayProbeTrace["model"];
}

/** Keep qualitative evidence only, and never carry it across a different row generation. */
export class AuthGatewayProbeObservations {
	readonly #rows = new Map<number, { fingerprint: string; expiresAt: number | null; observation: ProbeObservation }>();

	record(trace: AuthGatewayProbeTrace): void {
		const id = trace.credentialId;
		if (id === null || !trace.binding) return;
		const { ok, failedStage } = trace.result();
		const upstreamStatus = trace.terminalHttpStatus;
		const status = ok
			? "working"
			: failedStage !== "upstream_response"
				? undefined
				: upstreamStatus === 429
					? "rate_limited"
					: upstreamStatus === 401 || upstreamStatus === 403
						? "rejected"
						: undefined;
		if (!status) return;
		this.#rows.delete(id);
		this.#rows.set(id, {
			...trace.binding,
			observation: { status, at: Date.now(), requestId: trace.id, model: trace.model },
		});
		if (this.#rows.size > MAX_OBSERVATIONS) this.#rows.delete(this.#rows.keys().next().value!);
	}

	forRow(storage: AuthStorage, provider: string, id: number, expiresAt: number | null): ProbeObservation | null {
		const observed = this.#rows.get(id);
		if (!observed || Date.now() - observed.observation.at > OBSERVATION_TTL_MS || observed.expiresAt !== expiresAt)
			return null;
		const row = storage.credentials.list(provider).find(row => row.id === id);
		if (
			!row ||
			fingerprintCredential(row, row.credential.type === "api_key" ? row.credential.key : undefined) !==
				observed.fingerprint
		)
			return null;
		return observed.observation;
	}
}
