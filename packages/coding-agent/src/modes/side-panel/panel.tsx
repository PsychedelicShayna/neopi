/** @jsxImportSource @oh-my-pi/pi-tui */
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { SidePanelController } from "../controllers/side-panel-controller";

export function panelView(panel: SidePanelController, fullscreen: boolean) {
	const key = (event: KeyEvent) => panel.handleKey(event);
	const body = <canvas role="omp.sidebar" paint={width => panel.render(width)} onKey={key} />;
	return fullscreen ? (
		<overlay size="full" role="omp.app.screen" page={{}} onKey={key}>
			{body}
		</overlay>
	) : (
		body
	);
}
