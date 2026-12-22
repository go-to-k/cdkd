import { refusedAsInvalidRequest } from './replay-completed-settle.js';
import { rerunRollbackPhrase, shownLogicalId } from './messages.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { RollbackExecutorContext } from './types.js';
import { producerRecordKey } from '../../state/record-keys.js';

interface StackRecord {
  readonly stackName: string;
  readonly region: string;
  readonly ids: Set<string>;
}
const refused = new Map<string, StackRecord>();
const keptForRefused = new Map<string, StackRecord>();
const unrestorable = new Map<string, StackRecord>();
interface CountRecord {
  readonly stackName: string;
  readonly region: string;
  noted: number;
  forGood: number;
  clearable: boolean;
}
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

export function noteRevertError(
  stackName: string,
  region: string,
  logicalId: string,
  error: unknown
): void {
  noteRevertFailure(stackName, region, logicalId, refusedAsInvalidRequest(error));
}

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

export function revertsRefusedAsUnrestorable(stackName: string, region: string): readonly string[] {
  return idsOf(unrestorable, stackName, region);
}

export function revertsRefusedAsInvalid(stackName: string, region: string): readonly string[] {
  return idsOf(refused, stackName, region);
}

export function noteKeptForRefusedReaders(
  stackName: string,
  region: string,
  logicalId: string
): void {
  entry(keptForRefused, stackName, region).add(logicalId);
  countOf(stackName, region).noted++;
}

export function keptForRefusedReaders(stackName: string, region: string): readonly string[] {
  return idsOf(keptForRefused, stackName, region);
}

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

const directChildren = (stackName: string, region: string): CountRecord[] =>
  [...counts.values()].filter(
    (r) =>
      isNestedUnder(r, stackName, region) && !r.stackName.slice(stackName.length + 1).includes('~')
  );

export function nestedRowsRefusedForGood(stackName: string, region: string): readonly string[] {
  return directChildren(stackName, region)
    .filter((r) => r.forGood > 0 && !r.clearable)
    .map((r) => r.stackName.slice(stackName.length + 1));
}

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
      const parent = childStackName.slice(0, childStackName.lastIndexOf('~'));
      countOf(parent, region).noted++;
    } else {
      child.clearable = true;
    }
  };
}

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

export function refusedHolders(
  stackName: string,
  region: string,
  holders: readonly string[],
  keptLogicalId: string
): {
  readonly refused: readonly string[];
  readonly nestedRows: readonly string[];
  readonly onlyRefused: boolean;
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
 * No `--orphan` reaches an op inside a nested child's revert, so name only the top-level deploy
 * there.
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

function nestedRowsWayOut(nestedRows: readonly string[], onlyRefused: boolean): string {
  if (nestedRows.length === 0) return '';
  return (
    safeMsg` Inside nested stack ${nestedRows.map(shownLogicalId).join(', ')}, AWS refused a revert as an invalid request, ` +
    `which a re-run sends again${onlyRefused ? ', so re-running the rollback cannot delete it' : ''}: ` +
    safeMsg`fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} of the top-level stack.`
  );
}

function unrestorableWayOut(ids: readonly string[]): string {
  if (ids.length === 0) return '';
  return safeMsg` ${ids.map(shownLogicalId).join(', ')} may hold a secret this copy minted and cdkd cannot restore the previous one, so a re-run keeps it too: fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}, which finishes the rotation.`;
}
