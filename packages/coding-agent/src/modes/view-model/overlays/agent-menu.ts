import { t } from "@oh-my-pi/pi-utils/i18n";
import { uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { HookSelector } from "../../../ui/overlays/pickers/hook-selector";

export function agentMenu(actions: { shutdown(): void; restart?(): void; forceShutdown(): void; close(): boolean }) {
	const options = [
		{ label: t("overlays.agent_menu.detach_agent"), value: "detach" },
		{ label: t("overlays.agent_menu.reattach_agent"), value: "reattach" },
		{ label: t("overlays.agent_menu.shutdown_agent"), value: "shutdown" },
		...(actions.restart ? [{ label: t("overlays.agent_menu.restart_agent"), value: "restart" }] : []),
		{ label: t("overlays.agent_menu.force_shutdown"), value: "force" },
	];
	return HookSelector({
		title: t("overlays.agent_menu.menu_title", { uiProvenanceSuffix: uiProvenanceSuffix("features", "agent-menu") }),
		options,
		disabledIndices: [0, 1],
		initialIndex: 2,
		onCancel: actions.close,
		quitOnQ: true,
		onSelect(action) {
			if (!actions.close()) return;
			switch (action) {
				case "shutdown":
					actions.shutdown();
					break;
				case "restart":
					actions.restart?.();
					break;
				case "force":
					actions.forceShutdown();
					break;
			}
		},
	});
}
