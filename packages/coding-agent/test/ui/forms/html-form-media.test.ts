import { createRoot, effect } from "@oh-my-pi/pi-tui";
import type { MediaState } from "../../../src/ui/forms/html-form/media";
import { expect, it, vi } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { parseHtmlForm } from "../../../src/tools/html-form/parse";
import { formMedia, HtmlFormDialog, HtmlFormModel } from "../../../src/ui/forms/html-form";
import { nativeShell } from "../../helpers/native-shell";
import { signal } from "@oh-my-pi/pi-tui";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Vt } from "../../../../tui/test/driver-output/vt";
import { figureWorkSettled } from "../../../src/ui/transcript/figures/svg";
async function loaded(states: () => ReadonlyMap<string, MediaState>) {
	const done = Promise.withResolvers<void>();
	const dispose = createRoot(dispose => {
		effect(() => {
			if ([...states().values()].every(s => s.kind !== "loading")) done.resolve();
		});
		return dispose;
	});
	try {
		await done.promise;
	} finally {
		dispose();
	}
}
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
it("loads data: URIs, files relative to cwd and sniffs the type; refuses non-images", async () => {
	using dir = TempDir.createSync("form-media-");
	await Bun.write(dir.path() + "/dot.png", Uint8Array.fromBase64(PNG_1PX));
	await Bun.write(dir.path() + "/notes.txt", "not a picture");
	const sources = [
		"dot.png",
		`data:image/png;base64,${PNG_1PX}`,
		"data:image/svg+xml;utf8,%3Csvg viewBox='0 0 4 2'%3E%3C/svg%3E",
		"notes.txt",
		"missing.png",
	];
	const form = parseHtmlForm(`<form>${sources.map(src => `<img src="${src}">`).join("")}<input name="answer"></form>`);
	const states = formMedia(form, dir.path());
	await loaded(states);
	const [dot, data, svg, invalid, missing] = [...states().values()];
	expect(dot).toMatchObject({ kind: "ready", mime: "image/png" });
	expect(data).toMatchObject({ kind: "ready", mime: "image/png" });
	expect(svg).toMatchObject({ kind: "ready", mime: "image/svg+xml" });
	if (svg?.kind !== "ready") throw Error();
	expect(new TextDecoder().decode(getBlob(svg.blob)!.bytes)).toStartWith(
		'<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"',
	);
	expect(invalid).toMatchObject({ kind: "failed", message: expect.stringContaining("not a PNG") });
	expect(missing).toMatchObject({ kind: "failed" });
});
it("natively: an inline svg is a vector image blob; an image that fails says so", async () => {
	using dir = TempDir.createSync("form-native-");
	await using ui = await nativeShell();
	const form = parseHtmlForm(
		`<form><svg viewBox="0 0 8 8"><rect width="8" height="8"/></svg><img src="nowhere.png" alt="old logo"><label><input type="checkbox" name="ok"> OK</label></form>`,
	);
	const model = new HtmlFormModel(form, { onSubmit: vi.fn(), onCancel: vi.fn() });
	const media = formMedia(form, dir.path());
	ui.shell.dock.slot("ask").set(() => HtmlFormDialog({ model, media }));
	await loaded(media);
	const doc = JSON.stringify(ui.surface().main.map(node => ui.tree(node.id)));
	expect(doc).toContain("▣ old logo — couldn't load");
	expect(doc.match(/"k":"image"/g)).toHaveLength(1);
	const id = String(ui.node("image").p.blob);
	expect(getBlob(id)?.mime).toBe("image/svg+xml");
	expect(new TextDecoder().decode(ui.blobs.get(id))).toContain("<rect");
});
const TALL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAoAAADICAAAAAD0eS/eAAAAIElEQVR42mNsYIABJoZR5ihzlDnKHGWOMkeZo8wBZAIAC30CEMb50JQAAAAASUVORK5CYII=";
const OK = '<label><input type="checkbox" name="ok"> OK</label>';
const two = (second = TALL_PNG) =>
	`<img src="data:image/png;base64,${TALL_PNG}" alt="first"><img src="data:image/png;base64,${second}" alt="second">${OK}`;
