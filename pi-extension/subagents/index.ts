import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { Box, Text, truncateToWidth, visibleWidth, type AutocompleteItem } from "@earendil-works/pi-tui";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readdirSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  isTerminalAvailable,
  terminalSetupHint,
  launchSubagentTerminal,
  getShellReadyDelayMs,
  resolveSubagentLayout,
  closePane,
  interruptPane,
  shellQuote,
  readPane,
  readPaneAsync,
  inspectPane,
} from "./terminal.ts";
import { waitForCompletion } from "./completion.ts";
import {
  buildAuthenticatedModelCatalog,
  resolveRuntimePlan,
  wrapPiModelRegistry,
  THINKING_LEVELS,
  type ResolvedRuntimePlan,
  type ThinkingLevel,
} from "./runtime-routing.ts";
import {
  getHarnessDriver,
  buildPiSessionArgs,
  buildSubagentToolAllowlist,
  buildPiPromptArgs,
  combineSubagentIdentity,
} from "./harness/index.ts";
import { resolveModelDefault, type ModelConfig } from "./model-config.ts";
import {
  getSubagentConfigPath,
  loadSubagentConfigSafely,
  updateSubagentConfig,
  type BehaviorConfig,
} from "./config.ts";
import {
  clearQueue,
  createLaunchQueueState,
  enqueue,
  releaseSlot,
  takeStartable,
  tryReserveDirectSlot,
  type LaunchQueueState,
} from "./launch-queue.ts";
import {
  piDenyToolsAssignment,
  type PiToolPolicy,
  readPiToolPolicy,
  writePiToolPolicy,
} from "./tool-policy.ts";

import {
  findLastAssistantMessage,
  findObservedSessionRuntime,
  getNewEntries,
  seedSubagentSessionFile,
} from "./session.ts";
import {
  type SubagentStatusState,
  capStatusLines,
  formatElapsedDuration,
  formatStatusAggregate,
  normalizeStatusName,
} from "./status.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";
import {
  createLifecycle,
  formatLifecycleTransitionLine,
  lifecycleTransition,
  markCompleted,
  markCompletionDetected,
  markDelivery,
  markFailed,
  markInterruptRequested,
  markProcessRunning,
  observeActivity,
  observePaneInspection,
  projectLifecycle,
  type LifecycleProjection,
  type SubagentLifecycle,
  type PaneInspection,
} from "./lifecycle.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Survive /reload: replace presentation timers while keeping active completion
// watchers and their registry alive. Old module closures continue watching the
// children; the reloaded module adopts the shared registry for status/interrupts.
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
const RUNTIME_KEY = Symbol.for("pi-subagents/runtime");

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
}

const subagentRoutingGuidelines = [
  "Choose the named agent whose description most closely matches the task; do not use one agent as a generic default.",
  "Omit model and thinking when invoking a named agent so its configured defaults apply. Passing either field is an explicit one-off override and takes precedence over agent frontmatter.",
  "For a bare spawn, omit model and thinking to inherit the parent runtime.",
  "When an intentional runtime override is necessary, prefer changing thinking before changing models: minimal/low for bounded mechanical work, medium for ordinary implementation or review, and high+ for architecture, concurrency, security, or hard diagnosis.",
  "When overriding a subagent model, use an exact authenticated provider/model-id from the live catalog below. Do not invent aliases or fuzzy names.",
];

const ThinkingLevelSchema = Type.Union(
  THINKING_LEVELS.map((level) => Type.Literal(level)),
  {
    description:
      "Pi thinking level. Omit to use a named agent's thinking default, then the parent level. Passing a value explicitly overrides agent frontmatter for this spawn.",
  },
);

const SubagentParams = Type.Object({
  name: Type.String({ description: "Display name for the subagent" }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  agent: Type.Optional(
    Type.String({
      description:
        "Agent name to load defaults from the available named subagent catalog. Agent frontmatter can provide model, thinking, tools, skills, and role instructions.",
    }),
  ),
  systemPrompt: Type.Optional(
    Type.String({ description: "Appended to system prompt (role instructions)" }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Exact authenticated provider/model-id. Omit to use a named agent's model default, then the configured or parent model. Passing a value explicitly overrides agent frontmatter for this spawn.",
    }),
  ),
  thinking: Type.Optional(ThinkingLevelSchema),
  skills: Type.Optional(
    Type.String({ description: "Comma-separated skills (overrides agent default)" }),
  ),
  tools: Type.Optional(
    Type.String({ description: "Comma-separated tools (overrides agent default)" }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
  fork: Type.Optional(
    Type.Boolean({
      description:
        "Force the full-context fork mode for this spawn. The sub-agent inherits the current session conversation, overriding any agent frontmatter session-mode.",
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({
      description:
        "Mark the subagent as interactive (long-running, user drives the conversation in its own pane). When true, the main session is not woken by status transitions (stalled/recovered) for this subagent. If omitted, falls back to the agent's `interactive` frontmatter, otherwise the inverse of `auto-exit` (agents that auto-exit are autonomous and get stall pings; agents that don't are interactive and stay quiet).",
    }),
  ),
  resumeSessionId: Type.Optional(
    Type.String({
      description:
        "Resume a previous Claude Code session by its ID. Loads the conversation history and continues where it left off. The session ID is returned in details of every claude tool call. Use this to retry cancelled runs or ask follow-up questions.",
    }),
  ),
});

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  denyTools?: string;
  spawning?: boolean;
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  commandTemplate?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/** Tools that are gated by `spawning: false` */
const SPAWNING_TOOLS = new Set([
  "subagent",
  "subagent_interrupt",
  "subagents_list",
  "subagent_resume",
]);

/**
 * Resolve the effective set of denied tool names from agent defaults.
 * `spawning: false` expands to all SPAWNING_TOOLS.
 * `deny-tools` adds individual tool names on top.
 */
function resolveDenyTools(agentDefs: AgentDefaults | null): Set<string> {
  const denied = new Set<string>();
  if (!agentDefs) return denied;

  // spawning: false → deny all spawning tools
  if (agentDefs.spawning === false) {
    for (const t of SPAWNING_TOOLS) denied.add(t);
  }

  // deny-tools: explicit list
  if (agentDefs.denyTools) {
    for (const t of agentDefs.denyTools
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      denied.add(t);
    }
  }

  return denied;
}

function childDeniedTools(saved: Iterable<string> = []): Set<string> {
  const names = new Set(saved);
  if (process.env.PI_SUBAGENT_ID) {
    for (const name of (process.env.PI_DENY_TOOLS ?? "").split(",")) {
      const trimmed = name.trim();
      if (trimmed) names.add(trimmed);
    }
  }
  return names;
}

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  if (!match) return undefined;
  const value = match[1].trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  if (value === "standalone" || value === "lineage-only" || value === "fork") {
    return value;
  }
  return undefined;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const systemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: getFrontmatterValue(frontmatter, "tools"),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skill") ?? getFrontmatterValue(frontmatter, "skills"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    denyTools: getFrontmatterValue(frontmatter, "deny-tools"),
    spawning: parseOptionalBoolean(getFrontmatterValue(frontmatter, "spawning")),
    autoExit: parseOptionalBoolean(getFrontmatterValue(frontmatter, "auto-exit")),
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: parseSessionMode(getFrontmatterValue(frontmatter, "session-mode")),
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    commandTemplate:
      getFrontmatterValue(frontmatter, "command") ??
      getFrontmatterValue(frontmatter, "command-template"),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}

function discoverAgentDefinitions(): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(process.cwd(), ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      try {
        const parsed = parseAgentDefinition(
          readFileSync(join(dir, file), "utf8"),
          file.replace(/\.md$/, ""),
        );
        if (!parsed) continue;
        agents.set(parsed.name, { ...parsed, source });
      } catch {
        // Skip unreadable or racy entries rather than aborting discovery
        // for every other agent definition.
      }
    }
  }

  return [...agents.values()];
}

function buildAvailableAgentCatalog(
  agents: ListedAgentDefinition[],
  limit = 24,
  modelConfig: ModelConfig = config.models,
): string {
  const sorted = [...agents].sort((a, b) => a.name.localeCompare(b.name));
  const visible = sorted.slice(0, limit);
  const lines = [
    "Available named subagents (choose by role; omit model/thinking to use agent defaults):",
  ];

  for (const agent of visible) {
    const effectiveModel = resolveModelDefault(agent.name, agent.model, modelConfig);
    const defaults = [
      effectiveModel ? `model ${effectiveModel}` : undefined,
      agent.thinking ? `thinking ${agent.thinking}` : undefined,
    ].filter(Boolean);
    const runtime = defaults.length > 0 ? `; defaults: ${defaults.join(", ")}` : "";
    const description = agent.description ? ` — ${agent.description}` : "";
    lines.push(`- ${agent.name} [${agent.source}${runtime}]${description}`);
  }

  if (visible.length === 0) lines.push("- none discovered; use a bare spawn");
  if (sorted.length > visible.length) {
    lines.push(`- … ${sorted.length - visible.length} more named subagents omitted`);
  }

  return lines.join("\n");
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getSessionDirFor(cwd: string, agentDir: string, separateChildSessions: boolean): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const workspaceSessionDir = join(agentDir, "sessions", safePath);
  const sessionDir = separateChildSessions ? join(workspaceSessionDir, "subagents") : workspaceSessionDir;
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  if (params.fork) return "fork";
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` tool parameter wins.
 *   2. Explicit `interactive` frontmatter field on the agent.
 *   3. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, worker, reviewer) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (planner, iterate/fork) and
 *      stall pings are noise.
 *
 * When no agent defs exist at all (bare `subagent({ name, task })` call,
 * typical for `/iterate` with `fork: true`), `autoExit` is undefined and the
 * subagent is treated as interactive — matching the intent of iterate.
 */
function resolveEffectiveAutoExit(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  // Named agents preserve their declared behavior. Bare tool calls are
  // autonomous by default, including full-context forks: `fork` controls
  // context inheritance, not whether the child should remain open. Interactive
  // flows such as /iterate opt out explicitly with `interactive: true`.
  if (agentDefs) return agentDefs.autoExit ?? false;
  return params.interactive !== true;
}

function resolveEffectiveInteractive(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  if (params.interactive != null) return params.interactive;
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !resolveEffectiveAutoExit(params, agentDefs);
}

function loadAgentDefaults(agentName: string): AgentDefaults | null {
  // Resolve through the same name-keyed map discoverAgentDefinitions() builds
  // for the tool-guidance catalog, so a name advertised there always resolves
  // to the same definition here — even when an agent's frontmatter `name`
  // differs from its filename.
  return discoverAgentDefinitions().find((agent) => agent.name === agentName) ?? null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require herdr-tui or herdr-core. ${terminalSetupHint()}`,
      },
    ],
    details: { error: "herdr not available" },
  };
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

