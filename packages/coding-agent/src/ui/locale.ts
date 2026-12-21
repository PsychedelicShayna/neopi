import { signal } from "@oh-my-pi/pi-tui";
import { getLocale, type Locale, setLocale } from "@oh-my-pi/pi-utils/i18n";

/** A dependency for mounted presenters whose cached facts contain translated text. */
const locale = signal(getLocale());
export const displayLocale = () => locale();

export function setDisplayLocale(value: Locale): void {
	setLocale(value);
	locale.set(getLocale());
}
