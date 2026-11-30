import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultSubagentConfig,
  parseSubagentConfig,
  updateSubagentConfig,
} from "../pi-extension/subagents/config.ts";
import {
  clearQueue,
  createLaunchQueueState,
  enqueue,
  releaseSlot,
  takeStartable,
  tryReserveDirectSlot,
} from "../pi-extension/subagents/launch-queue.ts";
import { createLifecycle } from "../pi-extension/subagents/lifecycle.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

const testApi = (subagentsModule as any).__test__;
const SPAWNING = ["subagent", "subagent_interrupt", "subagent_resume", "subagents_list"];

// Registration is environment-sensitive; isolate from an inherited child env.
const inherited = { id: process.env.PI_SUBAGENT_ID, deny: process.env.PI_DENY_TOOLS };
before(() => {
  delete process.env.PI_SUBAGENT_ID;
  delete process.env.PI_DENY_TOOLS;
});
after(() => {
  if (inherited.id === undefined) delete process.env.PI_SUBAGENT_ID;
  else process.env.PI_SUBAGENT_ID = inherited.id;
  if (inherited.deny === undefined) delete process.env.PI_DENY_TOOLS;
  else process.env.PI_DENY_TOOLS = inherited.deny;
});

function withTempDir(run: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-settings-test-"));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/**
 * Pin behavior settings for one test. The module reads the developer's real
 * config.json (if any), so tests must never assume the defaults are in effect.
 */
function withBehaviors(values: Record<string, unknown>, run: () => void | Promise<void>) {
  return async () => {
    const behavior = testApi.config.behavior;
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, behavior[key]]));
    Object.assign(behavior, values);
    try {
      await run();
    } finally {
      Object.assign(behavior, previous);
    }
  };
}

function withBehavior(key: string, value: unknown, run: () => void | Promise<void>) {
  return withBehaviors({ [key]: value }, run);
}

const DEFAULT_LIMITS = { maxConcurrent: null, allowNestedSpawning: false };

function createMockApi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Function[]>();
  const sent: any[] = [];
  const api = {
    on(event: string, handler: Function) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
    registerMessageRenderer() {},
    registerShortcut() {},
    sendUserMessage() {},
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
    getAllTools: () => [],
    getThinkingLevel: () => "off",
  };
  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload, {});
  };
  return { api: api as any, tools, commands, emit, sent };
}

function createNotifyContext(hasUI = true) {
  const notes: Array<{ message: string; type?: string }> = [];
  return {
    notes,
    ctx: {
      hasUI,
      ui: {
        notify(message: string, type?: string) {
          notes.push({ message, type });
        },
        select: async () => undefined,
        input: async () => undefined,
      },
    },
  };
}

describe("config: behavior.maxConcurrent and behavior.allowNestedSpawning", () => {
  const base = { status: { enabled: true } };
  const parseBehavior = (behavior: unknown) => parseSubagentConfig({ ...base, behavior }, "test").behavior;

  it("defaults to unlimited concurrency and no nested spawning", () => {
    assert.deepEqual(parseBehavior(undefined), {
      closeOnDone: true,
      separateChildSessions: false,
      maxConcurrent: null,
      allowNestedSpawning: false,
    });
    assert.equal(parseBehavior({}).maxConcurrent, null);
    assert.equal(parseBehavior({ maxConcurrent: null }).maxConcurrent, null);
  });

  it("accepts positive integers", () => {
    assert.equal(parseBehavior({ maxConcurrent: 1 }).maxConcurrent, 1);
    assert.equal(parseBehavior({ maxConcurrent: 12 }).maxConcurrent, 12);
  });

  for (const bad of [0, -1, 1.5, "3", true]) {
    it(`rejects maxConcurrent ${JSON.stringify(bad)}`, () => {
      assert.throws(() => parseBehavior({ maxConcurrent: bad }), /maxConcurrent must be a positive integer or null/);
    });
  }

  it("validates allowNestedSpawning as a boolean", () => {
    assert.equal(parseBehavior({ allowNestedSpawning: true }).allowNestedSpawning, true);
    assert.throws(() => parseBehavior({ allowNestedSpawning: "yes" }), /allowNestedSpawning must be a boolean/);
  });

  it("still rejects unknown behavior keys", () => {
    assert.throws(() => parseBehavior({ maxParallel: 2 }), /unsupported key\(s\): maxParallel/);
  });
});

