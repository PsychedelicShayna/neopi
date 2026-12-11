import { describe, expect, it } from "bun:test";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	hasSpeechWords,
	LiveHandoffTranscript,
	renderDelegationEnvelope,
	resolveDelegationEnvelopeTemplate,
	envelopeTemplateProblems,
} from "../../src/live/handoff-transcript";
import defaultEnvelope from "../../src/live/prompts/delegation-envelope.md" with { type: "text" };
import { cfgLiveDelegationEnvelope } from "../../src/live/settings";
import { SessionManager } from "../../src/session/session-manager";

function exchange(): LiveHandoffTranscript {
	const transcript = new LiveHandoffTranscript();
	transcript.userFinal("Use A & B");
	transcript.delta("assistant", "I'll");
	transcript.assistantDone("I'll forward <it>.");
	transcript.userFinal("thanks");
	return transcript;
}

describe("delegation envelope", () => {
	it("renders the default envelope byte for byte, with XML-escaped values", () => {
		const { values } = exchange().snapshot("Use A & B");
		expect(renderDelegationEnvelope(defaultEnvelope, values)).toBe(
			"<realtime_delegation>\n  <input>Use A &amp; B</input>\n  <transcript_delta>user: Use A &amp; B\nassistant: I'll forward &lt;it&gt;.\nuser: thanks</transcript_delta>\n</realtime_delegation>",
		);
	});

	it("drops the delta section, not the markup around it, when nothing was heard", () => {
		const { values } = new LiveHandoffTranscript().snapshot("typed request");
		expect(renderDelegationEnvelope(defaultEnvelope, values)).toBe(
			"<realtime_delegation>\n  <input>typed request</input>\n</realtime_delegation>",
		);
	});

	it("places all four variables in a custom template, keeping its whitespace and Markdown verbatim", () => {
		const template =
			"The following is what the user said to the voice agent, who delegated it to you. It may contain words not meant for you.\n\n| field | value |\n|---|---|\n<input>{{input}}</input>\n<all>{{delta}}</all>\n<user>{{userdelta}}</user>\n<voice>{{agentdelta}}</voice>   \n";
		const { values } = exchange().snapshot("Use A & B");
		expect(renderDelegationEnvelope(template, values)).toBe(
			"The following is what the user said to the voice agent, who delegated it to you. It may contain words not meant for you.\n\n| field | value |\n|---|---|\n<input>Use A &amp; B</input>\n<all>user: Use A &amp; B\nassistant: I'll forward &lt;it&gt;.\nuser: thanks</all>\n<user>user: Use A &amp; B\nuser: thanks</user>\n<voice>assistant: I'll forward &lt;it&gt;.</voice>",
		);
	});

	it("skips an optional section when only one side spoke", () => {
		const transcript = new LiveHandoffTranscript();
		transcript.userFinal("fix it");
		const template = "<job>{{input}}</job>{{#if agentdelta}}<heard>{{agentdelta}}</heard>{{/if}}";
		expect(renderDelegationEnvelope(template, transcript.snapshot("fix it").values)).toBe("<job>fix it</job>");
	});

	it("falls back to the input-less delta when no words were claimed", () => {
		const transcript = new LiveHandoffTranscript();
		transcript.userFinal("hello");
		expect(transcript.snapshot("").values.input).toBe("user: hello");
	});

	it("takes the assistant's authoritative final even when it corrects the streamed text", () => {
		const transcript = new LiveHandoffTranscript();
		transcript.delta("assistant", "I will handle that step");
		transcript.assistantDone("I'll handle it.");
		expect(transcript.snapshot("x").values.agentdelta).toBe("assistant: I'll handle it.");
		const emptyFinal = new LiveHandoffTranscript();
		emptyFinal.delta("assistant", "streamed only");
		emptyFinal.assistantDone("");
		expect(emptyFinal.snapshot("x").values.agentdelta).toBe("assistant: streamed only");
	});

	it("falls back to the bundled envelope when a template cannot render", () => {
		const { values } = new LiveHandoffTranscript().snapshot("typed request");
		expect(renderDelegationEnvelope("{{#if input}}unclosed", values)).toBe(
			"<realtime_delegation>\n  <input>typed request</input>\n</realtime_delegation>",
		);
	});

	it("falls back to the bundled envelope for a misspelled variable instead of dropping the request", () => {
		const { values } = new LiveHandoffTranscript().snapshot("typed request");
		expect(envelopeTemplateProblems("<job>{{imput}}</job>").join()).toContain("imput");
		expect(envelopeTemplateProblems(defaultEnvelope)).toEqual([]);
		expect(renderDelegationEnvelope("<job>{{imput}}</job>", values)).toBe(
			"<realtime_delegation>\n  <input>typed request</input>\n</realtime_delegation>",
		);
		expect(() => cfgLiveDelegationEnvelope.definition.validate?.("<job>{{imput}}</job>")).toThrow("imput");
	});

	it.each([
		["a helper", "<job>{{lookup this 'input'}}</job>", "helper lookup"],
		["a non-if block", "{{#with input}}{{this}}{{/with}}<job>{{input}}</job>", "block {{#with}}"],
		["a condition that never outputs the request", "{{#if input}}ack{{/if}}", "no {{input}}"],
		["only the voice agent's lines", "<voice>{{agentdelta}}</voice>", "no {{input}}"],
		["the request only inside a section", "{{#if input}}<job>{{input}}</job>{{/if}}", "no {{input}}"],
		["only the delta", "<all>{{delta}}</all>", "no {{input}}"],
		["a value in an attribute", '<job q="{{input}}"/>', "{{input}} inside a tag"],
		["a value after a literal > in an attribute", '<job q="a>b {{input}}"/>', "{{input}} inside a tag"],
		["a section that opens a tag in one branch only", "<job>{{input}}</job>{{#if delta}}<x {{/if}}", "branches"],
	])("rejects %s", (_label, template, problem) => {
		expect(envelopeTemplateProblems(template).join()).toContain(problem);
		expect(() => cfgLiveDelegationEnvelope.definition.validate?.(template)).toThrow();
	});

	it("escapes only &, < and > so values read naturally in element text", () => {
		const transcript = new LiveHandoffTranscript();
		transcript.userFinal(`don't say "hi" & <go>`);
		const rendered = renderDelegationEnvelope(
			"<job>{{input}}</job>",
			transcript.snapshot(`don't say "hi" & <go>`).values,
		);
		expect(rendered).toBe(`<job>don't say "hi" &amp; &lt;go&gt;</job>`);
	});

	it.each([
		["malformed", (file: string) => fs.writeFile(file, "{{#if input}}unclosed")],
		["unreadable", (file: string) => fs.mkdir(file)],
	])("falls back to the bundled envelope for a %s prompt override", async (_label, plant) => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "live-envelope-"));
		try {
			const file = path.join(getProjectAgentDir(cwd), "builtin-prompts", "live", "delegation-envelope.md");
			await fs.mkdir(path.dirname(file), { recursive: true });
			await plant(file);
			expect(resolveDelegationEnvelopeTemplate(undefined, cwd)).toBe(defaultEnvelope);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("uses a configured template over the prompt asset, and the asset when the setting is blank", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "live-envelope-"));
		try {
			expect(resolveDelegationEnvelopeTemplate("<x>{{input}}</x>", cwd)).toBe("<x>{{input}}</x>");
			expect(resolveDelegationEnvelopeTemplate("   ", cwd)).toBe(defaultEnvelope);
			expect(resolveDelegationEnvelopeTemplate(undefined, cwd)).toBe(defaultEnvelope);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
});

