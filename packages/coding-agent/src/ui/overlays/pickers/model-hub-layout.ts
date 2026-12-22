import type { TspPickerAction } from "@oh-my-pi/pi-wire";

/** Keep fact columns usable before allocating a preview. */
export function pickerPreviewFor(columns: number): "side" | "below" | "none" {
	return columns >= 150 ? "side" : columns >= 72 ? "below" : "none";
}

/** Drop whole optional buttons in priority order, never their keyboard handlers. */
export function fitPickerActions(actions: readonly TspPickerAction[], columns: number): readonly TspPickerAction[] {
	const cost = (action: TspPickerAction) => action.label.length + (action.keys?.join("").length ?? 0) + 4;
	const pinned = (action: TspPickerAction) =>
		action === actions[0] ||
		action.primary ||
		action.id === "close" ||
		action.keys?.includes("esc") ||
		action.keys?.includes("escape");
	let budget = columns - 4;
	for (const action of actions) if (pinned(action)) budget -= cost(action);
	return actions.filter(action => {
		if (pinned(action)) return true;
		const width = cost(action);
		if (width > budget) return false;
		budget -= width;
		return true;
	});
}
