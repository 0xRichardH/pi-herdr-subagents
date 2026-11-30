import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseModelConfig, type ModelConfig } from "./model-config.ts";
import { DEFAULT_STATUS_LINE_LIMIT, parseStatusConfig, type StatusConfig } from "./status.ts";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_CONFIG_PATH = join(PACKAGE_ROOT, "config.json");
const CONFIG_EXAMPLE_PATH = join(PACKAGE_ROOT, "config.json.example");

export interface EnvironmentConfig {
  allowOutsideHerdr: boolean;
}

export interface BehaviorConfig {
  closeOnDone: boolean;
  separateChildSessions: boolean;
  /** Maximum number of subagents running at once; `null` means unlimited. */
  maxConcurrent: number | null;
  /** Whether a subagent may spawn further subagents. */
  allowNestedSpawning: boolean;
}

export interface SubagentConfig {
  status: StatusConfig;
  models: ModelConfig;
  environment: EnvironmentConfig;
  behavior: BehaviorConfig;
}

export interface SubagentConfigPaths {
  configPath: string;
  examplePath: string;
}

const DEFAULT_PATHS: SubagentConfigPaths = {
  configPath: DEFAULT_CONFIG_PATH,
  examplePath: CONFIG_EXAMPLE_PATH,
};

const DEFAULT_ENVIRONMENT: EnvironmentConfig = { allowOutsideHerdr: false };
const DEFAULT_BEHAVIOR: BehaviorConfig = {
  closeOnDone: true,
  separateChildSessions: false,
  maxConcurrent: null,
  allowNestedSpawning: false,
};

const BEHAVIOR_KEYS = new Set<string>(Object.keys(DEFAULT_BEHAVIOR));

export const DEFAULT_SUBAGENT_CONFIG: Readonly<SubagentConfig> = Object.freeze({
  status: Object.freeze({ enabled: true, lineLimit: DEFAULT_STATUS_LINE_LIMIT }),
  models: Object.freeze({ agents: Object.freeze({}) as Record<string, string> }),
  environment: Object.freeze({ ...DEFAULT_ENVIRONMENT }),
  behavior: Object.freeze({ ...DEFAULT_BEHAVIOR }),
});

/** A mutable deep copy of the defaults, safe to cache and update in place. */
export function createDefaultSubagentConfig(): SubagentConfig {
  return {
    status: { ...DEFAULT_SUBAGENT_CONFIG.status },
    models: { agents: {} },
    environment: { ...DEFAULT_SUBAGENT_CONFIG.environment },
    behavior: { ...DEFAULT_SUBAGENT_CONFIG.behavior },
  };
}

function parseEnvironmentConfig(raw: unknown, source: string): EnvironmentConfig {
  if (raw == null) return { ...DEFAULT_ENVIRONMENT };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid subagent config in ${source}: environment must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const unsupported = Object.keys(value).filter((key) => key !== "allowOutsideHerdr");
  if (unsupported.length > 0) {
    throw new Error(
      `Invalid subagent config in ${source}: environment has unsupported key(s): ${unsupported.join(", ")}`,
    );
  }
  if (value.allowOutsideHerdr != null && typeof value.allowOutsideHerdr !== "boolean") {
    throw new Error(
      `Invalid subagent config in ${source}: environment.allowOutsideHerdr must be a boolean`,
    );
  }
  return { allowOutsideHerdr: value.allowOutsideHerdr === true };
}

function parseOptionalBoolean(value: unknown, source: string, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid subagent config in ${source}: behavior.${key} must be a boolean`);
  }
  return value;
}

function parseMaxConcurrent(value: unknown, source: string): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `Invalid subagent config in ${source}: behavior.maxConcurrent must be a positive integer or null`,
    );
  }
  return value;
}

function parseBehaviorConfig(raw: unknown, source: string): BehaviorConfig {
  if (raw == null) return { ...DEFAULT_BEHAVIOR };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid subagent config in ${source}: behavior must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const unsupported = Object.keys(value).filter((key) => !BEHAVIOR_KEYS.has(key));
  if (unsupported.length > 0) {
    throw new Error(
      `Invalid subagent config in ${source}: behavior has unsupported key(s): ${unsupported.join(", ")}`,
    );
  }
  // closeOnDone historically accepted null as "unset"; keep that tolerance.
  const closeOnDone = value.closeOnDone === null
    ? undefined
    : parseOptionalBoolean(value.closeOnDone, source, "closeOnDone");
  return {
    closeOnDone: closeOnDone ?? DEFAULT_BEHAVIOR.closeOnDone,
    separateChildSessions:
      parseOptionalBoolean(value.separateChildSessions, source, "separateChildSessions") ??
      DEFAULT_BEHAVIOR.separateChildSessions,
    maxConcurrent: parseMaxConcurrent(value.maxConcurrent, source),
    allowNestedSpawning:
      parseOptionalBoolean(value.allowNestedSpawning, source, "allowNestedSpawning") ??
      DEFAULT_BEHAVIOR.allowNestedSpawning,
  };
}

export function parseSubagentConfig(raw: unknown, source = "config.json"): SubagentConfig {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid subagent config in ${source}: root must be an object`);
  }
  const config = raw as Record<string, unknown>;
  return {
    status: parseStatusConfig(config, source),
    models: parseModelConfig(config, source),
    environment: parseEnvironmentConfig(config.environment, source),
    behavior: parseBehaviorConfig(config.behavior, source),
  };
}