async function kittyForm(html: string, budget = 1, protocol: "kitty" | null = "kitty", placeholders = false) {
	const form = parseHtmlForm(`<form>${html}</form>`);
	const media = formMedia(form, ".", { cell: { w: 10, h: 10 } });
	await loaded(media);
	await figureWorkSettled();
	const model = new HtmlFormModel(form, { onSubmit: vi.fn(), onCancel: vi.fn() });
	const cellHeight = signal(10);
	const instance = signal(model);
	const open = signal(true),
		height = signal(30);
	let images!: TerminalImages;
	const term = createTestTerminal(
		() => ({ dock: () => (open() ? HtmlFormDialog({ model: instance(), media, terminalRows: height }) : null) }),
		{
			columns: 60,
			rows: 30,
			theme: currentTheme(),
			capabilities: {
				images: protocol,
				cell: {
					w: 10,
					get h() {
						return cellHeight();
					},
				},
			},
			images: caps =>
				(images = new TerminalImages({ capabilities: () => caps, budget, placeholders: () => placeholders })),
		},
	);
	const vt = new Vt({ columns: 60, rows: 30, images });
	const frame = async () => {
		term.render();
		await images.whenEncoded();
		term.render();
		vt.present({ viewport: term.rows(), cursor: null });
	};
	await frame();
	return {
		model,
		vt,
		media,
		images,
		frame,
		viewport: () => term.rows(),
		screen: () => vt.screen().join("\n"),
		ids: () => new Set(vt.term.graphicsPlacements().map(p => p.imageId)),
		async key(id: string) {
			model.key({ id, kind: "press", raw: "" });
			await frame();
		},
		async resize(rows: number, columns = 60) {
			vt.resize(columns, rows);
			await vt.settle();
			height.set(rows);
			term.resize(columns, rows);
			await frame();
		},
		async cell(h: number) {
			cellHeight.set(h);
			media.setCell({ w: 10, h });
			await figureWorkSettled();
			await frame();
		},
		async reopen() {
			instance.set(new HtmlFormModel(form, { onSubmit: vi.fn(), onCancel: vi.fn() }));
			await frame();
		},
		async close() {
			open.set(false);
			await frame();
		},
		[Symbol.dispose]() {
			term.dispose();
			vt.writer.stop();
			vt.term.dispose();
		},
	};
}
it("places a picture under its own id and deletes it when the form closes", async () => {
	using v = await kittyForm(`<img src="data:image/png;base64,${PNG_1PX}" alt="dot">${OK}`);
	expect(v.vt.writes.join("")).not.toContain("\x1b_Ga=T");
	expect(v.vt.term.graphicsPlacements()).toHaveLength(1);
	await v.close();
	expect(v.vt.term.graphicsPlacements()).toEqual([]);
});
it("sends a WebP picture's rows as PNG, the only format Kitty draws, and keeps the original natively", async () => {
	const webp = "UklGRhwAAABXRUJQVlA4TBAAAAAvAAAAAAcQ/e9//wMR0f8A";
	using v = await kittyForm(`<img src="data:image/webp;base64,${webp}" alt="dot">${OK}`);
	const sent = v.vt.writes.join("");
	expect(sent).toContain("f=100");
	expect(sent).toContain("iVBORw0KGgo");
	expect(sent).not.toContain("UklGR");
	await using ui = await nativeShell();
	const form = parseHtmlForm(`<form><img src="data:image/webp;base64,${webp}" alt="dot">${OK}</form>`);
	const model = new HtmlFormModel(form, { onSubmit: vi.fn(), onCancel: vi.fn() });
	ui.shell.dock.slot("ask").set(() => HtmlFormDialog({ model, media: v.media }));
	const image = [...v.media().values()][0];
	if (image?.kind !== "ready") throw Error();
	expect(ui.node("image").p.blob).toBe(image.blob);
	expect(getBlob(image.blob)?.mime).toBe("image/webp");
	expect(ui.blobs.get(image.blob)?.toBase64()).toBe(webp);
});
it("spends image slots only on pictures the body shows whole; ↑ scrolls up to the question's head", async () => {
	using v = await kittyForm(two());
	expect(v.model.active()).toBe(0);
	expect(v.model.row()).toBe(0);
	expect(v.screen()).toContain("│ │ ▣ first");
	expect(v.screen()).not.toContain("[Image");
	expect(v.ids().size).toBe(1);
	expect(v.vt.term.graphicsPlacements()).toHaveLength(10);
	await v.key("up");
	expect(v.model.active()).toBe(0);
	expect(v.screen()).toContain("▣ second");
	expect(v.screen()).not.toContain("[Image");
	expect(v.vt.term.graphicsPlacements()).toHaveLength(10);
});
it("scrolls past a picture the body would cut at its top while the focused row stays in view", async () => {
	using v = await kittyForm(
		two() + ["a", "b", "c", "d"].map(name => `<label>${name} <input type="text" name="${name}"></label>`).join(""),
	);
	expect(v.model.active()).toBe(0);
	expect(v.screen()).not.toContain("▣ first");
	expect(v.screen()).toContain("OK");
	expect(v.ids().size).toBe(1);
});
it("deletes a picture the budget evicted and sent again when the form closes", async () => {
	const second = await new Bun.Image(Uint8Array.fromBase64(TALL_PNG)).resize(11, 200).png().toBase64();
	using v = await kittyForm(two(second));
	const before = v.ids();
	expect(before.size).toBe(1);
	await v.key("up");
	expect(v.ids()).not.toEqual(before);
	await v.key("down");
	await v.key("up");
	expect(v.model.active()).toBe(0);
	expect(v.screen()).toContain("▣ second");
	expect(v.ids().size).toBe(1);
	expect(v.vt.writes.join("").match(/\x1b_Ga=t,/g)?.length).toBeGreaterThanOrEqual(4);
	await v.close();
	expect(v.vt.term.graphicsPlacements()).toEqual([]);
});
it("deletes every raster of a drawing redrawn while the form is open", async () => {
	using v = await kittyForm(`<svg viewBox="0 0 838 200"><rect width="838" height="200" fill="#f0f"/></svg>${OK}`);
	expect(v.ids().size).toBe(1);
	const before = v.ids();
	await v.cell(12);
	await figureWorkSettled();
	await v.frame();
	expect(v.ids().size).toBe(1);
	expect(v.ids()).not.toEqual(before);
	await v.resize(16);
	expect(v.ids().size).toBe(1);
	expect(v.vt.term.graphicsPlacements().length).toBeLessThanOrEqual(5);
	await v.close();
	expect(v.vt.term.graphicsPlacements()).toEqual([]);
});
it("restores one live picture on return to a cached width under a one-image budget", async () => {
	using v = await kittyForm(`<img src="data:image/png;base64,${TALL_PNG}" alt="one">${OK}`);
	for (const width of [50, 60, 50, 60]) {
		await v.resize(30, width);
		expect(v.screen()).not.toContain("[Image:");
		expect(v.vt.term.graphicsPlacements()).toHaveLength(10);
	}
});
it("reveals the focused answer before accepting Enter or Space after a picture peek", async () => {
	using v = await kittyForm(two());
	for (const key of ["enter", "space"]) {
		await v.key("up");
		expect(v.screen()).toContain("▣ second");
		await v.key(key);
		expect(v.screen()).toContain("OK");
		expect(v.model.data()).toEqual({});
		expect(v.model.active()).toBe(0);
	}
});
it.each([false, true])(
	"closing a form preserves the identical picture committed to history (placeholders: %s)",
	async placeholders => {
		using v = await kittyForm(
			`<img src="data:image/png;base64,${PNG_1PX}" alt="dot">${OK}`,
			3,
			"kitty",
			placeholders,
		);
		const image = [...v.media().values()][0];
		if (image?.kind !== "ready") throw Error();
		const formIds = v.ids();
		const history = createRoot(dispose => ({
			dispose,
			rows: v.images.rows(
				{ key: image.blob, data: PNG_1PX, mime: "image/png", widthPx: 1, heightPx: 1 },
				{ fallback: "dot" },
			).rows,
		}));
		try {
			v.images.settle();
			v.vt.present({ history: { id: 1, rows: history.rows }, viewport: v.viewport(), cursor: null });
			const historyIds = v.ids();
			expect(historyIds.size).toBe(2);
			for (const id of formIds) historyIds.delete(id);
			expect(historyIds.size).toBe(1);
			history.dispose();
			await v.close();
			expect(v.ids()).toEqual(historyIds);
		} finally {
			history.dispose();
		}
	},
);

