import { type } from "@oh-my-pi/omptype";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedThinkingLevels } from "@oh-my-pi/pi-catalog/model-thinking";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { TimeBasedCostShape } from "@oh-my-pi/pi-catalog/pricing";
import {
	MODEL_KINDS,
	type Model,
	type ModelCost,
	type ModelKind,
	type ModelPricingStatus,
	modelKind,
	type ThinkingConfig,
} from "@oh-my-pi/pi-catalog/types";
import { type AuthGatewayPriceDisposition, authGatewayPriceDisposition } from "./clients";

export const NATIVE_PROXY_PROVIDER_ID = "proxy";
export const AUTH_GATEWAY_CATALOG_VERSION = 1;

/** Safe catalog projection, never the server's Model object or credential roster. */
export interface AuthGatewayCatalogRow {
	/** Exact selector to submit to the gateway, not an upstream API model name. */
	id: string;
	object: "model";
	owned_by: string;
	model_id: string;
	api: string;
	kind?: ModelKind;
	display_name: string;
	context_length?: number;
	max_output_tokens?: number;
	input_modalities: Model["input"];
	supports_tools?: boolean;
	reasoning: boolean;
	thinking?: Pick<
		ThinkingConfig,
		"mode" | "efforts" | "defaultLevel" | "effortMap" | "requiresEffort" | "suppressWhenOff" | "unverified"
	> & { canDisable: boolean };
	/** USD per million tokens, using the same rate card as the server. */
	cost: ModelCost;
	pricing_status: ModelPricingStatus;
	/** Whether this rate card can enforce a USD cap; additive to `pricing_status`. */
	price_disposition?: AuthGatewayPriceDisposition;
}

/** Project what the host will resolve today; inferred unlisted ids do not enter this catalog. */
export function authGatewayCatalogRow(model: Model): AuthGatewayCatalogRow {
	const kind = modelKind(model);
	const thinking = model.reasoning ? model.thinking : undefined;
	return {
		id: `${model.provider}/${model.id}`,
		object: "model",
		owned_by: model.provider,
		model_id: model.id,
		api: model.api,
		kind: kind === "chat" ? undefined : kind,
		display_name: model.name,
		context_length: model.contextWindow ?? undefined,
		max_output_tokens: model.maxTokens ?? undefined,
		input_modalities: model.input,
		supports_tools: model.supportsTools,
		reasoning: model.reasoning,
		thinking: thinking && {
			mode: thinking.mode,
			efforts: thinking.efforts,
			defaultLevel: thinking.defaultLevel,
			effortMap: thinking.effortMap,
			requiresEffort: thinking.requiresEffort,
			suppressWhenOff: thinking.suppressWhenOff,
			unverified: thinking.unverified,
			canDisable: getSupportedThinkingLevels(model).includes("off"),
		},
		cost: model.cost,
		price_disposition: authGatewayPriceDisposition(model),
		pricing_status: getModelPricingStatus(model),
	};
}

const Nonempty = type("string > 0").narrow(value => value.trim() === value);
const EffortShape = type.enumerated(...THINKING_EFFORTS);
const TokenCost = type({ input: "number", output: "number", cacheRead: "number", cacheWrite: "number" });
const CatalogShape = type({
	object: "'list'",
	pi_catalog: type.enumerated(AUTH_GATEWAY_CATALOG_VERSION),
	data: type({
		id: Nonempty,
		object: "'model'",
		owned_by: Nonempty.narrow(value => !value.includes("/")),
		model_id: Nonempty,
		api: Nonempty,
		"kind?": type.enumerated(...MODEL_KINDS),
		display_name: "string > 0",
		"context_length?": "number.integer >= 0",
		"max_output_tokens?": "number.integer >= 0",
		input_modalities: "('text' | 'image')[]",
		"supports_tools?": "boolean",
		reasoning: "boolean",
		"thinking?": type({
			mode: "'effort' | 'budget' | 'google-level' | 'anthropic-adaptive' | 'anthropic-budget-effort'",
			efforts: EffortShape.array().atLeastLength(1),
			"defaultLevel?": EffortShape,
			"effortMap?": type({ "[string]": "string" }),
			"requiresEffort?": "boolean",
			"suppressWhenOff?": "boolean",
			"unverified?": "boolean",
			canDisable: "boolean",
		}),
		cost: TokenCost.and({
			"longContext?": TokenCost.and({ inputThreshold: "number > 0", "inputThresholdInclusive?": "boolean" }),
			"timeBased?": TimeBasedCostShape,
		}),
		pricing_status: "'fixed' | 'free' | 'included' | 'variable' | 'unknown'",
		"price_disposition?": "'priced' | 'free' | 'unknown'",
	}).array(),
});

/** Validate the same contract during key onboarding and every discovery refresh. */
export function parseAuthGatewayCatalog(payload: unknown): readonly AuthGatewayCatalogRow[] {
	if (!CatalogShape.allows(payload))
		throw new Error("Invalid NeoPi Proxy model catalogue or unsupported catalog version.");
	return payload.data;
}
