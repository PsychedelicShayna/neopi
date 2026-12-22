import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { compactObservedError, ObservedModelFailures, observedRoute } from "../src/session/observed-model-failures";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const primary = { model: "provider/primary", endpoint: "endpoint-a", credential: "stored:1" };

test("only newer success on the same model, endpoint and credential clears the reason", () => {
	const store = new ObservedModelFailures(() => 10);
	store.settle(primary, { order: 1, at: 10, reason: "failure" });
	store.settle({ ...primary, model: "provider/fallback" }, { order: 2, at: 10 });
	store.settle({ ...primary, endpoint: "endpoint-b" }, { order: 3, at: 10 });
	store.settle({ ...primary, credential: "stored:2" }, { order: 4, at: 10 });
	expect(store.reasonFor(primary)).toBe("failure");
	store.settle(primary, { order: 5, at: 10 });
	store.settle(primary, { order: 1, at: 10, reason: "delayed failure" });
	expect(store.reasonFor(primary)).toBeUndefined();
});

test("observations expire without refreshing on read and memory is bounded", () => {
	let now = 10;
	const store = new ObservedModelFailures(() => now, 1);
	store.settle(primary, { order: 1, at: now, reason: "failure" });
	const sibling = { ...primary, credential: "stored:2" };
	store.settle(sibling, { order: 2, at: now, reason: "sibling" });
	expect(store.reasonFor(primary)).toBeUndefined();
	now += 24 * 60 * 60 * 1_000 - 1;
	expect(store.reasonFor(sibling)).toBe("sibling");
	now++;
	expect(store.reasonFor(sibling)).toBeUndefined();
});

test("rowless credential bindings are not inherited by fresh sessions", () => {
	const store = new ObservedModelFailures(() => 10);
	store.bind("session-a", "provider", "key:opaque", 10);
	expect(store.bindingFor("session-a", "provider")).toBe("key:opaque");
	expect(store.bindingFor("session-b", "provider")).toBeUndefined();
});

test("picker reads ignore evidence for header auth, removed credentials and rotated stored keys", () => {
	const model = buildModel({
		provider: "fixture-read",
		api: "openai-completions",
		id: "fixture",
		name: "Fixture",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 256,
	});
	const store = new ObservedModelFailures(() => 10);
	const route = observedRoute(model);
	const external = "key:opaque-a";
	store.bind("s", model.provider, external, 10);
	store.settle({ ...route, credential: external }, { order: 1, at: 10, reason: "failure" });
	const runtime = { complete: true, identities: ["runtime"] };
	expect(store.reasonForModel(model, "s", runtime, external)).toBe("failure");
	// Header auth now sends a different credential than the one the reason belongs to.
	expect(
		store.reasonForModel({ ...model, headers: { Authorization: "Bearer b" } }, "s", runtime, external),
	).toBeUndefined();
	// The external key was removed; an empty eligible list is not a keyless route.
	expect(store.reasonForModel(model, "s", { complete: true, identities: [] })).toBeUndefined();

	const rowA = "stored:7:key:a";
	store.settle({ ...route, credential: rowA }, { order: 2, at: 10, reason: "row failure" });
	const rows = { complete: true, identities: [7] };
	expect(store.reasonForModel(model, "s", rows, undefined, () => rowA)).toBe("row failure");
	// Same row, rotated env material: the old key's failure does not carry over.
	expect(store.reasonForModel(model, "s", rows, undefined, () => "stored:7:key:b")).toBeUndefined();
	// Unprovable material (command-backed row) shows nothing.
	expect(store.reasonForModel(model, "s", rows, undefined, () => undefined)).toBeUndefined();
});

test("unmapped provider errors redact credentials before compaction", () => {
	const reason = compactObservedError(
		"\u001b[31mDenied https://a:b@host/path?tenantTicket=opaque\nAuthorization: Basic dXNlcjpwYXNz",
		422,
	);
	expect(reason).toContain("Denied");
	expect(reason).toEndWith("(422)");
	for (const secret of ["a:b", "tenantTicket", "opaque", "dXNlcjpwYXNz", "\u001b", "\n"]) {
		expect(reason).not.toContain(secret);
	}
});

test("config-only observations follow the current literal key without executing commands", () => {
	const auth = createInMemoryAuthStorage();
	try {
		const model = buildModel({
			provider: "fixture-config-only",
			api: "openai-completions",
			id: "fixture",
			name: "Fixture",
			baseUrl: "http://127.0.0.1:1/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 256,
		});
		const store = new ObservedModelFailures(() => 10);
		const eligible = { complete: true, identities: ["config"] };
		auth.keys.setConfig(model.provider, "fixture-original-literal-key");
		const identity = auth.keys.configIdentity?.(model.provider, "session-a");
		expect(identity).toBeDefined();
		expect(identity).not.toContain("fixture-original-literal-key");
		store.bind("session-a", model.provider, identity!, 10);
		store.settle({ ...observedRoute(model), credential: identity! }, { order: 1, at: 10, reason: "failure" });
		expect(store.reasonForModel(model, "session-a", eligible, identity)).toBe("failure");
		auth.keys.setConfig(model.provider, "fixture-replacement-literal-key");
		expect(
			store.reasonForModel(model, "session-a", eligible, auth.keys.configIdentity?.(model.provider)),
		).toBeUndefined();
		auth.keys.setConfig(model.provider, "!exit 99");
		expect(auth.keys.configIdentity?.(model.provider)).toBeUndefined();
	} finally {
		auth.close();
	}
});
