import type { SubagentLaunchContext } from "./types.ts";

/**
 * Role instructions for a subagent: the named agent's body first, then the
 * caller's `systemPrompt` appended after it. Neither silently replaces the
 * other, matching the documented "append" semantics of `systemPrompt`.
 */
export function combineSubagentIdentity(
  agentBody: string | undefined | null,
  systemPrompt: string | undefined | null,
): string | null {
  const parts = [agentBody, systemPrompt]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** Identity for a launch, preferring the value the orchestrator resolved. */
export function resolveLaunchIdentity(
  context: Pick<SubagentLaunchContext, "identity" | "params" | "agentDefs">,
): string | null {
  if (context.identity !== undefined) return context.identity;
  return combineSubagentIdentity(context.agentDefs?.body, context.params.systemPrompt);
}
