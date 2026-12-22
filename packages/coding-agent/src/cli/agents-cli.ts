/**
 * Agents CLI command handlers.
 *
 * Handles `npi agents unpack` for writing bundled agent definitions to disk.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getProjectDir, isEnoent, saveFrontmatterFile } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { YAML } from "bun";
import { loadBundledAgents } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

export type AgentsAction = "unpack";

export interface AgentsCommandArgs {
	action: AgentsAction;
	flags: {
		force?: boolean;
		json?: boolean;
		dir?: string;
		user?: boolean;
		project?: boolean;
	};
}

interface UnpackResult {
	targetDir: string;
	total: number;
	written: string[];
	skipped: string[];
}

function writeStdout(line: string): void {
	process.stdout.write(`${line}\n`);
}

function resolveTargetDir(flags: AgentsCommandArgs["flags"]): string {
	if (flags.dir && flags.dir.trim().length > 0) {
		return path.resolve(getProjectDir(), flags.dir.trim());
	}

	if (flags.user && flags.project) {
		throw new Error(t("cli.commands.agents.exclusiveLocation"));
	}

	if (flags.project) {
		return path.resolve(getProjectDir(), ".omp", "agents");
	}

	return path.join(getAgentDir(), "agents");
}

function toFrontmatter(agent: AgentDefinition): Record<string, unknown> {
	const frontmatter: Record<string, unknown> = {
		name: agent.name,
		description: agent.description,
	};

	if (agent.harness && agent.harness !== "omp") frontmatter.harness = agent.harness;

	if (agent.tools !== undefined) frontmatter.tools = agent.tools;
	if (agent.spawns !== undefined) frontmatter.spawns = agent.spawns;
	// An empty list is written as `none`: a YAML `[]` would read back the same, but `none` says what it means.
	if (agent.mcp !== undefined) frontmatter.mcp = agent.mcp.length === 0 ? "none" : agent.mcp;
	if (agent.model && agent.model.length > 0) frontmatter.model = agent.model;
	if (agent.thinkingLevel) frontmatter.thinkingLevel = agent.thinkingLevel;
	if (agent.output !== undefined) frontmatter.output = agent.output;
	if (agent.blocking) frontmatter.blocking = true;
	if (agent.structured) frontmatter.structured = true;
	if (agent.autoloadSkills !== undefined) frontmatter.autoloadSkills = agent.autoloadSkills;
	if (agent.skills !== undefined) frontmatter.skills = agent.skills;
	if (agent.readSummarize !== undefined) frontmatter.readSummarize = agent.readSummarize;
	if (agent.memory !== undefined) frontmatter.memory = agent.memory;
	if (agent.prewalk !== undefined) frontmatter.prewalk = agent.prewalk;
	if (agent.advisor !== undefined) frontmatter.advisor = agent.advisor;

	return frontmatter;
}

function serializeAgent(agent: AgentDefinition): string {
	const frontmatter = YAML.stringify(toFrontmatter(agent), null, 2).trimEnd();
	const body = agent.systemPrompt.trim();
	return `---\n${frontmatter}\n---\n\n${body}\n`;
}

async function unpackBundledAgents(flags: AgentsCommandArgs["flags"]): Promise<UnpackResult> {
	const targetDir = resolveTargetDir(flags);
	await fs.mkdir(targetDir, { recursive: true });

	const bundledAgents = [...loadBundledAgents()].sort((a, b) => a.name.localeCompare(b.name));
	const written: string[] = [];
	const skipped: string[] = [];

	for (const agent of bundledAgents) {
		const filePath = path.join(targetDir, `${agent.name}.md`);
		if (!flags.force) {
			try {
				await fs.stat(filePath);
				skipped.push(filePath);
				continue;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}

		// With --force over a file that has a TOML sidecar, the sidecar receives the metadata.
		await saveFrontmatterFile(filePath, {
			frontmatter: toFrontmatter(agent),
			body: agent.systemPrompt,
			document: serializeAgent(agent),
		});
		written.push(filePath);
	}

	return {
		targetDir,
		total: bundledAgents.length,
		written,
		skipped,
	};
}

export async function runAgentsCommand(cmd: AgentsCommandArgs): Promise<void> {
	switch (cmd.action) {
		case "unpack": {
			const result = await unpackBundledAgents(cmd.flags);
			if (cmd.flags.json) {
				writeStdout(JSON.stringify(result, null, 2));
				return;
			}

			writeStdout(chalk.bold(t("cli.commands.agents.bundledCount", { count: result.total })));
			writeStdout(chalk.dim(t("cli.commands.agents.targetDirectory", { path: result.targetDir })));
			writeStdout(
				chalk.green(
					t("cli.commands.agents.written", {
						success: currentTheme().symbols.symbol("status.success"),
						count: result.written.length,
					}),
				),
			);
			if (result.skipped.length > 0) {
				writeStdout(
					chalk.yellow(
						t("cli.commands.agents.skippedExisting", {
							warning: currentTheme().symbols.symbol("status.warning"),
							count: result.skipped.length,
						}),
					),
				);
			}

			for (const filePath of result.written) {
				writeStdout(chalk.dim(`  + ${filePath}`));
			}
			for (const filePath of result.skipped) {
				writeStdout(chalk.dim(`  = ${filePath}`));
			}
			return;
		}
	}
}