function readConfigSource(paths: SubagentConfigPaths): { sourcePath: string; raw: string } {
  try {
    return { sourcePath: paths.configPath, raw: readFileSync(paths.configPath, "utf8") };
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code !== "ENOENT") throw error;
  }

  try {
    return { sourcePath: paths.examplePath, raw: readFileSync(paths.examplePath, "utf8") };
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code === "ENOENT") {
      throw new Error(`Missing subagent config. Expected ${paths.configPath} or ${paths.examplePath}.`);
    }
    throw error;
  }
}

function readRawConfig(paths: SubagentConfigPaths): { sourcePath: string; parsed: unknown } {
  const { sourcePath, raw } = readConfigSource(paths);
  try {
    return { sourcePath, parsed: JSON.parse(raw) as unknown };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${detail}`);
  }
}

export function loadSubagentConfig(paths: SubagentConfigPaths = DEFAULT_PATHS): SubagentConfig {
  const { sourcePath, parsed } = readRawConfig(paths);
  return parseSubagentConfig(parsed, sourcePath);
}

let cachedConfig: SubagentConfig | undefined;
let cachedConfigError: string | undefined;

export function getSubagentConfig(): SubagentConfig {
  cachedConfig ??= loadSubagentConfig();
  return cachedConfig;
}

/**
 * Load the config without throwing. An invalid or unreadable config falls
 * back to a fresh copy of the defaults (cached, so in-place updates still
 * reach every holder of the object) and reports the problem as `error`.
 */
export function loadSubagentConfigSafely(
  paths: SubagentConfigPaths = DEFAULT_PATHS,
): { config: SubagentConfig; error?: string } {
  const useCache = paths === DEFAULT_PATHS;
  if (useCache && cachedConfig) {
    return cachedConfigError ? { config: cachedConfig, error: cachedConfigError } : { config: cachedConfig };
  }
  let config: SubagentConfig;
  let error: string | undefined;
  try {
    config = loadSubagentConfig(paths);
  } catch (caught) {
    config = createDefaultSubagentConfig();
    error = caught instanceof Error ? caught.message : String(caught);
  }
  if (useCache) {
    cachedConfig = config;
    cachedConfigError = error;
  }
  return error ? { config, error } : { config };
}

export function getEnvironmentConfig(): EnvironmentConfig {
  try {
    return getSubagentConfig().environment;
  } catch {
    return DEFAULT_ENVIRONMENT;
  }
}

export function getBehaviorConfig(): BehaviorConfig {
  try {
    return getSubagentConfig().behavior;
  } catch {
    return DEFAULT_BEHAVIOR;
  }
}

export function getSubagentConfigPath(paths: SubagentConfigPaths = DEFAULT_PATHS): string {
  return paths.configPath;
}

export interface SubagentConfigPatch {
  behavior?: Partial<Pick<BehaviorConfig, "maxConcurrent" | "allowNestedSpawning">>;
}

/**
 * Apply a patch to config.json (seeded from config.json.example when absent),
 * keeping every unrelated key. The merged result is validated before anything
 * is written, written atomically, and copied into the cached config object in
 * place so existing references observe the change.
 */
export function updateSubagentConfig(
  patch: SubagentConfigPatch,
  paths: SubagentConfigPaths = DEFAULT_PATHS,
  target: SubagentConfig | undefined = paths === DEFAULT_PATHS ? cachedConfig : undefined,
): SubagentConfig {
  const { parsed: raw } = readRawConfig(paths);
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid subagent config in ${paths.configPath}: root must be an object`);
  }
  const root = { ...(raw as Record<string, unknown>) };
  if (patch.behavior) {
    const existing = root.behavior;
    const behavior = existing != null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : existing == null ? {} : existing;
    if (typeof behavior === "object" && behavior !== null && !Array.isArray(behavior)) {
      Object.assign(behavior, patch.behavior);
    }
    root.behavior = behavior;
  }

  const next = parseSubagentConfig(root, paths.configPath);

  const body = `${JSON.stringify(root, null, 2)}\n`;
  const tempPath = `${paths.configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, body, "utf8");
    renameSync(tempPath, paths.configPath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {}
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not write subagent config ${paths.configPath}: ${detail}`);
  }

  if (target) {
    Object.assign(target, next);
    if (paths === DEFAULT_PATHS) cachedConfigError = undefined;
    return target;
  }
  if (paths === DEFAULT_PATHS) {
    cachedConfig = next;
    cachedConfigError = undefined;
  }
  return next;
}
