import { expect, test } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { toolCall, toolCallText } from "../../helpers/tool-text";

function render(text: string, action = "diagnostics", expanded = false) {
	return createRoot(dispose => {
		try {
			const call = toolCall({
				name: "lsp",
				args: { action, file: "src/frame.rs" },
				result: { content: [{ type: "text", text }], details: { action } },
				expanded,
			});
			const view = call.view();
			const env = staticEnvironment(currentTheme());
			const body = resolveChildren(() => view?.body)().map(node => describeTree(node, env));
			return { tone: view?.tone, inline: view?.inline, meta: view?.head?.meta, body, classic: toolCallText(call) };
		} finally {
			dispose();
		}
	});
}
const unavailable = "[!] src/slow.cpp: no diagnostics report yet from clangd; query the file alone for a longer wait";
test("shows a server failure as an error row, never as no issues", () => {
	const v = render("[x] src/frame.rs: all language servers failed (rust-analyzer)");
	expect(v.tone).toBe("error");
	expect(v.inline).not.toBe(true);
	expect(v.meta).not.toContain("No issues");
	expect(v.body).toMatchObject([{ p: { role: "omp.tool.error" } }]);
});
test("shows a file whose server sent no report as unverified, never as no issues", () => {
	const v = render("[+] src/fast.cpp: no issues\n" + unavailable);
	expect(v.inline).not.toBe(true);
	expect(v.meta).toContain("1 unverified file");
	expect(v.meta).not.toContain("No issues");
	expect(v.body).toMatchObject([{ p: { role: "omp.tool.diagnostic" } }]);
});
test("shows a partial server failure as a warning, never as no issues", () => {
	const v = render("OK\n[!] src/frame.rs: some servers failed (rust-analyzer)");
	expect(v.tone).toBe("warning");
	expect(v.meta).not.toContain("No issues");
	expect(v.body).toMatchObject([{ p: { role: "omp.tool.diagnostic" } }]);
	const clean = render("OK");
	expect(clean.tone).toBeUndefined();
	expect(clean.meta).toEqual(["No issues"]);
});
test("parses grouped diagnostics into file:line:col rows and frames them", () => {
	const v = render(
		"2 error(s):\n# src/\n## frame.rs\n  12:5 [error] [rust-analyzer] cannot find type `Op` (E0412)\n  14:1 [error] bad",
	);
	expect(v.inline).not.toBe(true);
	expect(v.body).toHaveLength(2);
	expect(v.body[0]).toMatchObject({
		p: { role: "omp.tool.diagnostic" },
		c: [
			{ k: "icon" },
			{ k: "text", p: { spans: [{ t: "src/frame.rs:12:5" }] } },
			{ k: "badge", p: { text: "rust-analyzer" } },
			{ k: "text", p: { spans: [{ t: "cannot find type `Op` (E0412)" }] } },
		],
	});
});
test("lists a file whose server sent no report beside the diagnostics, never as no issues", () => {
	for (const expanded of [false, true]) {
		const first = expanded
			? "[+] src/fast.cpp: no issues"
			: "[x] src/bad.cpp: 1 error(s)\nsrc/bad.cpp:3:5 [error] [clangd] use of undeclared identifier 'x'";
		const { classic } = render(first + "\n" + unavailable, "diagnostics", expanded);
		expect(classic).toContain("1 unverified file");
		expect(classic).toContain("src/slow.cpp: no diagnostics report yet from clangd");
		expect(classic).not.toContain("No issues");
	}
});
test("previews each reference's source line, and lists one past the context limit by position", () => {
	const v = render(
		"Found 3 reference(s):\n  src/a.ts:3:7\n    3: const claims = validate(token);\n  src/a.ts:3:20\n    3: const claims = validate(token);\n  ... 1 additional reference(s) shown without context\n  src/a.ts:9:1",
		"references",
	);
	expect(v.body).toMatchObject([
		{
			c: [
				{},
				{
					k: "code",
					p: { text: "const claims = validate(token);", start: 3, marks: [{ line: 3, tone: "accent" }] },
				},
				{ k: "text", p: { spans: [{ t: "9:1" }] } },
			],
		},
	]);
});
