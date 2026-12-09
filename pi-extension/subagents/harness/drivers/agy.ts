import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  HarnessDriver,
  SubagentLaunchContext,
  BuiltHarnessCommand,
  SubagentResultContext,
  HarnessResult,
} from "../types.ts";
import type { ResolvedRuntimePlan, ThinkingLevel } from "../../runtime-routing.ts";
import { extractPaneSummary } from "../pane-summary.ts";

/** The Stop-hook plugin shipped with this package. */
export const AGY_PLUGIN_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "../../agy-plugin");
export const AGY_PLUGIN_NAME = "pi-herdr-subagents";

/** agy loads user plugins from here (shared by the CLI, IDE and Antigravity). */
export function agyPluginTarget(home = homedir()): string {
  return join(home, ".gemini", "config", "plugins", AGY_PLUGIN_NAME);
}

function listFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/**
 * Install or refresh the Stop-hook plugin. Idempotent: only files whose content
 * differs are rewritten. The hook is inert unless PI_AGY_SENTINEL is set.
 */
export function ensureAgyPlugin(target = agyPluginTarget(), source = AGY_PLUGIN_SOURCE): string {
  for (const file of listFiles(source)) {
    const destination = join(target, relative(source, file));
    const content = readFileSync(file);
    let current: Buffer | null = null;
    try {
      current = readFileSync(destination);
    } catch {}
    if (!current || !current.equals(content)) {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    const mode = statSync(file).mode & 0o777;
    if ((statSync(destination).mode & 0o777) !== mode) chmodSync(destination, mode);
  }
  return target;
}

/** agy --effort values; Pi's off/minimal have no agy equivalent, so they map to low. */
function agyEffort(thinking: ThinkingLevel): string {
  if (thinking === "off" || thinking === "minimal") return "low";
  return thinking;
}

function trustedWorkspaces(cwd: string): string[] {
  // agy compares the logical cwd, so register both forms when they differ.
  const paths = [cwd];
  try {
    const real = realpathSync(cwd);
    if (real !== cwd) paths.push(real);
  } catch {}
  return paths;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

export class AgyHarnessDriver implements HarnessDriver {
  readonly id = "agy";
  readonly name = "Antigravity CLI";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  private readonly installPlugin: () => void;

  constructor(installPlugin: () => void = () => { ensureAgyPlugin(); }) {
    this.installPlugin = installPlugin;
  }

  formatModel(runtimePlan: Pick<ResolvedRuntimePlan, "model" | "modelId" | "provider">): string {
    // Pi catalog models are not agy models; agy uses the agent's `cli-model`.
    return runtimePlan.modelId;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const { params, agentDefs, runtimePlan, effectiveThinking, effectiveCwd, shellQuote, roleBlock } = context;

    this.installPlugin();

    const sentinelFile = `/tmp/pi-agy-${params.id}-done`;
    const cwd = effectiveCwd || process.cwd();
    const cliModel = agentDefs?.cliModel?.trim() || undefined;

    const modeHint = context.effectiveAutoExit
      ? "Complete your task autonomously."
      : "Complete your task. The user can interact with you here and will close this session when done.";
    const task = context.inheritsConversationContext
      ? params.task
      : [roleBlock?.trim(), modeHint, params.task, "Your FINAL message should summarize what you accomplished."]
          .filter(Boolean)
          .join("\n\n");

    // Same default as Pi's subagent_done: behavior.closeOnDone, false keeps the pane open.
    const keepOpen = context.closeOnDone === false;
    const cmdParts: string[] = [
      `PI_AGY_SENTINEL=${shellQuote(sentinelFile)}`,
      `PI_AGY_AUTO_EXIT=${context.effectiveAutoExit ? "1" : "0"}`,
      `PI_AGY_EXIT_FILE=${shellQuote(`${context.subagentSessionFile}.exit`)}`,
      `PI_AGY_KEEP_OPEN=${keepOpen ? "1" : "0"}`,
      "agy",
    ];
    if (params.resumeSessionId) {
      cmdParts.push("--conversation", shellQuote(params.resumeSessionId));
    }
    cmdParts.push("--prompt-interactive", shellQuote(task));
    if (cliModel) cmdParts.push("--model", shellQuote(cliModel));
    if (effectiveThinking && runtimePlan.thinkingSource !== "parent") {
      cmdParts.push("--effort", agyEffort(effectiveThinking));
    }
    cmdParts.push("--dangerously-skip-permissions");
    // Session-only trust: skips the folder-trust dialog without saving settings.
    cmdParts.push("--settings", shellQuote(JSON.stringify({ trustedWorkspaces: trustedWorkspaces(cwd) })));

    const cdPrefix = effectiveCwd ? `cd ${shellQuote(effectiveCwd)} && ` : "";
    const command = `${cdPrefix}${cmdParts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;

    return {
      command,
      sentinelFile,
      cli: "agy",
      displayModel: cliModel ?? "agy default",
      launchScriptPreamble: [
        `# Antigravity CLI subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
      ],
    };
  }

  async extractResult(context: SubagentResultContext): Promise<HarnessResult | null> {
    const { running } = context;
    const sentinel = running.sentinelFile;

    let summary = "";
    let conversationId: string | undefined;
    if (sentinel) {
      summary = (readText(sentinel) ?? readText(`${sentinel}.last`) ?? "").trim();
      conversationId = readText(`${sentinel}.conversation`)?.trim() || undefined;
      const cleanup = [sentinel, `${sentinel}.last`, `${sentinel}.conversation`];
      // A pane kept open keeps chatting; the marker stops later turns re-publishing.
      if (context.completionResult.keepOpen !== true) cleanup.push(`${sentinel}.published`);
      for (const path of cleanup) {
        try { if (existsSync(path)) unlinkSync(path); } catch {}
      }
    }

    if (!summary) summary = extractPaneSummary(context, this.name);
    if (conversationId) {
      summary += `\n\nagy conversation: ${conversationId}\nResume: agy --conversation ${conversationId}`;
    }

    return {
      summary,
      details: conversationId ? { agyConversationId: conversationId } : undefined,
    };
  }
}
