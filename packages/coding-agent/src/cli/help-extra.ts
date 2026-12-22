import "@oh-my-pi/pi-utils/env";
import { APP_NAME } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { CONFIG_DIR_NAME } from "@oh-my-pi/pi-utils/dirs";
import { logger } from "@oh-my-pi/pi-utils";
import { setLocale, t, type TranslationValues } from "@oh-my-pi/pi-utils/i18n";
import { Settings } from "../config/settings";
import { BUILTIN_TOOL_HELP, type BuiltinToolHelp } from "../tools/builtin-names";
import { cfgLanguage } from "../modes/settings";

/** Load the configured language without initializing the interactive session or writing settings. */
export async function initializeCliLanguage(): Promise<void> {
	try {
		const settings = await Settings.loadReadOnly();
		setLocale(cfgLanguage.get(settings));
	} catch (error) {
		logger.warn("Could not load language for CLI; using English", { error: String(error) });
		setLocale("en");
	}
}

export function translateHelpHeading(key: string, fallback: string, values?: TranslationValues): string {
	const translated = t(key, values);
	return translated === key ? fallback : translated;
}

function renderBuiltinToolSummary(name: string, help: BuiltinToolHelp): string {
	const key = `cli.extraHelp.tool.${name}`;
	const summary = translateHelpHeading(key, help.summary);
	if (help.defaultState !== "detected") return summary;
	const condition = translateHelpHeading(`${key}.detectedWhen`, help.detectedWhen);
	return t("cli.extraHelp.toolDetected", { summary, condition });
}

/** Lists tools in `BUILTIN_TOOL_HELP` entry order, which ranks them by how often they are used. */
function renderBuiltinTools(group: "default" | "optional"): string {
	return Object.entries(BUILTIN_TOOL_HELP)
		.filter(([, help]) => (help.defaultState === "off") === (group === "optional"))
		.map(([name, help]) => `  ${name.padEnd(14)}- ${renderBuiltinToolSummary(name, help)}`)
		.join("\n");
}

