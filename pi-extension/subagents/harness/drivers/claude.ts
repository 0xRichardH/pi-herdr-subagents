import { resolveLaunchIdentity } from "../identity.ts";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type {
  HarnessDriver,
  SubagentLaunchContext,
  BuiltHarnessCommand,
  SubagentResultContext,
  HarnessResult,
} from "../types.ts";
import type { ResolvedRuntimePlan, ThinkingLevel } from "../../runtime-routing.ts";
import { extractPaneSummary } from "../pane-summary.ts";

const CLAUDE_SESSIONS_DIR = join(
  process.env.HOME ?? "/tmp",
  ".pi", "agent", "sessions", "claude-code",
);

function copyClaudeSession(sentinelFile: string): string | null {
  try {
    const transcriptFile = sentinelFile + ".transcript";
    if (!existsSync(transcriptFile)) return null;
    const transcriptPath = readFileSync(transcriptFile, "utf-8").trim();
    if (!transcriptPath || !existsSync(transcriptPath)) return null;
    mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
    const filename = transcriptPath.split("/").pop() ?? `claude-${Date.now()}.jsonl`;
    const dest = join(CLAUDE_SESSIONS_DIR, filename);
    copyFileSync(transcriptPath, dest);
    return filename;
  } catch {
    return null;
  }
}

export class ClaudeHarnessDriver implements HarnessDriver {
  readonly id = "claude";
  readonly name = "Claude Code";
  readonly hasActivitySnapshots = false;
  readonly supportsTurnInterrupt = false;

  formatModel(runtimePlan: Pick<ResolvedRuntimePlan, "model" | "modelId" | "provider">): string {
    return runtimePlan.modelId;
  }

  validateRuntimePlan(runtimePlan: ResolvedRuntimePlan, parentThinking: ThinkingLevel): void {
    if (runtimePlan.thinkingSource !== "parent" || runtimePlan.thinking !== parentThinking) {
      throw new Error(
        "Thinking-level overrides are not supported for Claude CLI subagents; omit thinking or use a Pi-backed agent.",
      );
    }
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const {
      params,
      effectiveModel,
      subagentsDir,
      effectiveCwd,
      artifactDir,
      shellQuote,
    } = context;

    // Keep the completion sentinel in a private per-session folder rather than
    // a predictable path in shared /tmp, where another local user could
    // pre-create it (faking a result) or plant a symlink for the hook to follow.
    const sentinelDir = join(artifactDir, "claude-sentinels");
    mkdirSync(sentinelDir, { recursive: true, mode: 0o700 });
    const sentinelFile = join(sentinelDir, `${params.id}-done`);
    const pluginDir = join(subagentsDir, "plugin");

    const cmdParts: string[] = [];
    cmdParts.push(`PI_CLAUDE_SENTINEL=${shellQuote(sentinelFile)}`);
    cmdParts.push(`PI_CLAUDE_AUTO_EXIT=${context.effectiveAutoExit ? "1" : "0"}`);
    cmdParts.push("claude");
    cmdParts.push("--dangerously-skip-permissions");

    if (existsSync(pluginDir)) {
      cmdParts.push("--plugin-dir", shellQuote(pluginDir));
    }

    if (effectiveModel) {
      cmdParts.push("--model", shellQuote(effectiveModel));
    }

    const sp = resolveLaunchIdentity(context);
    if (sp) {
      cmdParts.push("--append-system-prompt", shellQuote(sp));
    }

    if (params.resumeSessionId) {
      cmdParts.push("--resume", shellQuote(params.resumeSessionId));
    }

    // Pass the task as prompt
    cmdParts.push(shellQuote(params.task));

    const cdPrefix = effectiveCwd ? `cd ${shellQuote(effectiveCwd)} && ` : "";
    const command = `${cdPrefix}${cmdParts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;

    return {
      command,
      sentinelFile,
      cli: "claude",
      launchScriptPreamble: [
        `# Claude Code subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
      ],
    };
  }

  async extractResult(context: SubagentResultContext): Promise<HarnessResult | null> {
    const { running } = context;
    let summary = "";

    if (running.sentinelFile) {
      try {
        summary = readFileSync(running.sentinelFile, "utf-8").trim();
      } catch {}
    }

    if (!summary) {
      summary = extractPaneSummary(context, this.name);
    }

    let sessionId: string | null = null;
    if (running.sentinelFile) {
      sessionId = copyClaudeSession(running.sentinelFile);
      try { unlinkSync(running.sentinelFile); } catch {}
      try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
    }

    return {
      summary,
      sessionId: sessionId ?? undefined,
      details: sessionId ? { claudeSessionId: sessionId } : undefined,
    };
  }
}