describe("updateSubagentConfig", () => {
  const example = {
    status: { enabled: true },
    environment: { allowOutsideHerdr: false },
    behavior: { closeOnDone: false, separateChildSessions: true },
    models: { default: "p/m", agents: { scout: "p/fast" } },
  };

  it("seeds config.json from the example and keeps unrelated keys", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "config.json.example") };
    writeFileSync(paths.examplePath, JSON.stringify(example));

    const next = updateSubagentConfig({ behavior: { maxConcurrent: 3 } }, paths);

    const written = JSON.parse(readFileSync(paths.configPath, "utf8"));
    assert.deepEqual(written.models, example.models);
    assert.deepEqual(written.behavior, { closeOnDone: false, separateChildSessions: true, maxConcurrent: 3 });
    assert.equal(next.behavior.maxConcurrent, 3);
    assert.equal(next.behavior.closeOnDone, false);
    assert.deepEqual(JSON.parse(readFileSync(paths.examplePath, "utf8")), example, "example is untouched");
    assert.ok(readFileSync(paths.configPath, "utf8").endsWith("}\n"));
  }));

  it("rejects an invalid value without writing", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "missing.example") };
    writeFileSync(paths.configPath, JSON.stringify(example));
    const before = readFileSync(paths.configPath, "utf8");

    assert.throws(() => updateSubagentConfig({ behavior: { maxConcurrent: 0 } }, paths), /maxConcurrent/);
    assert.equal(readFileSync(paths.configPath, "utf8"), before);
  }));

  it("refuses to write while an unrelated key is invalid", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "missing.example") };
    writeFileSync(paths.configPath, JSON.stringify({ ...example, behavior: { closeOnDone: "x" } }));
    const before = readFileSync(paths.configPath, "utf8");

    assert.throws(
      () => updateSubagentConfig({ behavior: { allowNestedSpawning: true } }, paths),
      /closeOnDone must be a boolean/,
    );
    assert.equal(readFileSync(paths.configPath, "utf8"), before);
  }));

  it("updates the target config object in place", withTempDir((dir) => {
    const paths = { configPath: join(dir, "config.json"), examplePath: join(dir, "missing.example") };
    writeFileSync(paths.configPath, JSON.stringify(example));
    const target = createDefaultSubagentConfig();

    const result = updateSubagentConfig({ behavior: { allowNestedSpawning: true } }, paths, target);

    assert.equal(result, target);
    assert.equal(target.behavior.allowNestedSpawning, true);
    assert.equal(target.models.default, "p/m");
  }));
});

