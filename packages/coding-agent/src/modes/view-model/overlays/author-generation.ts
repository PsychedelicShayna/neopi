import type { Model } from "@oh-my-pi/pi-ai";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import type { ModelBrowserSource } from "./model-browser";

type AuthorOverride = { kind: "once"; selector: string; effort: ConfiguredThinkingLevel };

export type AuthorTarget = { kind: "role" } | AuthorOverride;
export type AuthorGenerationKind = "persona" | "live" | "personality" | "agent" | "advisor";

export interface AuthorRoute {
	selector: string;
	effort: ConfiguredThinkingLevel;
	model?: Model;
}

/** Success-only history for this operator session, never a generation default. */
export class AuthorOverrideMemory {
	readonly #last = new Map<AuthorGenerationKind, AuthorOverride>();

	get(kind: AuthorGenerationKind): AuthorOverride | undefined {
		return this.#last.get(kind);
	}

	remember(kind: AuthorGenerationKind, override: AuthorOverride): void {
		this.#last.set(kind, override);
	}
}

export interface AuthorGenerationDeps {
	browserSource: ModelBrowserSource;
	models: () => Model[];
	preview: (target: AuthorTarget) => AuthorRoute | undefined;
	formatSelector?: (model: Model) => string;
	memory: AuthorOverrideMemory;
	isCurrent?: () => boolean;
}

export interface AuthorGenerationRequest {
	target: AuthorTarget;
	references: readonly string[];
	description: string;
	signal: AbortSignal;
}

export interface AuthorReference {
	id: string;
	label: string;
	description?: string;
}
