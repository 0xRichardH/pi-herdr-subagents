/**
 * Concurrency bookkeeping for subagent launches.
 *
 * `items` holds launches waiting for a free slot (FIFO). `launching` counts
 * slots reserved by launches that have been taken off the queue (or started
 * directly) but are not yet registered as running. Reserving synchronously,
 * before any await, keeps parallel tool calls from oversubscribing the limit.
 *
 * The state is plain data so it can live on the reload-surviving runtime
 * object and be drained by whichever module instance is current.
 */
export interface LaunchQueueState<T> {
  items: T[];
  launching: number;
}

export function createLaunchQueueState<T>(): LaunchQueueState<T> {
  return { items: [], launching: 0 };
}

export function occupiedSlots(state: LaunchQueueState<unknown>, runningCount: number): number {
  return runningCount + state.launching;
}

export function hasFreeSlot(
  limit: number | null,
  runningCount: number,
  state: LaunchQueueState<unknown>,
): boolean {
  return limit == null || occupiedSlots(state, runningCount) < limit;
}

/**
 * Reserve a slot for a launch that bypasses the queue. Only allowed when the
 * queue is empty, so a direct launch never jumps ahead of waiting items.
 */
export function tryReserveDirectSlot(
  state: LaunchQueueState<unknown>,
  limit: number | null,
  runningCount: number,
): boolean {
  if (state.items.length > 0 || !hasFreeSlot(limit, runningCount, state)) return false;
  state.launching++;
  return true;
}

export function releaseSlot(state: LaunchQueueState<unknown>): void {
  state.launching = Math.max(0, state.launching - 1);
}

/** Append an item and return its 1-based queue position. */
export function enqueue<T>(state: LaunchQueueState<T>, item: T): number {
  state.items.push(item);
  return state.items.length;
}

/**
 * Remove items from the front of the queue while slots are free, reserving a
 * slot for each. Callers must call `releaseSlot` once per returned item after
 * it is registered as running (or fails to start).
 */
export function takeStartable<T>(
  state: LaunchQueueState<T>,
  limit: number | null,
  runningCount: number,
): T[] {
  const taken: T[] = [];
  while (state.items.length > 0 && hasFreeSlot(limit, runningCount, state)) {
    taken.push(state.items.shift() as T);
    state.launching++;
  }
  return taken;
}

export function clearQueue(state: LaunchQueueState<unknown>): void {
  state.items.length = 0;
}
