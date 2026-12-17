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
// State is keyed by stack AND region: two same-named stacks deploy at once.
import { producerRecordKey } from '../../state/record-keys.js';

interface StackRecord {
  readonly stackName: string;
  readonly region: string;
  readonly ids: Set<string>;
}
/** Per stack and region: the ops whose revert AWS refused as invalid. */
const refused = new Map<string, StackRecord>();
/** Per stack and region: the created resources kept only for those ops. */
const keptForRefused = new Map<string, StackRecord>();
/**
 * go-to-k/cdkd#8488: the nested children (state key `<parent>~<logicalId>`)
 * whose revert failed only on such refusals, so their parent's nested row
 * fails the same way on every re-run.
 */
const nestedRefusedForGood = new Map<string, StackRecord>();

function entry(map: Map<string, StackRecord>, stackName: string, region: string): Set<string> {
  const key = producerRecordKey(stackName, region);
  let rec = map.get(key);
  if (rec === undefined) {
    rec = { stackName, region, ids: new Set() };
    map.set(key, rec);
  }
  return rec.ids;
}
const idsOf = (
  map: Map<string, StackRecord>,
  stackName: string,
  region: string
): readonly string[] => [...(map.get(producerRecordKey(stackName, region))?.ids ?? [])];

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
  if (refusedAsInvalid) entry(refused, stackName, region).add(logicalId);
  else refused.get(producerRecordKey(stackName, region))?.ids.delete(logicalId);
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
  return idsOf(refused, stackName, region);
}

/** Record that created `logicalId` was kept only for refused readers. */
export function noteKeptForRefusedReaders(
  stackName: string,
  region: string,
  logicalId: string
): void {
  entry(keptForRefused, stackName, region).add(logicalId);
}

/** The created resources of the stack kept only for refused readers. */
export function keptForRefusedReaders(stackName: string, region: string): readonly string[] {
  return idsOf(keptForRefused, stackName, region);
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
  return [...refused.values()]
    .filter((r) => isNestedUnder(r, stackName, region) && r.ids.size > 0)
    .map((r) => ({ childStackName: r.stackName, logicalIds: [...r.ids] }));
}

const isNestedUnder = (r: StackRecord, stackName: string, region: string): boolean =>
  r.region === region && r.stackName.startsWith(`${stackName}~`);

/**
 * go-to-k/cdkd#8488: the stack's nested rows whose child's revert failed only
 * on refusals a re-run sends again (its direct children; a grandchild counts
 * through its own row in the child).
 */
export function nestedRowsRefusedForGood(stackName: string, region: string): readonly string[] {
  return [...nestedRefusedForGood.values()]
    .filter((r) => isNestedUnder(r, stackName, region))
    .map((r) => r.stackName.slice(stackName.length + 1))
    .filter((rowId) => !rowId.includes('~'));
}

/**
 * The stack's failures a re-run cannot clear: its reverts refused as invalid,
 * the created resources kept only for them, and its nested rows whose child
 * failed only that way.
 */
export function permanentRevertFailures(stackName: string, region: string): number {
  return (
    revertsRefusedAsInvalid(stackName, region).length +
    keptForRefusedReaders(stackName, region).length +
    nestedRowsRefusedForGood(stackName, region).length
  );
}

/**
 * go-to-k/cdkd#8488: start a nested child's revert. Its records start clean
 * (a row in two segments is reverted twice, and the first revert's refusals
 * are not the second's), and the returned call records how it failed.
 */
export function trackNestedRevert(
  childStackName: string,
  region: string
): (failures: number) => void {
  forgetRevertRefusals(childStackName, region);
  return (failures) => noteNestedRevertFailures(childStackName, region, failures);
}

/**
 * Record how a nested child's revert failed, before the parent's row refuses:
 * `failures` is the child replay's count.
 */
export function noteNestedRevertFailures(
  childStackName: string,
  region: string,
  failures: number
): void {
  const key = producerRecordKey(childStackName, region);
  if (failures > 0 && permanentRevertFailures(childStackName, region) >= failures) {
    nestedRefusedForGood.set(key, { stackName: childStackName, region, ids: new Set() });
  } else {
    nestedRefusedForGood.delete(key);
  }
}

/** Forget the stack's records, its nested children's too: each rollback run starts clean. */
export function forgetRevertRefusals(stackName: string, region: string): void {
  for (const map of [refused, keptForRefused, nestedRefusedForGood]) {
    for (const [key, r] of [...map]) {
      if (
        (r.stackName === stackName && r.region === region) ||
        isNestedUnder(r, stackName, region)
      ) {
        map.delete(key);
      }
    }
  }
}

/**
 * Which of `holders` (readers still using a copy the rollback would delete)
 * AWS refused as invalid, which are nested rows whose child failed only that
 * way (#8488), and whether that is all of them. When it is, the copy is
 * recorded as kept only for them.
 */
export function refusedHolders(
  stackName: string,
  region: string,
  holders: readonly string[],
  keptLogicalId: string
): {
  readonly refused: readonly string[];
  readonly nestedRows: readonly string[];
  readonly onlyRefused: boolean;
} {
  const refusedIds = new Set(revertsRefusedAsInvalid(stackName, region));
  const nestedIds = new Set(nestedRowsRefusedForGood(stackName, region));
  const ids = holders.filter((id) => refusedIds.has(id));
  const nestedRows = holders.filter((id) => nestedIds.has(id));
  const onlyRefused = holders.length > 0 && ids.length + nestedRows.length === holders.length;
  if (onlyRefused) noteKeptForRefusedReaders(stackName, region, keptLogicalId);
  return { refused: ids, nestedRows, onlyRefused };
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
  onlyRefused: boolean,
  nestedRows: readonly string[] = []
): string {
  if (refusedIds.length === 0) return nestedRowsWayOut(nestedRows, onlyRefused);
  const them = refusedIds.length === 1 ? 'it' : 'them';
  const head =
    safeMsg` AWS refused the revert of ${refusedIds.map(shownLogicalId).join(', ')} as an invalid request, ` +
    `which a re-run sends again${onlyRefused ? ', so re-running the rollback cannot delete it' : ''}: ` +
    safeMsg`fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}`;
  const nested = nestedRowsWayOut(nestedRows, false);
  if (ctx.nestedChildRevert === true) return `${head} of the top-level stack.${nested}`;
  return (
    `${head}, or leave ${them} as the deploy made ${them} with --orphan on ` +
    `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))}, ` +
    `which keeps this resource for ${them}.${nested}`
  );
}

/**
 * go-to-k/cdkd#8488: the way out for nested rows whose child's revert AWS
 * refused as invalid: only a deploy of the top-level stack reaches the child.
 */
function nestedRowsWayOut(nestedRows: readonly string[], onlyRefused: boolean): string {
  if (nestedRows.length === 0) return '';
  return (
    safeMsg` Inside nested stack ${nestedRows.map(shownLogicalId).join(', ')}, AWS refused a revert as an invalid request, ` +
    `which a re-run sends again${onlyRefused ? ', so re-running the rollback cannot delete it' : ''}: ` +
    safeMsg`fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} of the top-level stack.`
  );
}
