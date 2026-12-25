/**
 * Destroy test doubles: a destroy saves `destroyUnsettled` once per stack before its first delete
 * (go-to-k/cdkd#9194). This routes that save away from a test's own `saveState` double, so the
 * double sees only the saves the test is about. `markerSaves` records what was routed.
 */
import type { StackState } from '../../../src/types/state.js';

export function withMarkerSave<T>(
  save: (stackName: string, region: string, state: StackState, ...rest: unknown[]) => T
): {
  saveState: (stackName: string, region: string, state: StackState, ...rest: unknown[]) => T | Promise<string>;
  markerSaves: Array<{ stackName: string; state: StackState }>;
} {
  const marked = new Set<string>();
  const markerSaves: Array<{ stackName: string; state: StackState }> = [];
  return {
    markerSaves,
    saveState: (stackName, region, state, ...rest) => {
      const marker = state?.destroyUnsettled;
      if (!marked.has(stackName) && marker !== undefined && marker.inFlight === undefined) {
        marked.add(stackName);
        markerSaves.push({ stackName, state: structuredClone(state) });
        return Promise.resolve('"marker-etag"');
      }
      marked.add(stackName);
      return save(stackName, region, state, ...rest);
    },
  };
}
