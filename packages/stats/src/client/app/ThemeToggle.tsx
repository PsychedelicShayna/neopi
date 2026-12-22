import { type LucideIcon, Monitor, Moon, Sun } from "lucide-react";
import type { ButtonHTMLAttributes } from "react";
import { useTranslation } from "../i18n";
import type { ThemePreference, ThemeStore } from "../theme-store";

const NEXT_PREFERENCE: Record<ThemePreference, ThemePreference> = {
	system: "light",
	light: "dark",
	dark: "system",
};

const PREFERENCE_ICON: Record<ThemePreference, LucideIcon> = {
	system: Monitor,
	light: Sun,
	dark: Moon,
};

const PREFERENCE_LABEL: Record<ThemePreference, string> = {
	system: "System theme",
	light: "Light theme",
	dark: "Dark theme",
};

/** Props for {@link ThemeToggle}; remaining button attributes style the host app's button. */
export interface ThemeToggleProps extends Omit<
	ButtonHTMLAttributes<HTMLButtonElement>,
	"type" | "onClick" | "aria-label" | "title"
> {
	store: ThemeStore;
	iconSize: number;
}

/** Cycles `store`'s preference system → light → dark; shared by the stats and collab shells. */
export function ThemeToggle({ store, iconSize, ...buttonProps }: ThemeToggleProps) {
	const tr = useTranslation();
	const { preference, setPreference } = store.useThemePreference();
	const Icon = PREFERENCE_ICON[preference];

	return (
		<button
			{...buttonProps}
			type="button"
			onClick={() => setPreference(NEXT_PREFERENCE[preference])}
			aria-label={`${tr(`theme.${preference}`, PREFERENCE_LABEL[preference])} (${tr("theme.switch", "click to switch")})`}
			title={`${tr(`theme.${preference}`, PREFERENCE_LABEL[preference])} — ${tr("theme.switch", "click to switch")}`}
		>
			<Icon size={iconSize} />
		</button>
	);
}
