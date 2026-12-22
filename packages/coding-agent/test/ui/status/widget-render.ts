import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import type { StatusLineSegmentId } from "../../../src/config/status-line-schema";
import type { StatusLineSegmentOptions } from "../../../src/modes/view-model/status-line/types";
import type { StatusFacts } from "../../../src/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "../../../src/ui/status/segments";
import "../../../src/ui/styles/status";

const environment = corpusEnvironment("dark");
export const theme = environment.theme();
export interface WidgetContext extends Partial<StatusFacts> {
	options: StatusLineSegmentOptions;
}

function widget(id: StatusLineSegmentId, ctx: WidgetContext) {
	return segmentView(id, ctx as StatusFacts, effectiveStatusSettings({ segmentOptions: ctx.options }));
}

export function nativeWidget(id: StatusLineSegmentId, ctx: WidgetContext) {
	const segment = widget(id, ctx);
	return segment ? { spans: segment.spans } : null;
}

export function paintedWidget(id: StatusLineSegmentId, ctx: WidgetContext) {
	return createRoot(dispose => {
		try {
			const segment = widget(id, ctx);
			if (!segment) return { content: "", visible: false };
			const node = resolveChildren(jsx("seg", { role: "omp.status." + id, term: segment.look }))()[0]!;
			const rows = paintNode(environment, node, 180).rows;
			return { content: rows.join(""), visible: rows.length > 0 };
		} finally {
			dispose();
		}
	});
}
