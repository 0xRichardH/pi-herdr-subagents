import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { describeDefaultRouting, resolveCliRouting } from "../pi-extension/subagents/cli-routing.ts";
import { parseDefaultsConfig, parseSubagentConfig, readConfigSource } from "../pi-extension/subagents/config.ts";
import {
  AgyHarnessDriver,
  AGY_PLUGIN_SOURCE,
  ensureAgyPlugin,
  getHarnessDriver,
  type SubagentLaunchContext,
} from "../pi-extension/subagents/harness/index.ts";
import type { SubagentResultContext } from "../pi-extension/subagents/harness/types.ts";

const hook = fileURLToPath(new URL("../pi-extension/subagents/agy-plugin/hooks/on-stop.sh", import.meta.url));

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function launchContext(overrides: Partial<SubagentLaunchContext> = {}): SubagentLaunchContext {
  return {
    params: { id: "abc12345", name: "Gemini", task: "Investigate the flaky test" },
    agentDefs: { name: "gemini", cli: "agy", cliModel: "gemini-4-hydrogen-high" },
    runtimePlan: {
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      model: "anthropic/claude-opus-5-5",
      thinking: "high",
      modelSource: "parent",
      thinkingSource: "parent",
    },
    effectiveModel: "claude-opus-5-5",
    effectiveThinking: "high",
    parentThinking: "high",
    artifactDir: "/tmp/artifacts",
    sessionDir: "/tmp/sessions",
    subagentSessionFile: "/tmp/sessions/child.jsonl",
    effectiveCwd: "/tmp/project",
    effectiveAutoExit: true,
    effectiveInteractive: false,
    inheritsConversationContext: false,
    taskDelivery: "direct",
    roleBlock: "\n\nYou are a careful investigator.",
    subagentsDir: "/tmp/subagents",
    shellQuote: (s: string) => `'${s.replace(/'/g, "'\\''")}'`,
    ...overrides,
  } as SubagentLaunchContext;
}

describe("CLI routing", () => {
  const defaults = { cli: "agy", cliModel: "gemini-4-hydrogen-high" };

  it("routes bare spawns to the default CLI instead of inheriting the parent model", () => {
    assert.deepEqual(resolveCliRouting({ inheritsConversationContext: false, defaults }), {
      cli: "agy",
      cliModel: "gemini-4-hydrogen-high",
      source: "default",
    });
  });

  it("keeps an explicitly chosen Pi model on Pi", () => {
    const routing = resolveCliRouting({
      explicitPiModel: "openai-codex/gpt-6.2-sol",
      inheritsConversationContext: false,
      defaults,
    });
    assert.deepEqual(routing, { cli: "pi", source: "pi" });
  });

  it("keeps full-context forks on Pi", () => {
    assert.equal(resolveCliRouting({ inheritsConversationContext: true, defaults }).cli, "pi");
  });

  it("lets an agent's own cli win, including an explicit cli: pi", () => {
    assert.deepEqual(
      resolveCliRouting({ agentCli: "claude", inheritsConversationContext: false, defaults }),
      { cli: "claude", cliModel: undefined, source: "agent" },
    );
    assert.equal(resolveCliRouting({ agentCli: "pi", inheritsConversationContext: false, defaults }).cli, "pi");
  });

  it("prefers an agent's cli-model over the default model", () => {
    const routing = resolveCliRouting({
      agentCliModel: "gemini-4-hydrogen-xhigh",
      inheritsConversationContext: false,
      defaults,
    });
    assert.equal(routing.cliModel, "gemini-4-hydrogen-xhigh");
  });

  it("inherits the parent runtime when no default CLI is configured", () => {
    assert.deepEqual(resolveCliRouting({ inheritsConversationContext: false, defaults: {} }), {
      cli: "pi",
      source: "pi",
    });
    assert.deepEqual(
      resolveCliRouting({ inheritsConversationContext: false, defaults: { cli: "pi" } }),
      { cli: "pi", source: "pi" },
    );
  });

  it("describes the routing to the orchestrator", () => {
    assert.match(describeDefaultRouting({}), /inherit the parent runtime/);
    const text = describeDefaultRouting(defaults);
    assert.match(text, /agy CLI \(gemini-4-hydrogen-high\)/);
    assert.match(text, /not the parent model/);
  });
});