describe("launch queue", () => {
  it("reserves direct slots and drains the queue first in, first out", () => {
    const state = createLaunchQueueState<string>();
    assert.equal(tryReserveDirectSlot(state, 2, 1), true);
    assert.equal(state.launching, 1);
    assert.equal(tryReserveDirectSlot(state, 2, 1), false, "the reservation counts toward the limit");

    assert.equal(enqueue(state, "a"), 1);
    assert.equal(enqueue(state, "b"), 2);
    assert.deepEqual(takeStartable(state, 2, 1), [], "no slot until the reservation is released");

    releaseSlot(state);
    assert.deepEqual(takeStartable(state, 2, 1), ["a"]);
    assert.equal(state.launching, 1);
    assert.deepEqual(state.items, ["b"]);
  });

  it("never lets a direct launch jump ahead of queued items", () => {
    const state = createLaunchQueueState<string>();
    enqueue(state, "waiting");
    assert.equal(tryReserveDirectSlot(state, null, 0), false);
  });

  it("drains everything when unlimited and nothing when over the limit", () => {
    const state = createLaunchQueueState<number>();
    for (const item of [1, 2, 3]) enqueue(state, item);
    assert.deepEqual(takeStartable(state, 1, 3), [], "a lowered limit starts nothing new");
    assert.deepEqual(takeStartable(state, null, 10), [1, 2, 3]);
    assert.equal(state.launching, 3);
  });

  it("clears queued items", () => {
    const state = createLaunchQueueState<number>();
    enqueue(state, 1);
    clearQueue(state);
    assert.deepEqual(state.items, []);
  });

  it("drops the queue on quit but keeps it across reload", () => {
    const state = createLaunchQueueState<number>();
    enqueue(state, 1);
    (subagentsModule as any).cleanupSubagentsForShutdown("reload", new Map(), state);
    assert.deepEqual(state.items, [1]);
    (subagentsModule as any).cleanupSubagentsForShutdown("quit", new Map(), state);
    assert.deepEqual(state.items, []);
  });
});

describe("prepared resume launch", () => {
  it("keeps the saved agent and denies spawning tools to the child", withTempDir((dir) => {
    const prepared = testApi.prepareResumeLaunch({
      name: "Again",
      autoExit: true,
      interactive: false,
      sessionPath: join(dir, "s.jsonl"),
      policy: { denyTools: [], toolAllowlist: null, agent: "scout" },
      sessionManager: { getSessionId: () => "parent", getSessionDir: () => dir },
      cwd: dir,
    });
    assert.equal(prepared.agent, "scout");
    assert.match(prepared.command, /PI_SUBAGENT_AGENT='scout'/);
    for (const tool of SPAWNING) assert.match(prepared.command, new RegExp(`PI_DENY_TOOLS='[^']*${tool}`));
  }));
});

describe("nested spawning policy", () => {
  it("denies spawning tools to children by default", withBehaviors(DEFAULT_LIMITS, () => {
    assert.deepEqual([...testApi.applyNestedSpawnPolicy(new Set())].sort(), SPAWNING);
  }));

  it("leaves the deny set alone when nesting is allowed", withBehavior("allowNestedSpawning", true, () => {
    assert.deepEqual([...testApi.applyNestedSpawnPolicy(new Set(["bash"]))], ["bash"]);
  }));

  it("only blocks inside a child process", withBehaviors(DEFAULT_LIMITS, () => {
    assert.equal(testApi.isNestedSpawningBlocked(), false);
    process.env.PI_SUBAGENT_ID = "child";
    try {
      assert.equal(testApi.isNestedSpawningBlocked(), true);
    } finally {
      delete process.env.PI_SUBAGENT_ID;
    }
  }));
});

