import { afterEach, describe, expect, it } from "bun:test";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { CompactionSummaryBlock, type CompactionSummary } from "../src/ui/transcript/messages/summaries";
import "../src/ui/styles/messages/summary";
let release: (() => void) | undefined;
afterEach(() => {
	release?.();
	release = undefined;
});
function divider(message: CompactionSummary) {
	const expanded = signal(false);
	const env = corpusEnvironment("dark");
	const node = createRoot(dispose => {
		release = dispose;
		return CompactionSummaryBlock({ message, expanded });
	});
	if (!isUiNode(node)) throw Error("missing divider");
	return {
		render: (width: number) => paintNode(env, node, width).rows,
		setExpanded: (value: boolean) => expanded.set(value),
	};
}
const SUMMARY = "Earlier the user fixed the login TTL bug.";

function makeComponent(images?: ImageContent[]) {
	return divider(createCompactionSummaryMessage(SUMMARY, 84000, new Date().toISOString(), { images }));
}

describe("CompactionSummaryBlock", () => {
	it("collapsed: a single full-width divider carrying the expand affordance", () => {
		const lines = makeComponent().render(80);
		expect(lines.length).toBe(3); // breathing room above and below the rule
		const rule = Bun.stripANSI(lines[1]);
		expect(rule).toContain("compacted");
		// The rule spans the full width and hides the summary body.
		expect(Bun.stringWidth(rule)).toBe(80);
		expect(rule).not.toContain(SUMMARY);
	});

	it("names the compaction method and the before → after amounts on the divider", () => {
		const component = divider(
			createCompactionSummaryMessage(SUMMARY, 256_000, new Date().toISOString(), {
				method: "remote",
				tokensAfter: 20_000,
			}),
		);
		const rule = Bun.stripANSI(component.render(80)[1]);
		expect(rule).toContain("remote-compacted");
		expect(rule).toContain("256K→20K");
	});

	it("labels a handoff-method compaction as handed-off", () => {
		const component = divider(
			createCompactionSummaryMessage(SUMMARY, 84_000, new Date().toISOString(), { method: "handoff" }),
		);
		const rule = Bun.stripANSI(component.render(80)[1]);
		expect(rule).toContain("handed-off");
		// No tokensAfter recorded → no amount badge.
		expect(rule).not.toContain("→");
	});

	it("does not render missing pre-compaction usage as a literal zero", () => {
		const component = divider(
			createCompactionSummaryMessage(SUMMARY, 0, new Date().toISOString(), {
				method: "handoff",
				tokensAfter: 48_573,
			}),
		);
		component.setExpanded(true);
		const text = Bun.stripANSI(component.render(80).join("\n"));
		expect(text).toContain("Compacted to 48,573 tokens");
		expect(text).not.toContain("Compacted from 0");
	});

	it("expanded: reveals the summary (and snapcompact frame count) below the divider", () => {
		const component = makeComponent([{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" }]);
		component.setExpanded(true);
		const text = Bun.stripANSI(component.render(80).join("\n"));
		expect(text).toContain("compacted");
		expect(text).toContain(SUMMARY);
		expect(text).toContain("tokens");
		expect(text).toContain("1 snapcompact frame attached");
	});

	it("degrades to a bare label when the viewport is too narrow for a framed rule", () => {
		const lines = makeComponent().render(10);
		expect(Bun.stripANSI(lines[1])).toContain("compacted");
	});

	it("honors the same-reference render cache and busts it on expansion toggle", () => {
		const component = makeComponent();
		const first = component.render(80);
		expect(component.render(80)).toBe(first);
		component.setExpanded(true);
		const expanded = component.render(80);
		expect(expanded).not.toBe(first);
		expect(component.render(80)).toBe(expanded);
	});
});
