import { readFileSync } from "node:fs";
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
const DEFAULT_BEHAVIOR: BehaviorConfig = { closeOnDone: true, separateChildSessions: false };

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
  if (raw == null) return DEFAULT_ENVIRONMENT;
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

function parseBehaviorConfig(raw: unknown, source: string): BehaviorConfig {
  if (raw == null) return DEFAULT_BEHAVIOR;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid subagent config in ${source}: behavior must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const unsupported = Object.keys(value).filter(
    (key) => key !== "closeOnDone" && key !== "separateChildSessions",
  );
  if (unsupported.length > 0) {
    throw new Error(
      `Invalid subagent config in ${source}: behavior has unsupported key(s): ${unsupported.join(", ")}`,
    );
  }
  if (value.closeOnDone != null && typeof value.closeOnDone !== "boolean") {
    throw new Error(
      `Invalid subagent config in ${source}: behavior.closeOnDone must be a boolean`,
    );
  }
  if (value.separateChildSessions !== undefined && typeof value.separateChildSessions !== "boolean") {
    throw new Error(
      `Invalid subagent config in ${source}: behavior.separateChildSessions must be a boolean`,
    );
  }
  return {
    closeOnDone: value.closeOnDone !== false,
    separateChildSessions: value.separateChildSessions ?? DEFAULT_BEHAVIOR.separateChildSessions,
  };
}

function parseSubagentConfig(raw: unknown, source = "config.json"): SubagentConfig {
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

function readConfigSource({ configPath, examplePath }: SubagentConfigPaths): { sourcePath: string; raw: string } {
  try {
    return { sourcePath: configPath, raw: readFileSync(configPath, "utf8") };
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code !== "ENOENT") throw error;
  }

  try {
    return { sourcePath: examplePath, raw: readFileSync(examplePath, "utf8") };
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code === "ENOENT") {
      throw new Error(`Missing subagent config. Expected ${configPath} or ${examplePath}.`);
    }
    throw error;
  }
}

export function loadSubagentConfig(paths: SubagentConfigPaths = DEFAULT_PATHS): SubagentConfig {
  const { sourcePath, raw } = readConfigSource(paths);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${detail}`);
  }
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
 * back to a fresh copy of the defaults (cached, so every reader sees the same
 * object) and reports the problem as `error`.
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