// Never let a bad config.json take the whole extension down: fall back to the
// defaults and warn once the UI is available (see session_start).
const { config, error: configLoadError } = loadSubagentConfigSafely();
let configWarningShown = false;

/** True in a child subagent process whose config forbids further spawning. */
function isNestedSpawningBlocked(): boolean {
  return Boolean(process.env.PI_SUBAGENT_ID) && !config.behavior.allowNestedSpawning;
}

/**
 * Parent-side enforcement: deny every spawning tool to children unless nested
 * spawning is allowed. Carried via PI_DENY_TOOLS and the saved tool policy, so
 * it holds even if the child loads a differently configured extension copy.
 */
function applyNestedSpawnPolicy(denySet: Set<string>): Set<string> {
  if (!config.behavior.allowNestedSpawning) {
    for (const tool of SPAWNING_TOOLS) denySet.add(tool);
  }
  return denySet;
}

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "errorMessage" | "keepOpen"
  >,
  name: string,
): string {
  const followUp = result.keepOpen === true ? "\n\nThe pane stayed open for follow-up conversation." : "";
  const sessionRef = result.sessionFile
    ? `\n\nSession: ${result.sessionFile}\nResume: pi --session ${result.sessionFile}`
    : "";

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_resume.${sessionRef}${followUp}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}${followUp}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}${followUp}`;
}

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  claudeSessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  keepOpen?: boolean;
  ping?: { name: string; message: string };
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  cli?: string;
  sentinelFile?: string;
  /**
   * Optional legacy status snapshot retained only for hydrating pre-lifecycle
   * runtime entries after /reload. Live observation uses `lifecycle` only.
   */
  statusState?: SubagentStatusState;
  lifecycle: SubagentLifecycle;
  /** Last projected kind used to detect stalled/recovered transitions. */
  lastProjectedKind?: LifecycleProjection["kind"];
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
  /** Parent-resolved model/thinking selection and provenance. */
  runtimePlan: ResolvedRuntimePlan | undefined;
  /** Set for subagent_resume launches: the summary only covers newer entries. */
  resumeBaseline?: { sessionPath: string; entryCountBefore: number };
}

/**
 * Everything needed to start a subagent, resolved up front from the tool
 * call's context. Holds only plain values (no ctx references) so a queued
 * launch stays valid across /reload and session replacement.
 */
interface PreparedLaunch {
  kind: "spawn" | "resume";
  id: string;
  name: string;
  task: string;
  agent?: string;
  cwd: string;
  command: string;
  scriptPath: string;
  preamble?: string;
  sessionFile: string;
  cli?: string;
  sentinelFile?: string;
  activityFile?: string;
  hasActivitySnapshots: boolean;
  interactive: boolean;
  runtimePlan?: ResolvedRuntimePlan;
  /** Resume launches only: session whose new entries form the summary. */
  resumeSessionPath?: string;
}

interface QueuedLaunch {
  prepared: PreparedLaunch;
  enqueuedAt: number;
}

interface SubagentRuntime {
  runningSubagents: Map<string, RunningSubagent>;
  pi?: ExtensionAPI;
  latestCtx?: ExtensionContext;
  modelCatalog?: string;
  agentCatalog?: string;
  launchQueue?: LaunchQueueState<QueuedLaunch>;
  /** Installed by the newest module instance so pre-reload watchers drain with current config. */
  pumpLaunchQueue?: () => void;
}

function createSubagentRuntime(): SubagentRuntime {
  return { runningSubagents: new Map<string, RunningSubagent>() };
}

/** Runtime state preserved across /reload. */
const runtime: SubagentRuntime =
  (globalThis as any)[RUNTIME_KEY] ??
  ((globalThis as any)[RUNTIME_KEY] = createSubagentRuntime());
const runningSubagents = runtime.runningSubagents;
const launchQueue: LaunchQueueState<QueuedLaunch> =
  (runtime.launchQueue ??= createLaunchQueueState<QueuedLaunch>());

export function shouldPreserveSubagentsOnShutdown(reason: unknown): boolean {
  return reason === "reload";
}

export function cleanupSubagentsForShutdown(
  reason: unknown,
  agents: Map<string, Pick<RunningSubagent, "abortController" | "lifecycle">>,
  queue?: LaunchQueueState<unknown>,
): void {
  if (shouldPreserveSubagentsOnShutdown(reason)) return;

  // Queued launches never started; drop them with the session.
  if (queue) clearQueue(queue);
  for (const agent of agents.values()) {
    if (agent.lifecycle) {
      agent.lifecycle = markDelivery(agent.lifecycle, "suppressed");
    }
    agent.abortController?.abort();
  }
  agents.clear();
}

export function shouldDeliverSubagentCompletion(
  running: Pick<RunningSubagent, "lifecycle">,
): boolean {
  // Authoritative gate: only pending deliveries may be sent.
  // Missing lifecycle (pre-migration fixtures) defaults to pending/true.
  return (running.lifecycle?.delivery ?? "pending") === "pending";
}

export function selectCompletionApi<T>(previous: T, current: T | undefined): T {
  return current ?? previous;
}

// ── Widget management ──

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number, endTime = Date.now()): string {
  const seconds = Math.floor((endTime - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACTIVE_ACCENT = "\x1b[38;2;77;163;255m";
const OPEN_ACCENT = "\x1b[38;2;214;158;46m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number, accent = ACTIVE_ACCENT): string {
  if (width <= 0) return "";
  if (width === 1) return `${accent}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${accent}│${RST}${truncRight}${" ".repeat(rightPad)}${accent}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${accent}│${RST}${truncLeft}${" ".repeat(pad)}${right}${accent}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number, accent = ACTIVE_ACCENT): string {
  if (width <= 0) return "";
  if (width === 1) return `${accent}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${accent}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number, accent = ACTIVE_ACCENT): string {
  if (width <= 0) return "";
  if (width === 1) return `${accent}╰${RST}`;

  const inner = Math.max(0, width - 2);
  return `${accent}╰${"─".repeat(inner)}╯${RST}`;
}

function formatLifecycleWidgetLabel(
  projection: ReturnType<typeof projectLifecycle>,
  now: number,
): string {
  const duration = projection.stateDurationSince == null
    ? ""
    : ` ${formatElapsedDuration(now - projection.stateDurationSince)}`;
  if (projection.kind === "active") return projection.label
    ? ` active · ${projection.label}${duration} `
    : ` active${duration} `;
  if (projection.kind === "blocked") return ` blocked${duration} `;
  if (projection.kind === "running") return " running… ";
  if (projection.kind === "waiting") return ` waiting${duration} `;
  if (projection.kind === "interrupted") return ` interrupted${duration} `;
  if (projection.kind === "stalled") return ` stalled${duration} `;
  // completed/failed exist as lifecycle projections for delivery bookkeeping,
  // but the row is removed immediately after result delivery — so the only
  // visible terminal handoff label is finalizing.
  if (
    projection.kind === "finalizing" ||
    projection.kind === "completed" ||
    projection.kind === "failed"
  ) {
    return " finalizing… ";
  }
  return " starting… ";
}

function renderSubagentWidgetLines(
  agents: RunningSubagent[],
  width: number,
  queued: ReadonlyArray<Pick<QueuedLaunch, "enqueuedAt"> & { prepared: Pick<PreparedLaunch, "name" | "agent"> }> = [],
): string[] {
  const now = Date.now();
  const rendered = agents.map((agent) => ({ agent, projection: projectLifecycle(ensureLifecycle(agent), now) }));
  const activeCount = rendered.filter(({ projection }) =>
    projection.kind === "active" ||
    projection.kind === "starting" ||
    projection.kind === "running" ||
    projection.kind === "blocked"
  ).length;
  const openCount = agents.length - activeCount;
  const infoParts: string[] = [];
  if (activeCount > 0) infoParts.push(`${activeCount} active`);
  if (openCount > 0 || (activeCount === 0 && queued.length === 0)) infoParts.push(`${openCount} open`);
  if (queued.length > 0) infoParts.push(`${queued.length} queued`);
  const info = infoParts.join(" · ");
  const accent = activeCount > 0 ? ACTIVE_ACCENT : OPEN_ACCENT;

  const lines: string[] = [borderTop("Subagents", info, width, accent)];

  for (const { agent, projection } of rendered) {
    const elapsed = formatElapsedMMSS(agent.startTime, projection.runtimeEndedAt ?? now);
    const agentTag = agent.agent ? ` (${agent.agent})` : "";
    const left = ` ${elapsed}  ${agent.name}${agentTag} `;
    const runtimeTag = agent.runtimePlan
      ? `${agent.runtimePlan.modelId}|${agent.runtimePlan.thinking} · `
      : "";
    const right = config.status.enabled
      ? ` ${runtimeTag}${formatLifecycleWidgetLabel(projection, now).trim()} `
      : agent.cli && agent.cli !== "pi"
        ? ` ${runtimeTag}running… `
        : ` ${runtimeTag}starting… `;

    lines.push(borderLine(left, right, width, accent));
  }

  queued.forEach((item, index) => {
    const waited = formatElapsedMMSS(item.enqueuedAt, now);
    const agentTag = item.prepared.agent ? ` (${item.prepared.agent})` : "";
    const left = ` ${waited}  ${item.prepared.name}${agentTag} `;
    lines.push(borderLine(left, ` queued #${index + 1} `, width, accent));
  });

  lines.push(borderBottom(width, accent));
  return lines;
}