it("shows both picture labels without clipped frames when the driver has no image protocol", async () => {
	using v = await kittyForm(two(), 1, null);
	expect(v.screen()).toContain("[Image: first");
	expect(v.screen()).toContain("[Image: second");
	expect(v.screen()).not.toContain("▣");
	expect(v.model.pictureViewport).toBeUndefined();
});

it("replaces the bands of the same PNG when only terminal cell height changes", async () => {
	using v = await kittyForm(`<img src="data:image/png;base64,${TALL_PNG}" alt="one">${OK}`);
	expect(v.vt.term.graphicsPlacements()).toHaveLength(10);
	await v.cell(40);
	expect(v.vt.term.graphicsPlacements()).toHaveLength(5);
	await v.cell(10);
	expect(v.vt.term.graphicsPlacements()).toHaveLength(10);
	await v.close();
	expect(v.vt.term.graphicsPlacements()).toEqual([]);
});

it("gives a reopened form its own placement for identical bytes in the same frame", async () => {
	using v = await kittyForm(`<img src="data:image/png;base64,${PNG_1PX}" alt="dot">${OK}`, 3);
	const before = v.ids();
	expect(before.size).toBe(1);
	await v.reopen();
	expect(v.ids().size).toBe(1);
	expect(v.ids()).not.toEqual(before);
	await v.close();
	expect(v.ids().size).toBe(0);
});