describe("/subagent-settings", () => {
  it("parses max-concurrent and on/off values", () => {
    assert.deepEqual(testApi.parseMaxConcurrentInput("4"), { value: 4 });
    for (const unlimited of ["", "0", "off", "unlimited", " OFF "]) {
      assert.deepEqual(testApi.parseMaxConcurrentInput(unlimited), { value: null }, unlimited);
    }
    for (const bad of ["-1", "1.5", "two"]) {
      assert.ok("error" in testApi.parseMaxConcurrentInput(bad), bad);
    }
    assert.equal(testApi.parseOnOff("on"), true);
    assert.equal(testApi.parseOnOff("Disabled"), false);
    assert.equal(testApi.parseOnOff("maybe"), undefined);
  });

  it("completes keys and full argument values", () => {
    assert.deepEqual(testApi.subagentSettingsCompletions("").map((item: any) => item.label), [
      "show",
      "max-concurrent",
      "nested-spawning",
    ]);
    assert.deepEqual(testApi.subagentSettingsCompletions("ma").map((item: any) => item.value), ["max-concurrent "]);
    assert.deepEqual(testApi.subagentSettingsCompletions("nested-spawning o").map((item: any) => item.value), [
      "nested-spawning on",
      "nested-spawning off",
    ]);
    assert.equal(testApi.subagentSettingsCompletions("bogus x"), null);
  });

  it("shows the current settings", withBehaviors(DEFAULT_LIMITS, async () => {
    const { ctx, notes } = createNotifyContext();
    await testApi.runSubagentSettingsCommand("show", ctx);
    assert.match(notes[0].message, /Max concurrent subagents: unlimited/);
    assert.match(notes[0].message, /Allow subagents to spawn subagents: off/);
    assert.match(notes[0].message, /config\.json/);
  }));

  it("shows settings instead of a menu without a UI", async () => {
    const { ctx, notes } = createNotifyContext(false);
    await testApi.runSubagentSettingsCommand("", ctx);
    assert.match(notes[0].message, /Max concurrent subagents/);
  });

  it("rejects invalid input without writing", withBehaviors(DEFAULT_LIMITS, async () => {
    const { ctx, notes } = createNotifyContext();
    await testApi.runSubagentSettingsCommand("max-concurrent two", ctx);
    await testApi.runSubagentSettingsCommand("nested-spawning maybe", ctx);
    await testApi.runSubagentSettingsCommand("frobnicate", ctx);
    assert.deepEqual(notes.map((note) => note.type), ["error", "warning", "warning"]);
    assert.equal(testApi.config.behavior.maxConcurrent, null);
  }));
});

describe("concurrency limit in the tools", () => {
  it("adds one current limit line to the subagent guidance", withBehavior("maxConcurrent", 2, () => {
    const { api, emit } = createMockApi();
    (subagentsModule as any).default(api);
    const event = { systemPromptOptions: { toolGuidelines: {} as Record<string, string[]> } };
    emit("before_agent_start", event);
    testApi.config.behavior.maxConcurrent = 3;
    emit("before_agent_start", event);
    const limitLines = event.systemPromptOptions.toolGuidelines.subagent.filter((line) =>
      line.startsWith("Concurrency limit:")
    );
    assert.deepEqual(limitLines, [testApi.concurrencyGuideline(3)]);
  }));

  it("queues a launch when the limit is reached and shows it in the widget", withBehavior("maxConcurrent", 1, async () => {
    const { api, emit } = createMockApi();
    (subagentsModule as any).default(api);
    const running = testApi.runningSubagents as Map<string, any>;
    running.set("busy", {
      id: "busy",
      name: "Busy",
      task: "t",
      surface: "s",
      startTime: Date.now(),
      sessionFile: "f",
      interactive: false,
      runtimePlan: undefined,
      lifecycle: createLifecycle(Date.now()),
    });
    const prepared = {
      kind: "spawn",
      id: "q1",
      name: "Scout A",
      task: "look",
      agent: "scout",
      cwd: "/tmp",
      command: "true",
      scriptPath: "/tmp/never-run.sh",
      sessionFile: "/tmp/q1.jsonl",
      hasActivitySnapshots: true,
      interactive: false,
    };
    try {
      const scheduled = await testApi.scheduleLaunch(prepared, api);
      assert.deepEqual(scheduled, { status: "queued", position: 1, limit: 1 });
      assert.equal(testApi.launchQueue.items.length, 1);

      const lines = testApi.renderSubagentWidgetLines([], 80, testApi.launchQueue.items).join("\n");
      assert.match(lines, /1 queued/);
      assert.doesNotMatch(lines, /0 open/);
      assert.match(lines, /Scout A \(scout\)/);
      assert.match(lines, /queued #1/);
    } finally {
      // Clears the queue, running entries, and refresh timers.
      emit("session_shutdown", { reason: "quit" });
    }
    assert.equal(testApi.launchQueue.items.length, 0);
  }));
});