function updateWidget() {
  const latestCtx = runtime.latestCtx;
  if (!latestCtx) return;
  try {
    if (!latestCtx.hasUI) return;
  } catch {
    // Ctx went stale (session replacement / reload) mid-flight. Drop it and
    // wait for the next session_start to install a fresh one.
    runtime.latestCtx = undefined;
    return;
  }

  if (runningSubagents.size === 0 && launchQueue.items.length === 0) {
    latestCtx.ui.setWidget("subagent-status", undefined);
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    return;
  }

  latestCtx.ui.setWidget(
    "subagent-status",
    (_tui: any, _theme: any) => {
      return {
        invalidate() {},
        render(width: number) {
          return renderSubagentWidgetLines(Array.from(runningSubagents.values()), width, launchQueue.items);
        },
      };
    },
    { placement: "aboveEditor" },
  );
}

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * In artifact-backed launches (lineage-only, standalone), Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts AND artifact-backed delivery, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */


function ensureLifecycle(running: RunningSubagent): SubagentLifecycle {
  if (running.lifecycle) return running.lifecycle;
  let lifecycle = createLifecycle(running.startTime);
  const driver = getHarnessDriver(running.cli);
  if (!driver.hasActivitySnapshots) {
    lifecycle = markProcessRunning(lifecycle, running.startTime);
    running.lifecycle = lifecycle;
    return lifecycle;
  }
  const state = running.statusState;
  if (state?.activityLabel === "interrupted" && state.localOverrideAtMs != null) {
    lifecycle = markInterruptRequested(lifecycle, state.localOverrideAtMs);
  } else if (state?.phase === "done") {
    // Legacy activity "done" means the turn ended, not that completion
    // evidence was recorded. Hydrate as Herdr-style waiting and let the
    // preserved watcher consume sidecar/sentinel evidence.
    const observedAt = state.lastActivityAtMs ?? running.startTime;
    lifecycle = observePaneInspection(
      lifecycle,
      { kind: "present", observedAt, agentStatus: "done" },
      observedAt,
    );
  } else if (state?.phase === "active" || state?.phase === "waiting" || state?.phase === "starting") {
    lifecycle = observeActivity(lifecycle, {
      ok: true,
      activity: {
        version: 1,
        runningChildId: running.id,
        createdAt: running.startTime,
        updatedAt: state.lastActivityAtMs ?? running.startTime,
        sequence: state.lastActivitySequence ?? 0,
        latestEvent: state.latestEvent === "agent_end" ? "agent_end" : "agent_start",
        phase: state.phase,
        agentActive: state.phase === "active",
        turnActive: state.phase === "active",
        providerActive: false,
        toolActive: state.activeScope === "tool",
        ...(state.activeScope ? { activeScope: state.activeScope as any } : {}),
        ...(state.activeSinceMs != null ? { activeSince: state.activeSinceMs } : {}),
        ...(state.waitingSinceMs != null ? { waitingSince: state.waitingSinceMs } : {}),
        ...(state.activityLabel && state.activeScope === "tool" ? { toolName: state.activityLabel } : {}),
      },
    }, state.lastActivityAtMs ?? running.startTime);
  } else if (state?.hasActivitySnapshots === false || running.startTime) {
    // Pre-lifecycle Pi agents without a known phase still get a running process.
    lifecycle = markProcessRunning(lifecycle, running.startTime);
  }
  running.lifecycle = lifecycle;
  return lifecycle;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  ensureLifecycle(running);
  const driver = getHarnessDriver(running.cli);
  if (!driver.hasActivitySnapshots) return;

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) running.activity = read.activity;
  running.lifecycle = observeActivity(ensureLifecycle(running), read, observedAt);
}

