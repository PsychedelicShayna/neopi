import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { applyMasks, compare } from "./compare";
import { assertEmptyCredentialStore, type Capture, runReference } from "./reference";
import { finalText, scenarios, type Scenario } from "./scenarios";

function checkOutcome(capture: Capture, scenario: Scenario) {
	expect(capture.fileAfter).toBe(scenario.fileAfter);
	expect(capture.requests.map(attempt => attempt.status)).toEqual(
		scenario.steps.map(step => ("status" in step ? step.status : 200)),
	);
	if (!scenario.results.length) {
		for (const attempt of capture.requests)
			expect(attempt.body.tools).toEqual(scenario.wire === "anthropic" ? [] : undefined);
	}
	const ends = capture.events.filter(row => row.type === "tool_execution_end");
	expect(ends).toHaveLength(scenario.results.length);
	for (const result of scenario.results) {
		const end = ends.find(row => row.toolCallId === result.id);
		expect(end, result.id).toBeDefined();
		expect(end?.isError === true).toBe(result.error);
		expect(JSON.stringify(end?.result)).toContain(result.contains);
		const messages = capture.requests.flatMap(attempt =>
			Array.isArray(attempt.body.messages) ? attempt.body.messages : [],
		);
		const resultMessage = messages.find(message => message.role === "tool" && message.tool_call_id === result.id);
		expect(JSON.stringify(resultMessage?.content), `model-facing result of ${result.id}`).toContain(result.contains);
	}
	if (scenario.name === "parallel-shared") {
		const reads = capture.events.filter(e => e.type === "host_uri_request" || e.type === "tool_execution_end");
		expect(reads.map(e => e.url ?? e.toolCallId)).toEqual([
			"fixture://first",
			"fixture://second",
			"call_first",
			"call_second",
		]);
	}
	if (scenario.name === "exclusive") {
		const edges = capture.events.filter(e => e.type === "tool_execution_end" || e.type === "tool_execution_start");
		expect(edges.map(e => [e.type, e.toolCallId])).toEqual(
			scenario.results.flatMap(r => [
				["tool_execution_start", r.id],
				["tool_execution_end", r.id],
			]),
		);
	}
	if (scenario.name === "http-retry") {
		expect(capture.events.filter(e => e.type === "turn_start")).toHaveLength(1);
		expect(capture.requests[1].body).toEqual(capture.requests[0].body);
	}
	expect(
		capture.events.some(
			row => row.type === "message_update" && JSON.stringify(row.assistantMessageEvent).includes(finalText),
		),
	).toBe(true);
	expect(capture.journal.some(row => row.type === "message" && JSON.stringify(row.message).includes(finalText))).toBe(
		true,
	);
}

describe("unmodified JS differential reference", () => {
	for (const scenario of scenarios)
		test(
			scenario.name,
			async () => {
				const reference = await runReference(scenario);
				checkOutcome(reference.capture, scenario);
				const repeat = await runReference(scenario);
				checkOutcome(repeat.capture, scenario);
				compare(reference, repeat);
				if (scenario.name === "plain") {
					// A change outside the explicit paths must still be rejected by the differential runner.
					repeat.capture.requests[0].body.model = "unexpected-model";
					expect(() => compare(reference, repeat)).toThrow(/capture differs at \/requests\/0\/body\/model/);
					expect(() =>
						applyMasks(repeat.capture, [{ paths: ["events.*.missingField"], rewrite: () => null }]),
					).toThrow(/stale mask/);
				}
			},
			100_000,
		);
});

test("refuses nonempty auth store without reading or logging the credential", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "neocore-empty-auth-"));
	try {
		using db = new Database(path.join(root, "agent.db"));
		db.exec("CREATE TABLE auth_credentials (id INTEGER); INSERT INTO auth_credentials VALUES (1)");
		await expect(assertEmptyCredentialStore(root)).rejects.toThrow("nonempty credential store in fixture");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