export function getExtraHelpText(): string {
	return `${chalk.bold(t("cli.extraHelp.proxyHeading"))}
  ${APP_NAME} login neoproxy --url https://proxy.example.com
  ${t("cli.extraHelp.proxyPrompt")}
  ${t("cli.extraHelp.proxyModels")}
  ${t("cli.extraHelp.proxyTransport")}

${chalk.bold(t("cli.extraHelp.envHeading"))}
  ${chalk.dim(t("cli.extraHelp.coreProviders"))}
  ANTHROPIC_API_KEY          - ${t("cli.extraHelp.env.ANTHROPIC_API_KEY")}
  ANTHROPIC_OAUTH_TOKEN      - ${t("cli.extraHelp.env.ANTHROPIC_OAUTH_TOKEN")}
  CLAUDE_CODE_USE_FOUNDRY    - ${t("cli.extraHelp.env.CLAUDE_CODE_USE_FOUNDRY")}
  FOUNDRY_BASE_URL           - ${t("cli.extraHelp.env.FOUNDRY_BASE_URL")}
  ANTHROPIC_FOUNDRY_API_KEY  - ${t("cli.extraHelp.env.ANTHROPIC_FOUNDRY_API_KEY")}
  ANTHROPIC_CUSTOM_HEADERS   - ${t("cli.extraHelp.env.ANTHROPIC_CUSTOM_HEADERS")}
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS - ${t("cli.extraHelp.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS")}
  CLAUDE_CODE_CLIENT_CERT    - ${t("cli.extraHelp.env.CLAUDE_CODE_CLIENT_CERT")}
  CLAUDE_CODE_CLIENT_KEY     - ${t("cli.extraHelp.env.CLAUDE_CODE_CLIENT_KEY")}
  NODE_EXTRA_CA_CERTS        - ${t("cli.extraHelp.env.NODE_EXTRA_CA_CERTS")}
  OPENAI_API_KEY             - ${t("cli.extraHelp.env.OPENAI_API_KEY")}
  GEMINI_API_KEY             - ${t("cli.extraHelp.env.GEMINI_API_KEY")}
  COPILOT_GITHUB_TOKEN      - GitHub Copilot

  ${chalk.dim("# Additional LLM Providers")}
  AZURE_OPENAI_API_KEY       - Azure OpenAI models
  GROQ_API_KEY               - Groq models
  CEREBRAS_API_KEY           - Cerebras models
  XAI_API_KEY                - xAI Grok models
  OPENROUTER_API_KEY         - OpenRouter aggregated models
  KILO_API_KEY               - Kilo Gateway models
  MISTRAL_API_KEY            - Mistral models
  ZAI_API_KEY                - z.ai models (ZhipuAI/GLM)
  UMANS_AI_CODING_PLAN_API_KEY - Umans AI models
  ABLITERATION_API_KEY       - Abliteration uncensored GLM models
  KIRO_API_KEY               - Kiro agentic IDE models
  UMANS_WEBSEARCH_PROVIDER    - Umans gateway web search backend (native or exa)
  MINIMAX_API_KEY            - MiniMax models
  OPENCODE_API_KEY           - OpenCode Console/OpenCode Go models
  CURSOR_ACCESS_TOKEN        - Cursor AI models
  CLINE_API_KEY              - ClinePass subscription models
  COMMAND_CODE_API_KEY       - Command Code Provider API models
  CHARM_HYPER_API_KEY        - Charm Hyper inference gateway models
  AI_GATEWAY_API_KEY         - Vercel AI Gateway
  STEPFUN_API_KEY            - StepFun Step models
  HELMCODE_API_KEY           - Helmcode private EU inference
  WAFER_SERVERLESS_API_KEY   - Wafer Serverless (pay-as-you-go)
  YOLO_AUTO_API_KEY          - Yolo-Auto flat-rate Qwen models
  SINGULARITYAPI_DEV_API_KEY - SingularityAPI universal gateway (300+ models)
  SINGULARITYAPI_TECH_API_KEY - SingularityAPI reserved DeepSeek lanes
  ARKANECLOUD_API_KEY        - ArkaneCloud inference models
  SCW_SECRET_KEY             - Scaleway Generative APIs models
  OTARI_API_KEY              - Otari AI gateway (workspace models)
  OTARI_BASE_URL             - Otari API root (EU or self-hosted, e.g. https://host/api/v1)
  VERDA_INFERENCE_API_KEY    - Verda Inference models

  ${chalk.dim(t("cli.extraHelp.cloudProviders"))}
  AWS_PROFILE                - ${t("cli.extraHelp.env.AWS_PROFILE")}
  GOOGLE_CLOUD_PROJECT       - ${t("cli.extraHelp.env.GOOGLE_CLOUD_PROJECT")}
  GOOGLE_APPLICATION_CREDENTIALS - ${t("cli.extraHelp.env.GOOGLE_APPLICATION_CREDENTIALS")}

  ${chalk.dim("# Search & Tools")}
  EXA_API_KEY                - Exa web search
  BRAVE_API_KEY              - Brave web search
  PERPLEXITY_API_KEY         - Perplexity web search API key (optional; anonymous fallback)
  PERPLEXITY_COOKIES         - Perplexity web search (session cookie)
  TAVILY_API_KEY             - Tavily web search
  TINYFISH_API_KEY           - TinyFish web search
  KEENABLE_API_KEY           - Keenable web search (optional; keyless public fallback)
  SOFYA_API_KEY              - Sofya web search
  FIRECRAWL_API_KEY          - Firecrawl web search + fetch reader backend
  ANTHROPIC_SEARCH_API_KEY   - Anthropic web search (override; isolates search from main ANTHROPIC_API_KEY)
  TYPESAFE_API_KEY           - TypeSafe System One judgments (auto thinking, unexpected-stop, AI staging, eval judge())

  ${chalk.dim(t("cli.extraHelp.configuration"))}
  OMP_PROFILE                 - ${t("cli.extraHelp.env.OMP_PROFILE")}
  ${t("cli.extraHelp.alias", { bin: APP_NAME })}
  PI_CODING_AGENT_DIR        - ${t("cli.extraHelp.env.PI_CODING_AGENT_DIR", { configDir: CONFIG_DIR_NAME })}
  PI_PACKAGE_DIR             - ${t("cli.extraHelp.env.PI_PACKAGE_DIR")}
  PI_SMOL_MODEL              - ${t("cli.extraHelp.env.PI_SMOL_MODEL")}
  PI_SLOW_MODEL              - ${t("cli.extraHelp.env.PI_SLOW_MODEL")}
  PI_PLAN_MODEL              - ${t("cli.extraHelp.env.PI_PLAN_MODEL")}
  PI_NO_PTY                  - ${t("cli.extraHelp.env.PI_NO_PTY")}
  ${t("cli.extraHelp.envReference")}
  ${chalk.dim("docs/environment-variables.md")}
${chalk.bold(t("cli.extraHelp.builtinTools"))}
  ${chalk.dim(t("cli.extraHelp.enabledByDefault"))}
${renderBuiltinTools("default")}

  ${chalk.dim(t("cli.extraHelp.optionalTools"))}
${renderBuiltinTools("optional")}

  ${t("cli.extraHelp.browserAndComputer")}

${chalk.bold(t("cli.extraHelp.pluginsHeading"))}
  --plugin-dir <path>        ${t("cli.extraHelp.pluginDir")}

${chalk.bold(t("cli.extraHelp.usefulCommands"))}
  ${APP_NAME} agents unpack           - ${t("cli.extraHelp.unpackSubagents")}
  ${APP_NAME} agents unpack --project - ${t("cli.extraHelp.unpackProjectSubagents")}`;
}