function resolveInterruptTarget(params: { id?: string; name?: string }):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedId = params.id?.trim();
  if (requestedId) {
    const running = runningSubagents.get(requestedId);
    return running ? { running } : { error: `No running subagent with id "${requestedId}".` };
  }

  const requestedName = params.name?.trim();
  if (!requestedName) {
    return { error: "Provide a running subagent id or exact display name." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    return { error: `No running subagent named "${requestedName}".` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

function requestSubagentInterrupt(
  running: RunningSubagent,
  interruptPaneKey: (surface: string) => void = interruptPane,
): { ok: true } | { error: string } {
  try {
    interruptPaneKey(running.surface);
    return { ok: true };
  } catch (error: any) {
    return {
      error:
        `Failed to send Escape to subagent "${running.name}" via herdr: ` +
        `${error?.message ?? String(error)}`,
    };
  }
}

function handleSubagentInterrupt(
  params: { id?: string; name?: string },
  interruptPaneKey: (surface: string) => void = interruptPane,
) {
  const resolved = resolveInterruptTarget(params);
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  const driver = getHarnessDriver(running.cli);
  if (!driver.supportsTurnInterrupt) {
    return {
      content: [{
        type: "text" as const,
        text:
          `Turn-only Escape interrupt is currently supported only for Pi-backed subagents. ${driver.name}-backed semantics have not been verified yet.`,
      }],
      details: {
        error: `${running.cli ?? "external"} interrupt unsupported`,
        id: running.id,
        name: running.name,
      },
    };
  }

  const now = Date.now();
  observeRunningSubagent(running, now);

  const interruption = requestSubagentInterrupt(running, interruptPaneKey);
  if ("error" in interruption) {
    return {
      content: [{ type: "text" as const, text: interruption.error }],
      details: { error: interruption.error, id: running.id, name: running.name },
    };
  }

  running.lifecycle = markInterruptRequested(ensureLifecycle(running), now);
  updateWidget();

  return {
    content: [{ type: "text" as const, text: `Interrupt requested for subagent "${running.name}".` }],
    details: { id: running.id, name: running.name, status: "interrupt_requested" },
  };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!config.status.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      // Dual-writes lifecycle + statusState for reload hydration; steers use lifecycle only.
      observeRunningSubagent(running, now);
      const projection = projectLifecycle(ensureLifecycle(running), now);
      const transition = lifecycleTransition(running.lastProjectedKind, projection.kind);
      if (running.lastProjectedKind !== projection.kind) {
        shouldRefreshWidget = true;
      }
      running.lastProjectedKind = projection.kind;

      // Interactive subagents (long-running, user-driven) intentionally don't
      // wake the parent session on stalled/recovered transitions — the user is
      // working in the subagent's pane, and a steer message here would burn an
      // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
      if (transition && !running.interactive) {
        transitionLines.push(
          formatLifecycleTransitionLine(
            normalizeStatusName(running.name),
            projection,
            transition,
            now,
            running.startTime,
            formatElapsedDuration,
          ),
        );
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, config.status.lineLimit);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, config.status.lineLimit),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

function resolveResumeLaunchBehavior(params: { autoExit?: boolean }): { autoExit: boolean; interactive: boolean } {
  const autoExit = params.autoExit ?? true;
  return { autoExit, interactive: !autoExit };
}

export const __test__ = {
  borderLine,
  getShellReadyDelayMs,
  renderSubagentWidgetLines,
  loadAgentDefaults,
  discoverAgentDefinitions,
  buildAvailableAgentCatalog,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveAutoExit,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  buildPiPromptArgs,
  observeRunningSubagent,
  resolveDenyTools,
  resolveInterruptTarget,
  requestSubagentInterrupt,
  handleSubagentInterrupt,
  resolveResultPresentation,
  resolveResumeLaunchBehavior,
  runningSubagents,
  formatElapsed,
  launchQueue,
  prepareResumeLaunch,
  startPreparedLaunch,
  scheduleLaunch,
  pumpLaunchQueue,
  applyNestedSpawnPolicy,
  isNestedSpawningBlocked,
  parseMaxConcurrentInput,
  parseOnOff,
  subagentSettingsCompletions,
  runSubagentSettingsCommand,
  describeSubagentSettings,
  concurrencyGuideline,
  config,
};

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget(); // immediate first render
  widgetInterval = setInterval(() => {
    updateWidget();
  }, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

interface LaunchContext {
  sessionManager: { getSessionFile(): string | null; getSessionId(): string; getSessionDir(): string };
  cwd: string;
  model?: { provider: string; id: string };
  modelRegistry: {
    find(provider: string, modelId: string): any;
    getAvailable?: () => any[];
    getAll?: () => any[];
    hasConfiguredAuth?: (model: any) => boolean;
  };
}

function safeLaunchName(name: string, fallback: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || fallback;
}

/**
 * Resolve everything a spawn needs from the tool call's context: runtime plan,
 * session paths, seeded session, deny set, harness command, and tool policy.
 * Synchronous and ctx-free in its result, so the launch can be queued.
 */
function prepareSubagentLaunch(
  params: typeof SubagentParams.static,
  ctx: LaunchContext,
  parentThinking: ThinkingLevel,
  // An agent name with no definition intentionally falls back to a plain spawn without a role.
  agentDefs: AgentDefaults | null = params.agent ? loadAgentDefaults(params.agent) : null,
): PreparedLaunch {
  const id = Math.random().toString(16).slice(2, 10);

  if (!ctx.model) throw new Error("Subagent launch requires a resolved parent model");
  const runtimePlan = resolveRuntimePlan(
    { model: params.model, thinking: params.thinking },
    {
      model: resolveModelDefault(params.agent, agentDefs?.model, config.models),
      thinking: agentDefs?.thinking,
    },
    { provider: ctx.model.provider, modelId: ctx.model.id, thinking: parentThinking },
    wrapPiModelRegistry(ctx.modelRegistry),
  );
  const effectiveThinking = runtimePlan.thinking;
  const effectiveAutoExit = resolveEffectiveAutoExit(params, agentDefs);
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const cliId = agentDefs?.cli ?? "pi";
  const driver = getHarnessDriver(cliId);
  const sessionDir = getSessionDirFor(
    targetCwdForSession,
    effectiveAgentDir,
    driver.id === "pi" && config.behavior.separateChildSessions,
  );

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(realpathSync(sessionDir), `${timestamp}_${uuid}.jsonl`);

  driver.validateRuntimePlan?.(runtimePlan, parentThinking);

  const launchBehavior = resolveLaunchBehavior(params, agentDefs);

  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  }

  const activityFile = getSubagentActivityFile(artifactDir, id);
  if (driver.hasActivitySnapshots) {
    mkdirSync(dirname(activityFile), { recursive: true });
  }
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = effectiveAutoExit
    ? "Complete your task autonomously."
    : "Complete your task. When finished, call the subagent_done tool. The user can interact with you at any time.";
  const summaryInstruction = effectiveAutoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before calling subagent_done or before the user exits) should summarize what you accomplished.";
  const denySet = applyNestedSpawnPolicy(childDeniedTools(resolveDenyTools(agentDefs)));
  // Agent role first, then the caller's systemPrompt appended — never one
  // silently dropping or replacing the other.
  const identity = combineSubagentIdentity(agentDefs?.body, params.systemPrompt);
  const systemPromptMode = agentDefs?.systemPromptMode;
  const identityInSystemPrompt = systemPromptMode && identity;
  const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
  const effectiveModel = driver.formatModel(runtimePlan);

  const built = driver.buildCommand({
    params: { ...params, id },
    agentDefs,
    runtimePlan,
    effectiveModel,
    effectiveThinking,
    parentThinking,
    artifactDir,
    sessionDir,
    subagentSessionFile,
    effectiveCwd,
    localAgentDir,
    effectiveAutoExit,
    effectiveInteractive,
    inheritsConversationContext,
    taskDelivery: launchBehavior.taskDelivery,
    denySet,
    activityFile,
    identity,
    identityInSystemPrompt: Boolean(identityInSystemPrompt),
    systemPromptMode,
    roleBlock,
    modeHint,
    summaryInstruction,
    subagentsDir: SUBAGENTS_DIR,
    shellQuote,
  });

  if (built.piToolPolicy) writePiToolPolicy(subagentSessionFile, built.piToolPolicy);

  const launchScriptName = `${safeLaunchName(params.name || "subagent", "subagent")}-${id}.sh`;

  return {
    kind: "spawn",
    id,
    name: params.name,
    task: params.task,
    agent: params.agent,
    cwd: targetCwdForSession,
    command: built.command,
    scriptPath: join(artifactDir, "subagent-scripts", launchScriptName),
    preamble: built.launchScriptPreamble?.join("\n"),
    sessionFile: built.sessionFile ?? subagentSessionFile,
    cli: built.cli,
    sentinelFile: built.sentinelFile,
    activityFile: driver.hasActivitySnapshots ? activityFile : undefined,
    hasActivitySnapshots: Boolean(driver.hasActivitySnapshots),
    interactive: effectiveInteractive,
    runtimePlan,
  };
}

/** Resolve a subagent_resume launch. See prepareSubagentLaunch. */
function prepareResumeLaunch(input: {
  name: string;
  message?: string;
  autoExit: boolean;
  interactive: boolean;
  sessionPath: string;
  policy: PiToolPolicy;
  sessionManager: { getSessionId(): string; getSessionDir(): string };
  cwd: string;
}): PreparedLaunch {
  const { name, message, autoExit, interactive, sessionPath, policy } = input;
  const id = Math.random().toString(16).slice(2, 10);

  const parts = buildPiSessionArgs(sessionPath, SUBAGENTS_DIR, policy.toolAllowlist, shellQuote);

  const artifactDir = getArtifactDir(input.sessionManager.getSessionDir(), input.sessionManager.getSessionId());
  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });

  if (message) {
    const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const resumeMsgFile = join(
      artifactDir,
      "subagent-resume",
      `${safeLaunchName(name, "resume")}-${msgTimestamp}.md`,
    );
    mkdirSync(dirname(resumeMsgFile), { recursive: true });
    writeFileSync(resumeMsgFile, message, "utf8");
    parts.push(shellQuote(`@${resumeMsgFile}`));
  }

  // Build env prefix — propagate PI_CODING_AGENT_DIR for config isolation
  const resumeEnvParts: string[] = [];
  if (process.env.PI_CODING_AGENT_DIR) {
    resumeEnvParts.push(`PI_CODING_AGENT_DIR=${shellQuote(process.env.PI_CODING_AGENT_DIR)}`);
  }
  resumeEnvParts.push(
    piDenyToolsAssignment(applyNestedSpawnPolicy(childDeniedTools(policy.denyTools)), shellQuote),
  );
  resumeEnvParts.push(`PI_SUBAGENT_NAME=${shellQuote(name)}`);
  if (policy.agent) {
    // Restores the self-spawn guard and the child's role label.
    resumeEnvParts.push(`PI_SUBAGENT_AGENT=${shellQuote(policy.agent)}`);
  }
  resumeEnvParts.push(`PI_SUBAGENT_SESSION=${shellQuote(sessionPath)}`);
  resumeEnvParts.push(`PI_SUBAGENT_ID=${shellQuote(id)}`);
  resumeEnvParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellQuote(activityFile)}`);
  if (autoExit) {
    resumeEnvParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
  }
  const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

  return {
    kind: "resume",
    id,
    name,
    task: message ?? "resumed session",
    agent: policy.agent,
    cwd: input.cwd,
    command: `${resumeEnvPrefix}${parts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`,
    scriptPath: join(
      artifactDir,
      "subagent-scripts",
      `${safeLaunchName(name, "resume")}-resume-${Date.now()}.sh`,
    ),
    sessionFile: sessionPath,
    activityFile,
    hasActivitySnapshots: true,
    interactive,
    resumeSessionPath: sessionPath,
  };
}

/**
 * Open the pane for a prepared launch and register it as running. The slot
 * reservation is handed over to the running entry in one synchronous step,
 * so the concurrency count never double-counts or drops the launch.
 */
async function startPreparedLaunch(
  prepared: PreparedLaunch,
  releaseReservation: () => void = () => {},
): Promise<RunningSubagent> {
  // Count resume baseline entries before the child can append anything.
  const resumeBaseline = prepared.resumeSessionPath
    ? {
        sessionPath: prepared.resumeSessionPath,
        entryCountBefore: getNewEntries(prepared.resumeSessionPath, 0).length,
      }
    : undefined;
  const startTime = Date.now();

  const surface = await launchSubagentTerminal({
    name: prepared.name,
    task: prepared.task,
    cwd: prepared.cwd,
    layout: resolveSubagentLayout(),
    command: prepared.command,
    scriptPath: prepared.scriptPath,
    preamble: prepared.preamble,
  });

  const running: RunningSubagent = {
    id: prepared.id,
    name: prepared.name,
    task: prepared.task,
    agent: prepared.agent,
    surface,
    startTime,
    sessionFile: prepared.sessionFile,
    launchScriptFile: prepared.scriptPath,
    cli: prepared.cli,
    sentinelFile: prepared.sentinelFile,
    interactive: prepared.interactive,
    runtimePlan: prepared.runtimePlan,
    activityFile: prepared.activityFile,
    lifecycle: prepared.hasActivitySnapshots
      ? createLifecycle(startTime)
      : markProcessRunning(createLifecycle(startTime), Date.now()),
    ...(resumeBaseline ? { resumeBaseline } : {}),
  };

  releaseReservation();
  runningSubagents.set(running.id, running);
  return running;
}

/** Idempotent release for a slot already reserved in launchQueue. */
function holdReservation(): () => void {
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    releaseSlot(launchQueue);
  };
}

function drainLaunchQueue(): void {
  (runtime.pumpLaunchQueue ?? pumpLaunchQueue)();
}

/** Start queued launches while the concurrency limit has room. */
function pumpLaunchQueue(): void {
  const startable = takeStartable(launchQueue, config.behavior.maxConcurrent, runningSubagents.size);
  if (startable.length === 0) return;
  for (const item of startable) {
    const release = holdReservation();
    startPreparedLaunch(item.prepared, release)
      .then((running) => attachWatcher(running, runtime.pi))
      .catch((error) => reportQueuedStartFailure(item.prepared, error))
      .finally(() => {
        release();
        drainLaunchQueue();
      });
  }
  updateWidget();
}
runtime.pumpLaunchQueue = pumpLaunchQueue;

type ScheduledLaunch =
  | { status: "started"; running: RunningSubagent }
  | { status: "queued"; position: number; limit: number | null };

/** Start now if a slot is free and nothing is waiting; otherwise queue (FIFO). */
async function scheduleLaunch(prepared: PreparedLaunch, api: ExtensionAPI): Promise<ScheduledLaunch> {
  const limit = config.behavior.maxConcurrent;
  if (!tryReserveDirectSlot(launchQueue, limit, runningSubagents.size)) {
    const position = enqueue(launchQueue, { prepared, enqueuedAt: Date.now() });
    startWidgetRefresh();
    updateWidget();
    return { status: "queued", position, limit };
  }
  const release = holdReservation();
  try {
    const running = await startPreparedLaunch(prepared, release);
    attachWatcher(running, api);
    return { status: "started", running };
  } finally {
    release();
    drainLaunchQueue();
  }
}

function attachWatcher(running: RunningSubagent, api: ExtensionAPI | undefined): void {
  // A separate AbortController for the watcher (the tool's signal completes when we return).
  const watcherAbort = new AbortController();
  running.abortController = watcherAbort;

  // Start widget refresh and status supervision when the first agent launches
  startWidgetRefresh();
  const statusApi = runtime.pi ?? api;
  if (statusApi) startStatusRefresh(statusApi);

  // Fire-and-forget: watch in background and deliver the result as a steer.
  watchSubagent(running, watcherAbort.signal)
    .then((result) => deliverSubagentResult(running, result, api))
    .catch((error) => deliverSubagentError(running, error, api));
}

function releaseRunning(running: RunningSubagent): void {
  runningSubagents.delete(running.id);
  updateWidget();
  drainLaunchQueue();
}

/** Record the delivery decision and free the slot. Returns whether to send. */
function claimDelivery(running: RunningSubagent): boolean {
  if (!shouldDeliverSubagentCompletion(running)) {
    running.lifecycle = markDelivery(running.lifecycle, "suppressed");
    releaseRunning(running);
    return false;
  }
  running.lifecycle = markDelivery(running.lifecycle, "delivered");
  releaseRunning(running);
  return true;
}

function resumeSummary(running: RunningSubagent, result: SubagentResult): string {
  const baseline = running.resumeBaseline!;
  let entries: ReturnType<typeof getNewEntries> = [];
  try {
    entries = getNewEntries(baseline.sessionPath, baseline.entryCountBefore);
  } catch {}
  return findLastAssistantMessage(entries) ??
    (result.errorMessage
      ? `Subagent error: ${result.errorMessage}`
      : result.exitCode !== 0
        ? `Resumed session exited with code ${result.exitCode}`
        : "Resumed session exited without new output");
}

function deliverSubagentResult(
  running: RunningSubagent,
  result: SubagentResult,
  api: ExtensionAPI | undefined,
): void {
  if (!claimDelivery(running)) return;
  const completionApi = selectCompletionApi(api, runtime.pi);
  const agentDetail = running.agent ? { agent: running.agent } : {};

  if (result.ping) {
    // Subagent is requesting help — steer a ping message with session path for resume
    const sessionFile = running.resumeBaseline?.sessionPath ?? result.sessionFile;
    const sessionRef = `\n\nSession: ${sessionFile}\nResume: pi --session ${sessionFile}`;
    completionApi?.sendMessage(
      {
        customType: "subagent_ping",
        content: `Sub-agent "${result.ping.name}" needs help (${formatElapsed(result.elapsed)}):\n\n${result.ping.message}${sessionRef}`,
        display: true,
        details: {
          name: result.ping.name,
          message: result.ping.message,
          ...agentDetail,
          sessionFile,
        },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
    return;
  }

  const presented: SubagentResult = running.resumeBaseline
    ? { ...result, summary: resumeSummary(running, result), sessionFile: running.resumeBaseline.sessionPath }
    : result;
  const basePresentation = resolveResultPresentation(presented, running.name);
  const presentation = running.runtimePlan?.runtimeMismatch
    ? `${basePresentation}\n\nRuntime warning: ${running.runtimePlan.runtimeMismatch}`
    : basePresentation;

  completionApi?.sendMessage(
    {
      customType: "subagent_result",
      content: presentation,
      display: true,
      details: {
        name: running.name,
        task: running.task,
        ...agentDetail,
        exitCode: presented.exitCode,
        elapsed: presented.elapsed,
        sessionFile: presented.sessionFile,
        ...(presented.errorMessage ? { errorMessage: presented.errorMessage } : {}),
        ...(presented.claudeSessionId ? { claudeSessionId: presented.claudeSessionId } : {}),
        ...(running.runtimePlan ? { runtimePlan: running.runtimePlan } : {}),
      },
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

function deliverSubagentError(running: RunningSubagent, error: any, api: ExtensionAPI | undefined): void {
  if (!claimDelivery(running)) return;
  const message = error?.message ?? String(error);
  selectCompletionApi(api, runtime.pi)?.sendMessage(
    {
      customType: "subagent_result",
      content: running.resumeBaseline
        ? `Resume error: ${message}`
        : `Sub-agent "${running.name}" error: ${message}`,
      display: true,
      details: { name: running.name, task: running.task, error: error?.message },
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

/** A queued launch was promised a result; report a failed start as one. */
function reportQueuedStartFailure(prepared: PreparedLaunch, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  updateWidget();
  runtime.pi?.sendMessage(
    {
      customType: "subagent_result",
      content: `Queued sub-agent "${prepared.name}" failed to start: ${message}`,
      display: true,
      details: {
        name: prepared.name,
        task: prepared.task,
        ...(prepared.agent ? { agent: prepared.agent } : {}),
        exitCode: 1,
        error: message,
      },
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

function queuedLaunchText(name: string, position: number, limit: number | null): string {
  const running = runningSubagents.size;
  const limitText = limit == null ? "" : ` (limit ${limit} concurrent, ${running} running)`;
  return (
    `Sub-agent "${name}" is queued at position ${position}${limitText}. ` +
    `It will start automatically when a slot frees up, and its result will be delivered to you ` +
    `automatically as a steer message when it finishes. Do NOT generate or assume any results. ` +
    `Until then, move on to other work or tell the user you're waiting.`
  );
}

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts
 * the summary from the session file, cleans up the surface,
 * and removes the entry from runningSubagents.
 */
