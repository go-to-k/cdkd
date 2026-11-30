import type { StackState } from '../../../types/state.js';
import { displaySecretSegmentsOfState } from '../../../provisioning/secret-physical-id.js';
import {
  judgeUnjudgedNestedOutputs,
  holdsCredential,
  judgedOutputLeavesOf,
  nestedChildRegionOf,
} from '../../../provisioning/nested-output-credentials.js';
import { displayStackName } from '../../../utils/display-safe.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction.js';

/** The record reader `cdkd state` holds: a read-only `getState`. */
export interface BorrowedSegmentsReader {
  getState(
    stackName: string,
    region: string,
    options: { readOnly: true }
  ): Promise<{ state: StackState } | null>;
}

/** One record `cdkd state` prints. */
export interface PrintedRecord {
  stackName: string;
  region: string;
  state: StackState;
}

/** Every string leaf of a record, walked with an explicit stack. */
function stringLeavesOf(value: unknown): string[] {
  const out: string[] = [];
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string') out.push(next);
    else if (Array.isArray(next)) pending.push(...next);
    else if (next !== null && typeof next === 'object') pending.push(...Object.values(next));
  }
  return out;
}

/** The producers a record read across stacks (`imports` / `outputReads`). */
function producersOf(state: unknown): { stackName: string; region: string }[] {
  if (state === null || typeof state !== 'object') return [];
  const out: { stackName: string; region: string }[] = [];
  for (const list of [
    (state as { imports?: unknown }).imports,
    (state as { outputReads?: unknown }).outputReads,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue;
      const { sourceStack, sourceRegion, sourceAccountId } = entry as {
        sourceStack?: unknown;
        sourceRegion?: unknown;
        sourceAccountId?: unknown;
      };
      if (typeof sourceStack !== 'string' || typeof sourceRegion !== 'string') continue;
      // Another account's record is not in this bucket: no read, no warning.
      // (Cross-account reads are not recorded today; a future entry names it.)
      if (sourceAccountId !== undefined) continue;
      // A redacted producer name names no record to read.
      if (sourceStack === '' || sourceStack === SECRET_MASK || sourceStack.includes('{{resolve:')) {
        continue;
      }
      out.push({ stackName: sourceStack, region: sourceRegion });
    }
  }
  return out;
}

/**
 * The secrets a printed record holds that only ANOTHER record names
 * (go-to-k/cdkd#7409), as display segments for `cdkd state show` /
 * `state resources`:
 *
 *  - a value read from a PRODUCER (`Fn::ImportValue` / `Fn::GetStackOutput`,
 *    listed in the record's `imports` / `outputReads`): the producer's
 *    {@link displaySecretSegmentsOfState}, its credential attributes included;
 *  - with `nestedRows`, an `Outputs.<Key>` of a nested row no deploy since
 *    #7409 judged, carrying one of the child's credentials, judged from the
 *    child's state (`--show-nested` prints the child, whose own segments cover
 *    it, so the tree passes `false`).
 *
 * Only a producer segment some string of the printed record holds is added,
 * as the diff side records only what a served value holds. Each record is
 * read once, read-only; a record names a bounded set of producers and rows. A
 * record that is absent (a destroyed producer, a child with no state) adds
 * nothing; a read that FAILS is warned about once, naming the stack, and the
 * values it would have masked print as recorded.
 */
export async function borrowedSecretSegments(
  records: readonly PrintedRecord[],
  reader: BorrowedSegmentsReader,
  warn: (message: string) => void,
  options: { nestedRows: boolean }
): Promise<string[]> {
  const reads = new Map<string, Promise<StackState | 'absent' | 'error'>>();
  const warned = new Set<string>();
  const read = (stackName: string, region: string): Promise<StackState | 'absent' | 'error'> => {
    const key = JSON.stringify([stackName, region]);
    let got = reads.get(key);
    if (got === undefined) {
      got = reader
        .getState(stackName, region, { readOnly: true })
        .then((data): StackState | 'absent' => data?.state ?? 'absent')
        .catch((): 'error' => 'error');
      reads.set(key, got);
    }
    return got;
  };
  const failed = (what: string, stackName: string): void => {
    if (warned.has(stackName)) return;
    warned.add(stackName);
    warn(
      `Could not read the state of ${what} ${displayStackName(stackName)}: a credential this record copied from it is shown as recorded (go-to-k/cdkd#7409).`
    );
  };
  const segments: string[] = [];
  await Promise.all(
    records.map(async (record) => {
      const held = stringLeavesOf(record.state);
      for (const producer of producersOf(record.state)) {
        const state = await read(producer.stackName, producer.region);
        if (state === 'error') failed('producer', producer.stackName);
        if (state === 'error' || state === 'absent') continue;
        for (const segment of displaySecretSegmentsOfState(state)) {
          if (segment !== '' && held.some((leaf) => holdsCredential(leaf, segment))) {
            segments.push(segment);
          }
        }
      }
      if (!options.nestedRows) return;
      const resources = record.state.resources as
        | Record<string, { physicalId?: unknown }>
        | undefined;
      const judged = await judgeUnjudgedNestedOutputs(
        record.state,
        record.stackName,
        async (childStackName) => {
          const logicalId = childStackName.slice(record.stackName.length + 1);
          const physicalId = resources?.[logicalId]?.physicalId;
          const got = await read(childStackName, nestedChildRegionOf(physicalId, record.region));
          if (got === 'error') throw new Error('unreadable');
          return got === 'absent' ? undefined : got;
        },
        (childStackName) => failed('nested child', childStackName)
      );
      segments.push(...judgedOutputLeavesOf(record.state, judged));
    })
  );
  return [...new Set(segments)];
}
