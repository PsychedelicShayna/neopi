import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelBrowserSource } from "./model-browser";
import type { MixtureConfigScope, MixturesConfigDoc } from "./mixture-types";

export interface MixtureConfigDeps {
	getAvailableModels: () => Model[];
	browserSource: ModelBrowserSource;
	externalEditor?: (text: string) => Promise<string | null>;
	availableToolNames: readonly string[];
	activeName: () => string | undefined;
}

export interface MixtureConfigCallbacks {
	loadDoc: (scope: MixtureConfigScope) => Promise<MixturesConfigDoc>;
	/** Save only: do not change the running catalog. */
	save: (scope: MixtureConfigScope, doc: MixturesConfigDoc) => Promise<void>;
	/** Install the saved, discovered roster in this workspace. */
	apply: () => Promise<void>;
	activate: (scope: MixtureConfigScope, name: string) => Promise<void>;
	close: () => void;
	requestRender: () => void;
	notify: (message: string) => void;
	warn: (message: string) => void;
}