async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

  try {
    const result = await waitForCompletion(signal, {
      intervalMs: 1000,
      sessionFile,
      sentinelFile: running.sentinelFile,
      readTerminalTail: () => readPaneAsync(surface, 5),
      inspectPane: async () => inspectPane(surface),
      onPaneInspection: (inspection: PaneInspection, observedAt: number) => {
        ensureLifecycle(running);
        running.lifecycle = observePaneInspection(running.lifecycle, inspection, observedAt);
        updateWidget();
      },
      onTick() {
        observeRunningSubagent(running);
      },
    });

    const detectedAt = Date.now();
    running.lifecycle = markCompletionDetected(running.lifecycle, result, detectedAt);
    updateWidget();
    const elapsed = Math.floor((detectedAt - startTime) / 1000);

    const driver = getHarnessDriver(running.cli);
    if (driver.extractResult) {
      const extracted = await driver.extractResult({
        running,
        completionResult: result,
        surface,
        readPane,
        closePane,
        artifactDir: dirname(running.launchScriptFile ?? running.sessionFile),
      });

      if (extracted) {
        if (result.keepOpen !== true) closePane(surface);
        running.lifecycle = result.exitCode === 0
          ? markCompleted(running.lifecycle, Date.now())
          : markFailed(running.lifecycle, result.errorMessage ?? extracted.summary, Date.now(), result.exitCode);

        return {
          name,
          task,
          summary: extracted.summary,
          exitCode: result.exitCode,
          elapsed,
          ...(extracted.sessionId ? { claudeSessionId: extracted.sessionId } : {}),
          ...extracted.details,
          keepOpen: result.keepOpen,
        };
      }
    }

    // Pi subagent result extraction
    let summary: string;
    if (existsSync(sessionFile)) {
      const allEntries = getNewEntries(sessionFile, 0);
      const observed = findObservedSessionRuntime(allEntries);
      if (running.runtimePlan && observed.provider && observed.modelId) {
        const observedModel = `${observed.provider}/${observed.modelId}`;
        const observedThinking =
          observed.thinking === "off" ||
          observed.thinking === "minimal" ||
          observed.thinking === "low" ||
          observed.thinking === "medium" ||
          observed.thinking === "high" ||
          observed.thinking === "xhigh" ||
          observed.thinking === "max"
            ? observed.thinking
            : undefined;
        const mismatch = observedModel !== running.runtimePlan.model
          ? `Resolved model ${running.runtimePlan.model} but child reported ${observedModel}`
          : undefined;
        running.runtimePlan = {
          ...running.runtimePlan,
          ...(observedThinking ? { thinking: observedThinking } : {}),
          observed: {
            model: observedModel,
            ...(observedThinking ? { thinking: observedThinking } : {}),
          },
          ...(mismatch ? { runtimeMismatch: mismatch } : {}),
        };
      }
      summary =
        findLastAssistantMessage(allEntries) ??
        (result.errorMessage
          ? `Subagent error: ${result.errorMessage}`
          : result.exitCode !== 0
            ? `Sub-agent exited with code ${result.exitCode}`
            : "Sub-agent exited without output");
    } else {
      summary = result.errorMessage
        ? `Subagent error: ${result.errorMessage}`
        : result.exitCode !== 0
          ? `Sub-agent exited with code ${result.exitCode}`
          : "Sub-agent exited without output";
    }

    if (result.keepOpen !== true) closePane(surface);
    running.lifecycle = result.exitCode === 0
      ? markCompleted(running.lifecycle, Date.now())
      : markFailed(running.lifecycle, result.errorMessage ?? summary, Date.now(), result.exitCode);

    return {
      name,
      task,
      summary,
      sessionFile,
      exitCode: result.exitCode,
      elapsed,
      keepOpen: result.keepOpen,
      ping: result.ping,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    };
  } catch (err: any) {
    try {
      closePane(surface);
    } catch {}
    running.lifecycle = markFailed(
      running.lifecycle,
      signal.aborted ? "Subagent cancelled." : err?.message ?? String(err),
      Date.now(),
      1,
    );
    updateWidget();

    if (signal.aborted) {
      return {
        name,
        task,
        summary: "Subagent cancelled.",
        exitCode: 1,
        elapsed: Math.floor((Date.now() - startTime) / 1000),
        error: "cancelled",
        sessionFile,
      };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
    };
  }
}