describe("barge-in speech filter", () => {
	it.each([
		["No", true],
		["no.", true],
		["¿Qué?", true],
		["42", true],
		["[noise] wait", true],
		["[noise]", false],
		["[laugh] [noise]", false],
		["[la", false],
		["  ...  ", false],
		["", false],
	])("%p has words: %p", (text, expected) => {
		expect(hasSpeechWords(text)).toBe(expected);
	});
});

describe("sessions recorded with voice notes", () => {
	it("load, build context and resume without reviving the notes", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-voice-note-"));
		try {
			const file = path.join(dir, "session.jsonl");
			await fs.copyFile(path.join(import.meta.dir, "../fixtures/live-voice-note-session.jsonl"), file);
			const manager = await SessionManager.open(file, dir);
			const context = manager.buildSessionContext().messages;
			expect(context.map(message => (message.role === "custom" ? message.customType : message.role))).toEqual([
				"user",
				"live-delegation",
				"live-delegation",
				"live-delegation",
				"assistant",
			]);
			// The standalone note entry is history only; it never enters model context.
			expect(JSON.stringify(context)).not.toContain("Is the build still red?");
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "carry on" }], timestamp: 4 });
			await manager.flush();
			const resumed = await SessionManager.open(file, dir);
			const roles = resumed.buildSessionContext().messages.map(message => message.role);
			expect(roles.at(-1)).toBe("user");
			expect(roles).toHaveLength(6);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
