import { beforeAll, describe, expect, it } from "bun:test";
import { type AgentMentionRosterEntry, createAgentMentionSource } from "@oh-my-pi/pi-coding-agent/irc/agent-mentions";
import type { AgentRecordLike } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import type { ObservableSession } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

function ref(id: string, overrides: Partial<AgentRecordLike> = {}): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
		...overrides,
	};
}

function slug(model: string): AgentRecordLike["history"] {
	return { resolvedModel: model };
}

/** A running agent whose current intent exists only in its observed progress. */
function observedIntent(id: string, intent: string): ObservableSession {
	return {
		id,
		kind: "subagent",
		label: id,
		status: "active",
		lastUpdate: 0,
		progressAt: 0,
		progress: { currentTool: "wait", currentToolIntent: intent, durationMs: 0 },
	} as unknown as ObservableSession;
}

const ANCHOR = { line: 0, col: 0 };

describe("agent mention source", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("offers ten agents until a query is typed, then every match by name or full slug", () => {
		const roster: AgentMentionRosterEntry[] = [];
		for (let i = 1; i <= 11; i++) {
			roster.push({ ref: ref(`Agent${i}`, { lastActivity: 100 - i, history: slug(`openai/gpt-${i}`) }) });
		}
		roster[10] = { ref: ref("Straggler", { lastActivity: 0, history: slug("anthropic/claude-rare-9") }) };
		const source = createAgentMentionSource({ roster: () => roster });
		source.capture();

		const unfiltered = source.rows(ANCHOR, "");
		expect(unfiltered).toHaveLength(10);
		expect(unfiltered.map(row => row.value)).not.toContain("@Straggler");

		expect(source.rows(ANCHOR, "anthropic/claude-rare").map(row => row.value)).toEqual(["@Straggler"]);
		expect(source.rows(ANCHOR, "Agent3").map(row => row.value)).toEqual(["@Agent3"]);
		expect(source.rows(ANCHOR, "gpt").length).toBe(10);
	});

	it("inserts only the name while the row shows slug and activity", () => {
		const source = createAgentMentionSource({
			roster: () => [
				{
					ref: ref("Scout", { status: "running", history: slug("openai/gpt-x") }),
					observed: observedIntent("Scout", "Waiting for review"),
				},
			],
		});
		source.capture();
		const [row] = source.rows(ANCHOR, "");
		expect(row?.value).toBe("@Scout");
		expect(Bun.stripANSI(row?.label ?? "")).toBe("@Scout");
		expect(row?.description).toContain("openai/gpt-x");
		expect(row?.description).toContain("Waiting for review");
		expect(row?.agentMention).toBe(true);
	});

	it("matches the activity captured at the @, not the live one", () => {
		const entry: AgentMentionRosterEntry = {
			ref: ref("Scout", { status: "running" }),
			observed: observedIntent("Scout", "Waiting for review"),
		};
		const source = createAgentMentionSource({ roster: () => [entry] });
		source.capture();
		expect(source.rows(ANCHOR, "waiting").map(row => row.value)).toEqual(["@Scout"]);

		entry.observed = observedIntent("Scout", "Editing parser");
		expect(source.rows(ANCHOR, "waiting").map(row => row.value)).toEqual(["@Scout"]);
		expect(source.rows(ANCHOR, "parser")).toEqual([]);
		expect(source.rows(ANCHOR, "")[0]?.description).toContain("Waiting for review");

		source.capture();
		expect(source.rows(ANCHOR, "waiting")).toEqual([]);
		expect(source.rows(ANCHOR, "parser").map(row => row.value)).toEqual(["@Scout"]);
	});

	it("captures on first sight for an @ that was never typed, and again for another @", () => {
		const roster: AgentMentionRosterEntry[] = [{ ref: ref("One") }];
		const source = createAgentMentionSource({ roster: () => roster });
		expect(source.rows(ANCHOR, "").map(row => row.value)).toEqual(["@One"]);
		roster.push({ ref: ref("Two") });
		expect(source.rows(ANCHOR, "").map(row => row.value)).toEqual(["@One"]);
		expect(
			source
				.rows({ line: 0, col: 7 }, "")
				.map(row => row.value)
				.sort(),
		).toEqual(["@One", "@Two"]);
		source.release();
		roster.length = 1;
		expect(source.rows({ line: 0, col: 7 }, "").map(row => row.value)).toEqual(["@One"]);
	});

	it("lists an advisor disabled, since it cannot receive IRC", () => {
		const source = createAgentMentionSource({
			roster: () => [{ ref: ref("Main/advisor:critic", { kind: "advisor" }) }, { ref: ref("Worker") }],
		});
		source.capture();
		const rows = source.rows(ANCHOR, "");
		const advisor = rows.find(row => row.value === "@Main/advisor:critic");
		expect(advisor?.disabled).toBe(true);
		expect(rows.find(row => row.value === "@Worker")?.disabled).toBeUndefined();
		expect(source.mentionable("Worker")).toBe(true);
		expect(source.mentionable("Main/advisor:critic")).toBe(false);
		expect(source.mentionable("Nobody")).toBe(false);
	});

	it("never offers an agent named all, which IRC would turn into a broadcast", () => {
		const source = createAgentMentionSource({ roster: () => [{ ref: ref("all") }] });
		source.capture();
		expect(source.rows(ANCHOR, "")[0]?.disabled).toBe(true);
		expect(source.mentionable("all")).toBe(false);
	});

	it("shows a live model's full provider/id slug when no serving selector is known", () => {
		const session = { model: { provider: "anthropic", id: "claude-opus-5-5" } } as AgentRecordLike["session"];
		const source = createAgentMentionSource({ roster: () => [{ ref: ref("Live", { session }) }] });
		source.capture();
		expect(source.rows(ANCHOR, "")[0]?.description).toContain("anthropic/claude-opus-5-5");
		expect(source.rows(ANCHOR, "anthropic/claude-opus").map(row => row.value)).toEqual(["@Live"]);
	});
});