function renderQueuedResult(name: string, position: unknown, theme: any) {
  const where = typeof position === "number" ? ` (#${position})` : "";
  return new Text(
    theme.fg("accent", "▸") +
      " " +
      theme.fg("toolTitle", theme.bold(name)) +
      theme.fg("dim", ` — queued${where}`),
    0,
    0,
  );
}

const CONCURRENCY_GUIDELINE_PREFIX = "Concurrency limit:";

function concurrencyGuideline(limit: number): string {
  return (
    `${CONCURRENCY_GUIDELINE_PREFIX} at most ${limit} subagent${limit === 1 ? "" : "s"} run at once. ` +
    "Extra spawns are queued and start automatically when a slot frees; their results are still delivered automatically."
  );
}

// ── /subagent-settings ──

interface SettingsCommandContext {
  hasUI: boolean;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
    input(title: string, placeholder?: string): Promise<string | undefined>;
  };
}

const SETTINGS_USAGE =
  "Usage: /subagent-settings [show | max-concurrent <n|off> | nested-spawning <on|off>]";

type SettingsKey = "show" | "max-concurrent" | "nested-spawning";

const SETTINGS_KEY_ALIASES: Record<string, SettingsKey> = {
  show: "show",
  list: "show",
  "max-concurrent": "max-concurrent",
  maxconcurrent: "max-concurrent",
  max: "max-concurrent",
  limit: "max-concurrent",
  concurrency: "max-concurrent",
  "nested-spawning": "nested-spawning",
  nestedspawning: "nested-spawning",
  allownestedspawning: "nested-spawning",
  nested: "nested-spawning",
};

/** Parse a max-concurrent value: blank/0/off/unlimited → null, else a positive integer. */
function parseMaxConcurrentInput(raw: string): { value: number | null } | { error: string } {
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "0" || value === "off" || value === "none" || value === "unlimited") {
    return { value: null };
  }
  if (/^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return { value: parsed };
  }
  return { error: `Invalid max concurrent value "${raw.trim()}": use a positive integer, or 0/off for unlimited.` };
}

function parseOnOff(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase();
  if (["on", "true", "yes", "1", "enable", "enabled", "allow"].includes(value)) return true;
  if (["off", "false", "no", "0", "disable", "disabled", "deny"].includes(value)) return false;
  return undefined;
}

function formatMaxConcurrent(value: number | null): string {
  return value == null ? "unlimited" : String(value);
}

function describeSubagentSettings(): string {
  const queued = launchQueue.items.length;
  return [
    `Max concurrent subagents: ${formatMaxConcurrent(config.behavior.maxConcurrent)}` +
      ` (${runningSubagents.size} running${queued > 0 ? `, ${queued} queued` : ""})`,
    `Allow subagents to spawn subagents: ${config.behavior.allowNestedSpawning ? "on" : "off"}`,
    `Config: ${getSubagentConfigPath()}`,
  ].join("\n");
}

