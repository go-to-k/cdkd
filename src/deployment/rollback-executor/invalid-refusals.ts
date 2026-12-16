/**
 * go-to-k/cdkd#8470: the reverts AWS refused as an invalid request in this
 * process, per stack, so the messages that would advise re-running the
 * rollback name the ways out instead: a re-run sends the same request, and a
 * refusal such as Amazon Keyspaces' "Drop column is not supported" never
 * clears. Advice only: what the rollback does is unchanged. The twin of
 * `src/local/custom-resource-runtime-gate.ts`'s record (#6247).
 */
import { refusedAsInvalidRequest } from './replay-completed-settle.js';

/** Per stack: the ops whose revert AWS refused as invalid. */
const refused = new Map<string, Set<string>>();
/** Per stack: the created resources kept only for those ops. */
const keptForRefused = new Map<string, Set<string>>();

function entry(map: Map<string, Set<string>>, stackName: string): Set<string> {
  let ids = map.get(stackName);
  if (ids === undefined) {
    ids = new Set();
    map.set(stackName, ids);
  }
  return ids;
}

/**
 * Record how `logicalId`'s revert failed: `refusedAsInvalid` from
 * `refusedAsInvalidRequest`. A later failure of another kind replaces it.
 */
export function noteRevertFailure(
  stackName: string,
  logicalId: string,
  refusedAsInvalid: boolean
): void {
  if (refusedAsInvalid) entry(refused, stackName).add(logicalId);
  else refused.get(stackName)?.delete(logicalId);
}

/** {@link noteRevertFailure} for the error a revert threw. */
export function noteRevertError(stackName: string, logicalId: string, error: unknown): void {
  noteRevertFailure(stackName, logicalId, refusedAsInvalidRequest(error));
}

/** The ops of `stackName` whose revert AWS refused as invalid, in order. */
export function revertsRefusedAsInvalid(stackName: string): readonly string[] {
  return [...(refused.get(stackName) ?? [])];
}

/** Record that created `logicalId` was kept only for refused readers. */
export function noteKeptForRefusedReaders(stackName: string, logicalId: string): void {
  entry(keptForRefused, stackName).add(logicalId);
}

/** The created resources of `stackName` kept only for refused readers. */
export function keptForRefusedReaders(stackName: string): readonly string[] {
  return [...(keptForRefused.get(stackName) ?? [])];
}

/** Forget `stackName`'s records: each rollback run starts clean. */
export function forgetRevertRefusals(stackName: string): void {
  refused.delete(stackName);
  keptForRefused.delete(stackName);
}
