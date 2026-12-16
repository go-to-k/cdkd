/**
 * go-to-k/cdkd#8470: the reverts AWS refused as an invalid request in this
 * process, per stack and region, so the messages that would advise re-running
 * the rollback name the ways out instead: a re-run sends the same request, and
 * a refusal such as Amazon Keyspaces' "Drop column is not supported" never
 * clears. Advice only: what the rollback does is unchanged. The twin of
 * `src/local/custom-resource-runtime-gate.ts`'s record (#6247).
 */
import { refusedAsInvalidRequest } from './replay-completed-settle.js';
import { rerunRollbackPhrase, shownLogicalId } from './messages.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { RollbackExecutorContext } from './types.js';

/** Per stack and region: the ops whose revert AWS refused as invalid. */
const refused = new Map<string, Set<string>>();
/** Per stack and region: the created resources kept only for those ops. */
const keptForRefused = new Map<string, Set<string>>();

// State is keyed by stack AND region: two same-named stacks deploy at once.
const keyOf = (stackName: string, region: string): string => `${stackName}\0${region}`;

function entry(map: Map<string, Set<string>>, key: string): Set<string> {
  let ids = map.get(key);
  if (ids === undefined) {
    ids = new Set();
    map.set(key, ids);
  }
  return ids;
}

/**
 * Record how `logicalId`'s revert failed: `refusedAsInvalid` from
 * `refusedAsInvalidRequest`. A later failure of another kind replaces it.
 */
export function noteRevertFailure(
  stackName: string,
  region: string,
  logicalId: string,
  refusedAsInvalid: boolean
): void {
  const key = keyOf(stackName, region);
  if (refusedAsInvalid) entry(refused, key).add(logicalId);
  else refused.get(key)?.delete(logicalId);
}

/** {@link noteRevertFailure} for the error a revert threw. */
export function noteRevertError(
  stackName: string,
  region: string,
  logicalId: string,
  error: unknown
): void {
  noteRevertFailure(stackName, region, logicalId, refusedAsInvalidRequest(error));
}

/** The ops of the stack whose revert AWS refused as invalid, in order. */
export function revertsRefusedAsInvalid(stackName: string, region: string): readonly string[] {
  return [...(refused.get(keyOf(stackName, region)) ?? [])];
}

/** Record that created `logicalId` was kept only for refused readers. */
export function noteKeptForRefusedReaders(
  stackName: string,
  region: string,
  logicalId: string
): void {
  entry(keptForRefused, keyOf(stackName, region)).add(logicalId);
}

/** The created resources of the stack kept only for refused readers. */
export function keptForRefusedReaders(stackName: string, region: string): readonly string[] {
  return [...(keptForRefused.get(keyOf(stackName, region)) ?? [])];
}

/**
 * The reverts refused as invalid inside the stack's nested children (state
 * key `<parent>~<logicalId>`, any depth), per child, in order: a child's
 * revert records under the child's own key.
 */
export function nestedRevertsRefusedAsInvalid(
  stackName: string,
  region: string
): ReadonlyArray<{ readonly childStackName: string; readonly logicalIds: readonly string[] }> {
  const prefix = `${stackName}~`;
  const suffix = `\0${region}`;
  const found: Array<{ childStackName: string; logicalIds: string[] }> = [];
  for (const [key, ids] of refused) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix) || ids.size === 0) continue;
    found.push({ childStackName: key.slice(0, -suffix.length), logicalIds: [...ids] });
  }
  return found;
}

/** Forget the stack's records, its nested children's too: each rollback run starts clean. */
export function forgetRevertRefusals(stackName: string, region: string): void {
  const suffix = `\0${region}`;
  for (const map of [refused, keptForRefused]) {
    for (const key of [...map.keys()]) {
      if (
        key === keyOf(stackName, region) ||
        (key.startsWith(`${stackName}~`) && key.endsWith(suffix))
      ) {
        map.delete(key);
      }
    }
  }
}

/**
 * Which of `holders` (readers still using a copy the rollback would delete)
 * AWS refused as invalid, and whether that is all of them. When it is, the
 * copy is recorded as kept only for them.
 */
export function refusedHolders(
  stackName: string,
  region: string,
  holders: readonly string[],
  keptLogicalId: string
): { readonly refused: readonly string[]; readonly onlyRefused: boolean } {
  const refusedIds = new Set(revertsRefusedAsInvalid(stackName, region));
  const ids = holders.filter((id) => refusedIds.has(id));
  const onlyRefused = holders.length > 0 && ids.length === holders.length;
  if (onlyRefused) noteKeptForRefusedReaders(stackName, region, keptLogicalId);
  return { refused: ids, onlyRefused };
}

/**
 * The ways out when AWS refused `refusedIds`' revert as an invalid request,
 * for the resource they keep: a re-run sends the same request, so it names a
 * deploy forward, or `--orphan` (which keeps the resource for them, #8469).
 * Inside a nested child's revert no `--orphan` reaches the op, so only the
 * top-level deploy is named. The ids are named here; the one pasteable
 * `--orphan` command a refusal carries is `orphanRemedy`'s, and
 * `cdkd rollback` prints its own at the end.
 */
export function refusedReadersWayOut(
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>,
  refusedIds: readonly string[],
  onlyRefused: boolean
): string {
  const them = refusedIds.length === 1 ? 'it' : 'them';
  const head =
    safeMsg` AWS refused the revert of ${refusedIds.map(shownLogicalId).join(', ')} as an invalid request, ` +
    `which a re-run sends again${onlyRefused ? ', so re-running the rollback cannot delete it' : ''}: ` +
    safeMsg`fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}`;
  if (ctx.nestedChildRevert === true) return `${head} of the top-level stack.`;
  return (
    `${head}, or leave ${them} as the deploy made ${them} with --orphan on ` +
    `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))}, ` +
    `which keeps this resource for ${them}.`
  );
}