function subagentSettingsCompletions(prefix: string): AutocompleteItem[] | null {
  const tokens = prefix.trimStart().split(/\s+/);
  if (tokens.length <= 1) {
    const typed = (tokens[0] ?? "").toLowerCase();
    const items: AutocompleteItem[] = [
      { value: "show", label: "show", description: "Show current settings" },
      { value: "max-concurrent ", label: "max-concurrent", description: "Max subagents running at once (n or off)" },
      { value: "nested-spawning ", label: "nested-spawning", description: "Let subagents spawn subagents (on/off)" },
    ];
    const matches = items.filter((item) => item.label.startsWith(typed));
    return matches.length > 0 ? matches : null;
  }
  const key = SETTINGS_KEY_ALIASES[tokens[0].toLowerCase()];
  const typed = (tokens[1] ?? "").toLowerCase();
  const values = key === "max-concurrent"
    ? ["1", "2", "3", "4", "6", "8", "off"]
    : key === "nested-spawning"
      ? ["on", "off"]
      : [];
  const matches = values
    .filter((value) => value.startsWith(typed))
    .map((value) => ({ value: `${key} ${value}`, label: value }));
  return matches.length > 0 ? matches : null;
}

function applySubagentSetting(
  patch: Partial<Pick<BehaviorConfig, "maxConcurrent" | "allowNestedSpawning">>,
  ctx: SettingsCommandContext,
): boolean {
  try {
    updateSubagentConfig({ behavior: patch }, undefined, config);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return false;
  }

  const saved = `Saved to ${getSubagentConfigPath()}.`;
  if ("maxConcurrent" in patch) {
    // A raised (or removed) limit may let queued launches start now.
    drainLaunchQueue();
    updateWidget();
    ctx.ui.notify(`Max concurrent subagents: ${formatMaxConcurrent(config.behavior.maxConcurrent)}. ${saved}`, "info");
  }
  if ("allowNestedSpawning" in patch) {
    ctx.ui.notify(
      `Allow subagents to spawn subagents: ${config.behavior.allowNestedSpawning ? "on" : "off"}. ` +
        `Applies to subagents started from now on. ${saved}`,
      "info",
    );
  }
  return true;
}

async function runSubagentSettingsMenu(ctx: SettingsCommandContext): Promise<void> {
  for (;;) {
    const maxLabel = `Max concurrent subagents: ${formatMaxConcurrent(config.behavior.maxConcurrent)}`;
    const nestedLabel = `Allow subagents to spawn subagents: ${config.behavior.allowNestedSpawning ? "on" : "off"}`;
    const choice = await ctx.ui.select("Subagent settings", [maxLabel, nestedLabel, "Done"]);
    if (!choice || choice === "Done") return;

    if (choice === maxLabel) {
      const input = await ctx.ui.input(
        "Max concurrent subagents (positive number; blank, 0 or off = unlimited)",
        formatMaxConcurrent(config.behavior.maxConcurrent),
      );
      if (input === undefined) continue;
      const parsed = parseMaxConcurrentInput(input);
      if ("error" in parsed) {
        ctx.ui.notify(parsed.error, "error");
        continue;
      }
      applySubagentSetting({ maxConcurrent: parsed.value }, ctx);
    } else if (choice === nestedLabel) {
      applySubagentSetting({ allowNestedSpawning: !config.behavior.allowNestedSpawning }, ctx);
    }
  }
}

