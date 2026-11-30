import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SUBAGENT_CONFIG,
  createDefaultSubagentConfig,
  loadSubagentConfigSafely,
} from "../pi-extension/subagents/config.ts";
import { readPiToolPolicy, writePiToolPolicy } from "../pi-extension/subagents/tool-policy.ts";
import {
  ClaudeHarnessDriver,
  GenericHarnessDriver,
  PiHarnessDriver,
  combineSubagentIdentity,
  type SubagentLaunchContext,
} from "../pi-extension/subagents/harness/index.ts";
import { getSubagentActivityFile } from "../pi-extension/subagents/activity.ts";

function withTempDir(run: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-bugfix-test-"));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function launchContext(overrides: Partial<SubagentLaunchContext> = {}): SubagentLaunchContext {
  return {
    params: { id: "abc12345", name: "worker", task: "Do the thing" },
    runtimePlan: {
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      model: "anthropic/claude-sonnet-4-5",
      thinking: "medium",
      modelSource: "request",
      thinkingSource: "parent",
    },
    effectiveModel: "anthropic/claude-sonnet-4-5",
    effectiveThinking: "medium",
    parentThinking: "medium",
    artifactDir: "/tmp/artifacts",
    sessionDir: "/tmp/sessions",
    subagentSessionFile: "/tmp/sessions/subagent.jsonl",
    effectiveCwd: "/tmp/project",
    effectiveAutoExit: true,
    effectiveInteractive: false,
    inheritsConversationContext: true,
    taskDelivery: "direct",
    subagentsDir: "/path/to/subagents",
    shellQuote: (s: string) => `'${s.replace(/'/g, "'\\''")}'`,
    ...overrides,
  };
}

describe("Pi activity file path", () => {
  it("tells the child to write where the parent watches", () => {
    const built = new PiHarnessDriver().buildCommand(launchContext());
    const expected = getSubagentActivityFile("/tmp/artifacts", "abc12345");
    assert.ok(built.command.includes(`PI_SUBAGENT_ACTIVITY_FILE='${expected}'`), built.command);
  });

  it("uses the activity file the orchestrator resolved", () => {
    const built = new PiHarnessDriver().buildCommand(launchContext({ activityFile: "/elsewhere/a.json" }));
    assert.ok(built.command.includes("PI_SUBAGENT_ACTIVITY_FILE='/elsewhere/a.json'"), built.command);
  });
});

describe("systemPrompt identity", () => {
  it("combines agent role and systemPrompt, role first", () => {
    assert.equal(combineSubagentIdentity("Role", "Extra"), "Role\n\nExtra");
    assert.equal(combineSubagentIdentity("Role", undefined), "Role");
    assert.equal(combineSubagentIdentity(undefined, "Extra"), "Extra");
    assert.equal(combineSubagentIdentity("  ", ""), null);
  });

  it("passes both role and systemPrompt to Claude and generic CLIs", withTempDir((dir) => {
    const ctx = launchContext({
      artifactDir: dir,
      agentDefs: { name: "reviewer", body: "You review code." },
      params: { id: "abc12345", name: "worker", task: "t", systemPrompt: "Focus on tests." },
    });
    for (const driver of [new ClaudeHarnessDriver(), new GenericHarnessDriver("aider")]) {
      const command = driver.buildCommand(ctx).command;
      assert.ok(command.includes("'You review code.\n\nFocus on tests.'"), `${driver.id}: ${command}`);
    }
  }));

  it("prefers the identity the orchestrator resolved", withTempDir((dir) => {
    const command = new ClaudeHarnessDriver().buildCommand(launchContext({
      artifactDir: dir,
      identity: "Resolved identity",
      agentDefs: { name: "reviewer", body: "Ignored body" },
    })).command;
    assert.ok(command.includes("--append-system-prompt 'Resolved identity'"), command);
    assert.ok(!command.includes("Ignored body"));
  }));
});

describe("Claude completion sentinel", () => {
  it("lives in a private artifact folder, not shared /tmp", withTempDir((dir) => {
    const built = new ClaudeHarnessDriver().buildCommand(launchContext({ artifactDir: dir }));
    const expected = join(dir, "claude-sentinels", "abc12345-done");
    assert.equal(built.sentinelFile, expected);
    assert.ok(built.command.includes(`PI_CLAUDE_SENTINEL='${expected}'`));
    assert.ok(!built.command.includes("/tmp/pi-claude-"));
    assert.equal(statSync(join(dir, "claude-sentinels")).mode & 0o777, 0o700);
  }));
});

describe("resume keeps the agent identity", () => {
  it("records the agent in the Pi tool policy", () => {
    const built = new PiHarnessDriver().buildCommand(launchContext({
      params: { id: "abc12345", name: "worker", task: "t", agent: "scout" },
    }));
    assert.equal(built.piToolPolicy?.agent, "scout");
  });

  it("round-trips the agent name", withTempDir((dir) => {
    const session = join(dir, "s.jsonl");
    writePiToolPolicy(session, { denyTools: ["bash"], toolAllowlist: null, agent: "scout" });
    assert.deepEqual(readPiToolPolicy(session), { denyTools: ["bash"], toolAllowlist: null, agent: "scout" });
  }));

  it("loads older records without an agent", withTempDir((dir) => {
    const session = join(dir, "s.jsonl");
    writeFileSync(`${session}.tool-policy.json`, JSON.stringify({ version: 2, sessionPath: session, denyTools: [], toolAllowlist: null }));
    assert.deepEqual(readPiToolPolicy(session), { denyTools: [], toolAllowlist: null });
  }));

  it("ignores a non-string agent", withTempDir((dir) => {
    const session = join(dir, "s.jsonl");
    writeFileSync(`${session}.tool-policy.json`, JSON.stringify({ version: 2, sessionPath: session, denyTools: [], toolAllowlist: null, agent: 7 }));
    assert.deepEqual(readPiToolPolicy(session), { denyTools: [], toolAllowlist: null });
  }));
});

describe("invalid config falls back to defaults", () => {
  it("returns fresh defaults and the error", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "missing.example") };
    writeFileSync(paths.configPath, JSON.stringify({ status: { enabled: true }, behavior: { closeOnDone: "x" } }));

    const { config, error } = loadSubagentConfigSafely(paths);

    assert.match(error ?? "", /config\.json: behavior\.closeOnDone must be a boolean/);
    assert.deepEqual(config, createDefaultSubagentConfig());
    config.behavior.closeOnDone = false;
    config.models.agents.scout = "p/m";
    assert.equal(DEFAULT_SUBAGENT_CONFIG.behavior.closeOnDone, true, "defaults are not shared");
    assert.deepEqual(DEFAULT_SUBAGENT_CONFIG.models.agents, {});
  }));

  it("returns the parsed config without an error when valid", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "missing.example") };
    writeFileSync(paths.configPath, JSON.stringify({ status: { enabled: false }, behavior: { closeOnDone: false } }));

    const result = loadSubagentConfigSafely(paths);

    assert.equal(result.error, undefined);
    assert.equal(result.config.status.enabled, false);
    assert.equal(result.config.behavior.closeOnDone, false);
  }));

  it("reports a missing config and example", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "missing.example") };
    const { config, error } = loadSubagentConfigSafely(paths);
    assert.match(error ?? "", /Missing subagent config/);
    assert.deepEqual(config, createDefaultSubagentConfig());
  }));
});
