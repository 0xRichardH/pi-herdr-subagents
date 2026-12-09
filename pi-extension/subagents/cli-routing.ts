/**
 * Decides which harness CLI (and CLI-native model) runs a subagent.
 *
 * A configured default CLI (config `defaults.cli`) replaces the old behavior of
 * silently inheriting the parent's Pi model. It applies only when nothing more
 * specific was chosen: the agent did not set `cli`, and no Pi model was picked
 * by the tool call, agent frontmatter, or `models` config. Full-context forks
 * always stay on Pi because they seed a Pi session file.
 */

export interface CliDefaults {
  /** Harness CLI for subagents that choose neither a CLI nor a model, e.g. "agy". */
  cli?: string;
  /** CLI-native model id passed to that CLI, e.g. "gemini-4-hydrogen-high". */
  cliModel?: string;
}

export interface CliRoutingInput {
  /** `cli` from agent frontmatter. */
  agentCli?: string;
  /** `cli-model` from agent frontmatter. */
  agentCliModel?: string;
  /** Pi model chosen explicitly: tool call, agent frontmatter, or models config. */
  explicitPiModel?: string;
  /** True when the child inherits the parent's conversation (fork mode). */
  inheritsConversationContext: boolean;
  defaults: CliDefaults;
}

export interface CliRouting {
  cli: string;
  cliModel?: string;
  source: "agent" | "default" | "pi";
}

export function resolveCliRouting(input: CliRoutingInput): CliRouting {
  const agentCli = input.agentCli?.trim();
  if (agentCli) {
    return { cli: agentCli, cliModel: input.agentCliModel?.trim() || undefined, source: "agent" };
  }

  const defaultCli = input.defaults.cli?.trim();
  if (
    defaultCli &&
    defaultCli.toLowerCase() !== "pi" &&
    !input.explicitPiModel &&
    !input.inheritsConversationContext
  ) {
    return {
      cli: defaultCli,
      cliModel: input.agentCliModel?.trim() || input.defaults.cliModel?.trim() || undefined,
      source: "default",
    };
  }

  return { cli: "pi", source: "pi" };
}

/** One-line routing guidance for the orchestrator's tool description. */
export function describeDefaultRouting(defaults: CliDefaults): string {
  const cli = defaults.cli?.trim();
  if (!cli || cli.toLowerCase() === "pi") {
    return "For a bare spawn, omit model and thinking to inherit the parent runtime.";
  }
  const model = defaults.cliModel?.trim();
  return (
    `Bare spawns and named agents without a configured model or cli run on the ${cli} CLI` +
    `${model ? ` (${model})` : ""}, not the parent model. Pass an exact Pi model only to deliberately run on Pi instead.`
  );
}