async function runSubagentSettingsCommand(args: string, ctx: SettingsCommandContext): Promise<void> {
  const [rawKey, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (!rawKey) {
    if (ctx.hasUI) {
      await runSubagentSettingsMenu(ctx);
    } else {
      ctx.ui.notify(describeSubagentSettings(), "info");
    }
    return;
  }

  const key = SETTINGS_KEY_ALIASES[rawKey.toLowerCase()];
  const value = rest.join(" ");
  if (key === "show") {
    ctx.ui.notify(describeSubagentSettings(), "info");
    return;
  }
  if (key === "max-concurrent") {
    if (!value) {
      ctx.ui.notify(SETTINGS_USAGE, "warning");
      return;
    }
    const parsed = parseMaxConcurrentInput(value);
    if ("error" in parsed) {
      ctx.ui.notify(parsed.error, "error");
      return;
    }
    applySubagentSetting({ maxConcurrent: parsed.value }, ctx);
    return;
  }
  if (key === "nested-spawning") {
    const enabled = parseOnOff(value);
    if (enabled === undefined) {
      ctx.ui.notify(SETTINGS_USAGE, "warning");
      return;
    }
    applySubagentSetting({ allowNestedSpawning: enabled }, ctx);
    return;
  }
  ctx.ui.notify(SETTINGS_USAGE, "warning");
}

export default function subagentsExtension(pi: ExtensionAPI) {
  runtime.pi = pi;

  // Tools denied via PI_DENY_TOOLS env var (set by parent agent based on frontmatter)
  const deniedTools = childDeniedTools();
  // Child subagents cannot spawn further subagents unless the config allows it.
  const blockNestedSpawning = isNestedSpawningBlocked();
  const shouldRegister = (name: string) =>
    !deniedTools.has(name) && !(blockNestedSpawning && SPAWNING_TOOLS.has(name));
  const subagentToolAvailable = shouldRegister("subagent");

  // Capture the UI context for widget updates and restore presentation for
  // subagents whose watchers survived a reload.
  pi.on("session_start", (_event, ctx) => {
    runtime.latestCtx = ctx;
    if (configLoadError && !configWarningShown) {
      configWarningShown = true;
      try {
        ctx.ui.notify(`${configLoadError}. Subagents are using default settings until it is fixed.`, "warning");
      } catch {}
    }
    runtime.modelCatalog = buildAuthenticatedModelCatalog(
      wrapPiModelRegistry(ctx.modelRegistry),
      24,
      ctx.scopedModels.map(({ model }) => model),
    );
    runtime.agentCatalog = buildAvailableAgentCatalog(
      discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation),
    );
    if (runningSubagents.size > 0 || launchQueue.items.length > 0) {
      startWidgetRefresh();
      if (runningSubagents.size > 0) startStatusRefresh(pi);
      updateWidget();
    }
  });

  pi.on("before_agent_start", (event) => {
    if (!subagentToolAvailable) return;
    const guidelines = event.systemPromptOptions.toolGuidelines.subagent ??= [];
    for (const catalog of [runtime.agentCatalog, runtime.modelCatalog]) {
      if (catalog && !guidelines.includes(catalog)) guidelines.push(catalog);
    }
    // Replace any stale limit line so a changed setting takes effect.
    for (let i = guidelines.length - 1; i >= 0; i--) {
      if (guidelines[i].startsWith(CONCURRENCY_GUIDELINE_PREFIX)) guidelines.splice(i, 1);
    }
    const limit = config.behavior.maxConcurrent;
    if (limit != null) guidelines.push(concurrencyGuideline(limit));
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", (event, _ctx) => {
    // Preserved watchers must not touch a ctx that is about to go stale.
    runtime.latestCtx = undefined;
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
      (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    }

    cleanupSubagentsForShutdown((event as any).reason, runningSubagents, launchQueue);
  });

  // ── subagent tool ──
  if (shouldRegister("subagent"))
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Spawn a sub-agent in a dedicated terminal. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Spawn a sub-agent in a dedicated terminal. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptGuidelines: subagentRoutingGuidelines,
      parameters: SubagentParams,

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        // Validate prerequisites
        if (!isTerminalAvailable()) {
          return muxUnavailableResult();
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // Launch the subagent (creates pane, sends command)
        const parentThinking = pi.getThinkingLevel();
        if (
          parentThinking !== "off" &&
          parentThinking !== "minimal" &&
          parentThinking !== "low" &&
          parentThinking !== "medium" &&
          parentThinking !== "high" &&
          parentThinking !== "xhigh" &&
          parentThinking !== "max"
        ) {
          throw new Error(`Unsupported parent thinking level: ${parentThinking}`);
        }
        const prepared = prepareSubagentLaunch(params, ctx, parentThinking);
        const scheduled = await scheduleLaunch(prepared, pi);
        if (scheduled.status === "queued") {
          return {
            content: [
              { type: "text", text: queuedLaunchText(params.name, scheduled.position, scheduled.limit) },
            ],
            details: {
              id: prepared.id,
              name: params.name,
              task: params.task,
              agent: params.agent,
              sessionFile: prepared.sessionFile,
              launchScriptFile: prepared.scriptPath,
              model: prepared.runtimePlan?.model,
              thinking: prepared.runtimePlan?.thinking,
              runtimePlan: prepared.runtimePlan,
              status: "queued",
              position: scheduled.position,
              limit: scheduled.limit,
            },
          };
        }
        const running = scheduled.running;

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched and is now running in the background. ` +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.`,
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            launchScriptFile: running.launchScriptFile,
            model: running.runtimePlan?.model,
            thinking: running.runtimePlan?.thinking,
            runtimePlan: running.runtimePlan,
            status: "started",
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const name = typeof partialArgs.name === "string" && partialArgs.name ? partialArgs.name : "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        const agent = typeof partialArgs.agent === "string" && partialArgs.agent
          ? theme.fg("dim", ` (${partialArgs.agent})`)
          : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${partialArgs.cwd}`)
          : "";
        let text =
          "▸ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        if (details?.status === "queued") return renderQueuedResult(name, details.position, theme);

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          const runtime = details?.model
            ? ` — ${details.model}${details.thinking ? ` · ${details.thinking}` : ""}`
            : " — started";
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", runtime),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagent_interrupt tool ──
  if (shouldRegister("subagent_interrupt"))
    pi.registerTool({
      name: "subagent_interrupt",
      label: "Interrupt Subagent",
      description:
        "Send Escape to the active turn of a currently running Pi-backed subagent. " +
        "The child pane, session, watcher, and running entry remain alive; this returns only a local acknowledgement " +
        "and does not emit a subagent_result solely because of this request.",
      promptSnippet:
        "Send Escape to the active turn of a currently running Pi-backed subagent. " +
        "The child pane, session, watcher, and running entry remain alive; this returns only a local acknowledgement " +
        "and does not emit a subagent_result solely because of this request.",
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: "Exact running subagent id" })),
        name: Type.Optional(Type.String({ description: "Exact running subagent display name" })),
      }),

      async execute(_toolCallId, params) {
        return handleSubagentInterrupt(params);
      },

      renderCall(args, theme) {
        const target = args.id ? `${args.id}` : args.name ?? "(unknown)";
        return new Text(
          theme.fg("accent", "▸") +
            " " +
            theme.fg("toolTitle", theme.bold(target)) +
            theme.fg("dim", " — interrupt turn"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        if (details?.status === "interrupt_requested") {
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? details.id ?? "subagent")) +
              theme.fg("dim", " — interrupt requested"),
            0,
            0,
          );
        }

        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagents_list tool ──
  if (shouldRegister("subagents_list"))
    pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  // ── subagent_resume tool ──
  if (shouldRegister("subagent_resume"))
    pi.registerTool({
      name: "subagent_resume",
      label: "Resume Subagent",
      description:
        "Resume a previous sub-agent session in a new terminal. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT poll for status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate or assume results. After resuming, either end your turn or work on other independent tasks; the harness will wake you when the result is ready. " +
        "Use when a sub-agent was cancelled or needs follow-up work.",
      promptSnippet:
        "Resume a previous sub-agent session in a new terminal. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT poll for status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate or assume results. After resuming, either end your turn or work on other independent tasks; the harness will wake you when the result is ready. " +
        "Use when a sub-agent was cancelled or needs follow-up work.",
      parameters: Type.Object({
        sessionPath: Type.String({ description: "Path to the session .jsonl file to resume" }),
        name: Type.Optional(
          Type.String({ description: "Display name for the terminal tab. Default: 'Resume'" }),
        ),
        message: Type.Optional(
          Type.String({
            description: "Optional message to send after resuming (e.g. follow-up instructions)",
          }),
        ),
        autoExit: Type.Optional(
          Type.Boolean({
            description:
              "Whether the resumed session should automatically exit after completing its response. Defaults to true for autonomous follow-up work; set false for interactive resumed sessions.",
          }),
        ),
      }),

      renderCall(args, theme) {
        const name = args.name ?? "Resume";
        const text =
          "▸ " +
          theme.fg("toolTitle", theme.bold(name)) +
          theme.fg("dim", " — resuming session");
        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "Resume";

        if (details?.status === "queued") return renderQueuedResult(name, details.position, theme);

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const name = params.name ?? "Resume";
        const { autoExit, interactive } = resolveResumeLaunchBehavior(params);

        if (!isTerminalAvailable()) {
          return muxUnavailableResult();
        }

        if (!existsSync(params.sessionPath)) {
          return {
            content: [
              { type: "text", text: `Error: session file not found: ${params.sessionPath}` },
            ],
            details: { error: "session not found" },
          };
        }

        let sessionPath: string;
        let policy: PiToolPolicy;
        try {
          sessionPath = realpathSync(params.sessionPath);
          policy = readPiToolPolicy(sessionPath);
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text }],
            details: { error: "tool policy" },
          };
        }

        const prepared = prepareResumeLaunch({
          name,
          message: params.message,
          autoExit,
          interactive,
          sessionPath,
          policy,
          sessionManager: ctx.sessionManager,
          cwd: ctx.cwd,
        });
        const scheduled = await scheduleLaunch(prepared, pi);

        if (scheduled.status === "queued") {
          return {
            content: [
              { type: "text", text: queuedLaunchText(name, scheduled.position, scheduled.limit) },
            ],
            details: {
              id: prepared.id,
              name,
              sessionPath,
              launchScriptFile: prepared.scriptPath,
              status: "queued",
              position: scheduled.position,
              limit: scheduled.limit,
            },
          };
        }

        return {
          content: [{ type: "text", text: `Session "${name}" resumed.` }],
          details: {
            id: prepared.id,
            name,
            sessionPath,
            launchScriptFile: prepared.scriptPath,
            status: "started",
          },
        };
      },
    });

  // Spawn-driving commands only make sense where the subagent tool exists.
  // /iterate command — fork the session into a subagent
  if (subagentToolAvailable) pi.registerCommand("iterate", {
    description: "Fork session into a subagent for focused work (bugfixes, iteration)",
    handler: async (args, _ctx) => {
      const task = args.trim() || "";
      const toolCall = task
        ? `Use subagent to fork an interactive session. fork: true, interactive: true, name: "Iterate", task: ${JSON.stringify(task)}`
        : `Use subagent to fork an interactive session. fork: true, interactive: true, name: "Iterate", task: "The user wants to do some hands-on work. Help them with whatever they need."`;
      pi.sendUserMessage(toolCall);
    },
  });

  // /subagent command — spawn a subagent by name
  if (subagentToolAvailable) pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`,
          "error",
        );
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const failed = exitCode !== 0 || !!errorMessage;
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const icon = failed
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const status = errorMessage
          ? "failed (provider/agent error)"
          : failed
            ? `failed (exit ${exitCode})`
            : "completed";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";

        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "—")} ${status} ${theme.fg("dim", `(${elapsed})`)}`;
        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove session ref and leading label for display)
        const summary = rawContent
          .replace(/\n\nSession: .+\nResume: .+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error — auto-retry exhausted\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.sessionFile) {
            contentLines.push("");
            contentLines.push(theme.fg("dim", `Session: ${details.sessionFile}`));
            contentLines.push(theme.fg("dim", `Resume:  pi --session ${details.sessionFile}`));
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_ping message renderer ──
  pi.registerMessageRenderer("subagent_ping", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— needs help")}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.message ?? "");
          if (details.sessionFile) {
            contentLines.push("");
            contentLines.push(theme.fg("dim", `Session: ${details.sessionFile}`));
          }
        } else {
          const preview = (details.message ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // /plan command — start the full planning workflow
  if (subagentToolAvailable) pi.registerCommand("plan", {
    description: "Start a planning session: /plan <what to build>",
    handler: async (args, ctx) => {
      const task = args.trim();
      if (!task) {
        ctx.ui.notify("Usage: /plan <what to build>", "warning");
        return;
      }

      // Load the plan skill from the subagents extension directory
      const planSkillPath = join(SUBAGENTS_DIR, "plan-skill.md");
      let content = readFileSync(planSkillPath, "utf8");
      content = content.replace(/^---\n[\s\S]*?\n---\n*/, "");
      pi.sendUserMessage(
        `<skill name="plan" location="${planSkillPath}">\n${content.trim()}\n</skill>\n\n${task}`,
      );
    },
  });

  // /subagent-settings — view and change concurrency and nesting settings.
  // Parent-only: a child's config edits would not reach the parent process.
  if (!process.env.PI_SUBAGENT_ID) pi.registerCommand("subagent-settings", {
    description: "Subagent settings: max concurrent subagents, nested spawning",
    getArgumentCompletions: subagentSettingsCompletions,
    handler: async (args, ctx) => {
      await runSubagentSettingsCommand(args, ctx);
    },
  });
}