describe("defaults config", () => {
  it("parses cli and cliModel", () => {
    assert.deepEqual(parseDefaultsConfig({ cli: " agy ", cliModel: "gemini-4-hydrogen-high" }, "x"), {
      cli: "agy",
      cliModel: "gemini-4-hydrogen-high",
    });
    assert.deepEqual(parseDefaultsConfig(undefined, "x"), {});
  });

  it("rejects unknown keys, empty values and a model without a cli", () => {
    assert.throws(() => parseDefaultsConfig({ cli: "agy", model: "x" }, "x"), /unsupported key/);
    assert.throws(() => parseDefaultsConfig({ cli: "" }, "x"), /defaults.cli must be a non-empty string/);
    assert.throws(() => parseDefaultsConfig({ cliModel: "x" }, "x"), /requires defaults.cli/);
    assert.throws(() => parseDefaultsConfig([], "x"), /defaults must be an object/);
  });

  it("is part of the full subagent config", () => {
    const config = parseSubagentConfig({ status: { enabled: true }, defaults: { cli: "agy" } });
    assert.deepEqual(config.defaults, { cli: "agy" });
  });

  it("reads the user config before the package config and example", () => {
    const dir = tempDir("agy-config-");
    try {
      const user = join(dir, "user.json");
      const pkg = join(dir, "config.json");
      const example = join(dir, "config.json.example");
      writeFileSync(example, "example");
      assert.equal(readConfigSource(pkg, example, user).raw, "example");
      writeFileSync(pkg, "package");
      assert.equal(readConfigSource(pkg, example, user).raw, "package");
      writeFileSync(user, "user");
      assert.deepEqual(readConfigSource(pkg, example, user), { sourcePath: user, raw: "user" });
      assert.equal(readConfigSource(pkg, example, null).raw, "package");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity CLI harness driver", () => {
  const driver = new AgyHarnessDriver(() => {});

  it("is registered as agy", () => {
    assert.equal(getHarnessDriver("agy").id, "agy");
    assert.equal(getHarnessDriver("AGY").name, "Antigravity CLI");
  });

  it("launches the interactive TUI with the hook env, CLI model and session-only trust", () => {
    const built = driver.buildCommand(launchContext());
    assert.equal(built.cli, "agy");
    assert.equal(built.sentinelFile, "/tmp/pi-agy-abc12345-done");
    assert.equal(built.displayModel, "gemini-4-hydrogen-high");
    assert.ok(
      built.command.startsWith(
        "cd '/tmp/project' && PI_AGY_SENTINEL='/tmp/pi-agy-abc12345-done' PI_AGY_AUTO_EXIT=1 " +
          "PI_AGY_EXIT_FILE='/tmp/sessions/child.jsonl.exit' PI_AGY_KEEP_OPEN=0 agy ",
      ),
      built.command,
    );
    assert.match(built.command, /--prompt-interactive '[^']*You are a careful investigator\.[^']*Investigate the flaky test/);
    assert.match(built.command, /--model 'gemini-4-hydrogen-high'/);
    assert.match(built.command, /--dangerously-skip-permissions/);
    assert.match(built.command, /--settings '\{"trustedWorkspaces":\["\/tmp\/project"/);
    assert.match(built.command, /; echo '__SUBAGENT_DONE_'\$\?'__'$/);
    // The parent's Pi model and inherited thinking are never forwarded to agy.
    assert.doesNotMatch(built.command, /claude-opus/);
    assert.doesNotMatch(built.command, /--effort/);
  });

  it("omits --model when no CLI model is set", () => {
    const built = driver.buildCommand(launchContext({ agentDefs: { name: "gemini", cli: "agy" } }));
    assert.doesNotMatch(built.command, /--model/);
    assert.equal(built.displayModel, "agy default");
  });

  it("forwards an explicit thinking override as --effort", () => {
    const context = launchContext({ effectiveThinking: "minimal" });
    context.runtimePlan = { ...context.runtimePlan, thinking: "minimal", thinkingSource: "agent" };
    assert.match(driver.buildCommand(context).command, /--effort low/);
  });

  it("passes the completion sidecar path and honors closeOnDone like subagent_done", () => {
    const closing = driver.buildCommand(launchContext({ closeOnDone: true }));
    assert.match(closing.command, /PI_AGY_EXIT_FILE='\/tmp\/sessions\/child\.jsonl\.exit'/);
    assert.match(closing.command, /PI_AGY_KEEP_OPEN=0/);
    assert.match(driver.buildCommand(launchContext({ closeOnDone: false })).command, /PI_AGY_KEEP_OPEN=1/);
    assert.match(driver.buildCommand(launchContext()).command, /PI_AGY_KEEP_OPEN=0/);
  });

  it("keeps non-auto-exit sessions open and does not mention Pi-only tools", () => {
    const built = driver.buildCommand(launchContext({ effectiveAutoExit: false }));
    assert.match(built.command, /PI_AGY_AUTO_EXIT=0/);
    assert.doesNotMatch(built.command, /subagent_done/);
  });

  it("installs the Stop-hook plugin before launch", () => {
    let installs = 0;
    new AgyHarnessDriver(() => { installs++; }).buildCommand(launchContext());
    assert.equal(installs, 1);
  });

  function resultContext(sentinelFile: string, pane = ""): SubagentResultContext {
    return {
      running: { id: "abc", name: "Gemini", task: "t", surface: "pane", startTime: Date.now(), sessionFile: "/x", interactive: false, sentinelFile },
      completionResult: { reason: "sentinel", exitCode: 0 },
      surface: "pane",
      readPane: () => pane,
      closePane: () => {},
      artifactDir: "/tmp",
    };
  }

  it("extracts the published result with the agy conversation and cleans up", async () => {
    const dir = tempDir("agy-result-");
    try {
      const sentinel = join(dir, "done");
      writeFileSync(sentinel, "All tests pass.\n");
      writeFileSync(`${sentinel}.last`, "All tests pass.\n");
      writeFileSync(`${sentinel}.conversation`, "conv-123\n");
      const result = await driver.extractResult(resultContext(sentinel));
      assert.equal(result?.summary, "All tests pass.\n\nagy conversation: conv-123\nResume: agy --conversation conv-123");
      assert.deepEqual(result?.details, { agyConversationId: "conv-123" });
      for (const path of [sentinel, `${sentinel}.last`, `${sentinel}.conversation`]) assert.equal(existsSync(path), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the publish-once marker only while the pane stays open", async () => {
    const dir = tempDir("agy-result-");
    try {
      const sentinel = join(dir, "done");
      writeFileSync(sentinel, "Done");
      writeFileSync(`${sentinel}.published`, "");
      const open = resultContext(sentinel);
      open.completionResult = { reason: "done", exitCode: 0, keepOpen: true };
      await driver.extractResult(open);
      assert.equal(existsSync(`${sentinel}.published`), true);
      writeFileSync(sentinel, "Done");
      await driver.extractResult(resultContext(sentinel));
      assert.equal(existsSync(`${sentinel}.published`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the last answer when the user closed a non-auto-exit session", async () => {
    const dir = tempDir("agy-result-");
    try {
      const sentinel = join(dir, "done");
      writeFileSync(`${sentinel}.last`, "Plan agreed.");
      const result = await driver.extractResult(resultContext(sentinel, "cleared TUI"));
      assert.equal(result?.summary, "Plan agreed.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the pane when no result was published", async () => {
    const result = await driver.extractResult(resultContext("/nonexistent/pi-agy-done", "agy: command not found\n__SUBAGENT_DONE_127__"));
    assert.equal(result?.summary, "agy: command not found");
  });
});

describe("agy plugin installer", () => {
  it("copies the plugin, keeps the hook executable and is idempotent", () => {
    const dir = tempDir("agy-plugin-");
    try {
      const target = join(dir, "plugins", "pi-herdr-subagents");
      ensureAgyPlugin(target);
      for (const file of ["plugin.json", "hooks.json", "hooks/on-stop.sh", "hooks/on-stop.py"]) {
        assert.deepEqual(readFileSync(join(target, file)), readFileSync(join(AGY_PLUGIN_SOURCE, file)));
      }
      assert.ok(statSync(join(target, "hooks/on-stop.sh")).mode & 0o100);
      const before = statSync(join(target, "hooks.json")).mtimeMs;
      ensureAgyPlugin(target);
      assert.equal(statSync(join(target, "hooks.json")).mtimeMs, before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("repairs a modified or non-executable installed copy", () => {
    const dir = tempDir("agy-plugin-");
    try {
      const target = join(dir, "plugin");
      ensureAgyPlugin(target);
      writeFileSync(join(target, "hooks.json"), "{}");
      chmodSync(join(target, "hooks/on-stop.sh"), 0o644);
      ensureAgyPlugin(target);
      assert.deepEqual(readFileSync(join(target, "hooks.json")), readFileSync(join(AGY_PLUGIN_SOURCE, "hooks.json")));
      assert.ok(statSync(join(target, "hooks/on-stop.sh")).mode & 0o100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships a manifest agy can load", () => {
    const manifest = JSON.parse(readFileSync(join(AGY_PLUGIN_SOURCE, "plugin.json"), "utf8"));
    assert.equal(manifest.name, "pi-herdr-subagents");
    assert.ok(manifest.version);
    const hooks = JSON.parse(readFileSync(join(AGY_PLUGIN_SOURCE, "hooks.json"), "utf8"));
    // agy disables the whole file on unknown top-level keys: only the named spec.
    assert.deepEqual(Object.keys(hooks), ["pi-herdr-subagents"]);
    assert.equal(hooks["pi-herdr-subagents"].Stop[0].command, "./hooks/on-stop.sh");
  });
});

describe("agy Stop hook", () => {
  const response = (content: string, extra: Record<string, unknown> = {}) =>
    ({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content, ...extra });
  const tool = { source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 0." };

  function fixture(entries: unknown[], run: (paths: { dir: string; sentinel: string; transcript: string }) => void) {
    const dir = tempDir("agy-hook-");
    const transcript = join(dir, "transcript_full.jsonl");
    writeFileSync(transcript, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    try {
      run({ dir, sentinel: join(dir, "done"), transcript });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function runHook(
    sentinel: string | undefined,
    payload: unknown,
    autoExit: string | undefined = "1",
    extraEnv: Record<string, string> = {},
  ) {
    const env = { ...process.env };
    for (const key of ["PI_AGY_SENTINEL", "PI_AGY_AUTO_EXIT", "PI_AGY_EXIT_FILE", "PI_AGY_KEEP_OPEN"]) delete env[key];
    if (sentinel !== undefined) env.PI_AGY_SENTINEL = sentinel;
    if (autoExit !== undefined) env.PI_AGY_AUTO_EXIT = autoExit;
    Object.assign(env, extraEnv);
    const input = typeof payload === "string" ? payload : JSON.stringify(payload);
    const result = spawnSync("sh", [hook], { input, env, encoding: "utf8", timeout: 5_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    // agy parses stdout strictly; the hook must always allow the stop.
    assert.equal(result.stdout.trim(), "{}");
  }

  const stop = (transcript: string, extra: Record<string, unknown> = {}) => ({
    hookEventName: "Stop",
    terminationReason: "NO_TOOL_CALL",
    continuationActive: false,
    conversationId: "conv-1",
    transcriptPath: transcript,
    ...extra,
  });

  it("stays inert outside a Pi-spawned session (IDE, Antigravity, plain CLI)", () => {
    fixture([response("Done")], ({ dir, transcript }) => {
      runHook(undefined, stop(transcript));
      assert.deepEqual(readdirNames(dir), ["transcript_full.jsonl"]);
    });
  });

  it("publishes the final answer after tool calls, with the conversation id", () => {
    fixture([response("", { tool_calls: [{ name: "run_command" }] }), tool, response("FILES: a.txt\nFINAL_OK")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript));
      assert.equal(readFileSync(sentinel, "utf8"), "FILES: a.txt\nFINAL_OK");
      assert.equal(readFileSync(`${sentinel}.last`, "utf8"), "FILES: a.txt\nFINAL_OK");
      assert.equal(readFileSync(`${sentinel}.conversation`, "utf8").trim(), "conv-1");
    });
  });

  it("uses the latest answer across multiple turns", () => {
    fixture([response("First answer"), { source: "USER", type: "USER_INPUT", content: "More" }, response("Second answer")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript));
      assert.equal(readFileSync(sentinel, "utf8"), "Second answer");
    });
  });

  it("does not complete on an interrupted (Escape) turn", () => {
    fixture([response("Partial")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript, { terminationReason: "USER_CANCELED", fullyIdle: false }));
      assert.equal(existsSync(sentinel), false);
    });
  });

  it("ignores Stop hooks while another hook's continuation is active", () => {
    fixture([response("Not settled")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript, { continuationActive: true }));
      assert.equal(existsSync(sentinel), false);
    });
  });

  it("does not complete while agy background tasks are still running", () => {
    const waiting = "Waiting for the background LongTermTests run (task-63).";
    fixture([response(waiting)], ({ dir, sentinel, transcript }) => {
      const exitFile = join(dir, "child.jsonl.exit");
      runHook(sentinel, stop(transcript, { fullyIdle: false }), "1", { PI_AGY_EXIT_FILE: exitFile });
      assert.equal(existsSync(sentinel), false);
      assert.equal(existsSync(`${sentinel}.published`), false);
      assert.equal(existsSync(exitFile), false);
      // The interim answer remains available if the user closes the pane by hand.
      assert.equal(readFileSync(`${sentinel}.last`, "utf8"), waiting);
    });
  });

  it("publishes the final answer after the background task finishes", () => {
    fixture([response("Waiting for the background LongTermTests run (task-63).")], ({ dir, sentinel, transcript }) => {
      const exitFile = join(dir, "child.jsonl.exit");
      const env = { PI_AGY_EXIT_FILE: exitFile, PI_AGY_KEEP_OPEN: "1" };
      runHook(sentinel, stop(transcript, { fullyIdle: false }), "1", env);
      assert.equal(existsSync(sentinel), false);
      assert.equal(existsSync(exitFile), false);
      writeFileSync(transcript, readFileSync(transcript, "utf8") + JSON.stringify(response("Background LongTermTests passed.")) + "\n");
      runHook(sentinel, stop(transcript, { fullyIdle: true }), "1", env);
      assert.equal(readFileSync(sentinel, "utf8"), "Background LongTermTests passed.");
      assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), { type: "done", keepOpen: true });
    });
  });

  it("publishes failures with the reason so the parent is not left waiting", () => {
    fixture([response("Got halfway")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript, { terminationReason: "ERROR", error: "quota exhausted", fullyIdle: false }));
      assert.equal(readFileSync(sentinel, "utf8"), "agy stopped (ERROR): quota exhausted\n\nGot halfway");
    });
  });

  it("keeps non-auto-exit sessions open but records the latest answer", () => {
    fixture([response("Plan ready")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript), "0");
      assert.equal(existsSync(sentinel), false);
      assert.equal(readFileSync(`${sentinel}.last`, "utf8"), "Plan ready");
    });
  });

  it("still completes when the transcript is missing or malformed", () => {
    fixture([], ({ dir, sentinel }) => {
      runHook(sentinel, stop(join(dir, "missing.jsonl")));
      assert.equal(readFileSync(sentinel, "utf8"), "");
    });
    fixture([null, {}, response("Final")], ({ sentinel, transcript }) => {
      writeFileSync(transcript, readFileSync(transcript, "utf8") + '{"unfinished":');
      runHook(sentinel, stop(transcript));
      assert.equal(readFileSync(sentinel, "utf8"), "Final");
    });
  });

  it("finds the final answer at the end of a large transcript", () => {
    fixture([response("history".repeat(1_000_000)), response("Final result")], ({ sentinel, transcript }) => {
      runHook(sentinel, stop(transcript));
      assert.equal(readFileSync(sentinel, "utf8"), "Final result");
    });
  });

  it("writes the subagent_done completion sidecar, keeping the pane open on request", () => {
    fixture([response("Done")], ({ dir, sentinel, transcript }) => {
      const exitFile = join(dir, "child.jsonl.exit");
      runHook(sentinel, stop(transcript), "1", { PI_AGY_EXIT_FILE: exitFile, PI_AGY_KEEP_OPEN: "1" });
      assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), { type: "done", keepOpen: true });
      assert.equal(readFileSync(sentinel, "utf8"), "Done");
    });
    fixture([response("Done")], ({ dir, sentinel, transcript }) => {
      const exitFile = join(dir, "child.jsonl.exit");
      runHook(sentinel, stop(transcript), "1", { PI_AGY_EXIT_FILE: exitFile, PI_AGY_KEEP_OPEN: "0" });
      assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), { type: "done" });
    });
  });

  it("reports failed turns as failures through the sidecar", () => {
    fixture([response("Got halfway")], ({ dir, sentinel, transcript }) => {
      const exitFile = join(dir, "child.jsonl.exit");
      runHook(sentinel, stop(transcript, { terminationReason: "ERROR", error: "quota exhausted" }), "1", { PI_AGY_EXIT_FILE: exitFile });
      assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), {
        type: "error",
        errorMessage: "agy stopped (ERROR): quota exhausted",
      });
    });
  });

  it("publishes only the first result of a pane kept open for follow-up", () => {
    fixture([response("First result")], ({ dir, sentinel, transcript }) => {
      const exitFile = join(dir, "child.jsonl.exit");
      const env = { PI_AGY_EXIT_FILE: exitFile, PI_AGY_KEEP_OPEN: "1" };
      runHook(sentinel, stop(transcript), "1", env);
      rmSync(sentinel);
      rmSync(exitFile);
      writeFileSync(transcript, JSON.stringify(response("Follow-up chat")) + "\n");
      runHook(sentinel, stop(transcript), "1", env);
      assert.equal(existsSync(sentinel), false);
      assert.equal(existsSync(exitFile), false);
    });
  });

  it("allows the stop on unparsable input", () => {
    fixture([], ({ sentinel }) => {
      runHook(sentinel, "not json");
      assert.equal(existsSync(sentinel), false);
    });
  });
});

function readdirNames(dir: string): string[] {
  mkdirSync(dir, { recursive: true });
  return spawnSync("ls", ["-1", dir], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort();
}
