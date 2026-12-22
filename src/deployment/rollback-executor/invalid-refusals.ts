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
 * go-to-k/cdkd#8832: per stack and region, the reverts refused because the
 * reader may hold a credential the rollback discards (`unrestorable-credential.ts`):
 * every re-run refuses the same way, as for an invalid request.
 */
const unrestorable = new Map<string, StackRecord>();
interface CountRecord {
  readonly stackName: string;
  readonly region: string;
  /** Permanent failures noted (refused reverts, kept resources, for-good nested reverts). */
  noted: number;
  /** go-to-k/cdkd#8488, a nested child: its reverts in this run that failed only on those. */
  forGood: number;
  /** A revert of the child in this run had a failure that may clear. */
  clearable: boolean;
}
/** Per stack and region; a nested child's (`<parent>~<logicalId>`) feeds its parent's row. */
const counts = new Map<string, CountRecord>();
function countOf(stackName: string, region: string): CountRecord {
  const key = producerRecordKey(stackName, region);
  let rec = counts.get(key);
  if (rec === undefined) {
    rec = { stackName, region, noted: 0, forGood: 0, clearable: false };
    counts.set(key, rec);
  }
  return rec;
}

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
  if (refusedAsInvalid) {
    entry(refused, stackName, region).add(logicalId);
    countOf(stackName, region).noted++;
  } else refused.get(producerRecordKey(stackName, region))?.ids.delete(logicalId);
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

/** Record that `logicalId`'s revert was refused as an unrestorable credential (#8832). */
export function noteUnrestorableCredential(
  stackName: string,
  region: string,
  logicalId: string
): void {
  const ids = entry(unrestorable, stackName, region);
  if (ids.has(logicalId)) return;
  ids.add(logicalId);
  countOf(stackName, region).noted++;
}

/** The ops of the stack whose revert was refused as an unrestorable credential. */
export function revertsRefusedAsUnrestorable(stackName: string, region: string): readonly string[] {
  return idsOf(unrestorable, stackName, region);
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
  countOf(stackName, region).noted++;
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

const isNestedUnder = (
  r: { readonly stackName: string; readonly region: string },
  stackName: string,
  region: string
): boolean => r.region === region && r.stackName.startsWith(`${stackName}~`);

/** The stack's direct nested children's count records. */
const directChildren = (stackName: string, region: string): CountRecord[] =>
  [...counts.values()].filter(
    (r) =>
      isNestedUnder(r, stackName, region) && !r.stackName.slice(stackName.length + 1).includes('~')
  );

/**
 * go-to-k/cdkd#8488: the stack's nested rows whose child's every revert in
 * this run that failed did so only on refusals a re-run sends again (its
 * direct children; a grandchild counts through its own row in the child).
 */
export function nestedRowsRefusedForGood(stackName: string, region: string): readonly string[] {
  return directChildren(stackName, region)
    .filter((r) => r.forGood > 0 && !r.clearable)
    .map((r) => r.stackName.slice(stackName.length + 1));
}

/**
 * The stack's failures a re-run cannot clear: its reverts refused as invalid,
 * the created resources kept only for them, and each failed revert of a
 * nested row whose child failed only that way.
 */
export function permanentRevertFailures(stackName: string, region: string): number {
  return (
    revertsRefusedAsInvalid(stackName, region).length +
    revertsRefusedAsUnrestorable(stackName, region).length +
    keptForRefusedReaders(stackName, region).length +
    directChildren(stackName, region)
      .filter((r) => !r.clearable)
      .reduce((n, r) => n + r.forGood, 0)
  );
}

/**
 * go-to-k/cdkd#8488: start a nested child's revert; the returned call records
 * how it failed, from the child replay's failure count. Only what THIS revert
 * noted counts (a row in two segments is reverted twice), and the verdict
 * accumulates over the run: once one revert had a failure that may clear, the
 * row is never for good, and a later success clears nothing.
 */
export function trackNestedRevert(
  childStackName: string,
  region: string
): (failures: number) => void {
  const before = countOf(childStackName, region).noted;
  return (failures) => {
    if (failures === 0) return;
    const child = countOf(childStackName, region);
    if (child.noted - before >= failures) {
      child.forGood++;
      // The parent's row failed for good: a permanent failure of the parent's.
      const parent = childStackName.slice(0, childStackName.lastIndexOf('~'));
      countOf(parent, region).noted++;
    } else {
      child.clearable = true;
    }
  };
}

/** Forget the stack's records, its nested children's too: each rollback run starts clean. */
export function forgetRevertRefusals(stackName: string, region: string): void {
  for (const map of [refused, keptForRefused, unrestorable, counts] as Array<
    Map<string, { readonly stackName: string; readonly region: string }>
  >) {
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
  /** go-to-k/cdkd#8832: those refused as an unrestorable credential. */
  readonly unrestorable: readonly string[];
} {
  const refusedIds = new Set(revertsRefusedAsInvalid(stackName, region));
  const unrestorableIds = new Set(revertsRefusedAsUnrestorable(stackName, region));
  const nestedIds = new Set(nestedRowsRefusedForGood(stackName, region));
  const ids = holders.filter((id) => refusedIds.has(id));
  const credential = holders.filter((id) => unrestorableIds.has(id) && !refusedIds.has(id));
  const nestedRows = holders.filter((id) => nestedIds.has(id));
  const onlyRefused =
    holders.length > 0 && ids.length + credential.length + nestedRows.length === holders.length;
  if (onlyRefused) noteKeptForRefusedReaders(stackName, region, keptLogicalId);
  return { refused: ids, nestedRows, onlyRefused, unrestorable: credential };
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
  nestedRows: readonly string[] = [],
  unrestorableIds: readonly string[] = []
): string {
  const credential = unrestorableWayOut(unrestorableIds);
  if (refusedIds.length === 0) return credential + nestedRowsWayOut(nestedRows, onlyRefused);
  const them = refusedIds.length === 1 ? 'it' : 'them';
  const head =
    safeMsg` AWS refused the revert of ${refusedIds.map(shownLogicalId).join(', ')} as an invalid request, ` +
    `which a re-run sends again${onlyRefused ? ', so re-running the rollback cannot delete it' : ''}: ` +
    safeMsg`fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}`;
  const nested = credential + nestedRowsWayOut(nestedRows, false);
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

/**
 * go-to-k/cdkd#8832: the way out for readers refused as an unrestorable
 * credential: their own refusal names the deploy forward, so this only says
 * why a re-run cannot delete the copy they use.
 */
function unrestorableWayOut(ids: readonly string[]): string {
  if (ids.length === 0) return '';
  return safeMsg` ${ids.map(shownLogicalId).join(', ')} may hold a secret this copy minted and cdkd cannot restore the previous one, so a re-run keeps it too: fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}, which finishes the rotation.`;
}
