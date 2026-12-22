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

export interface BorrowedSegmentsReader {
  getState(
    stackName: string,
    region: string,
    options: { readOnly: true }
  ): Promise<{ state: StackState } | null>;
}

export interface PrintedRecord {
  stackName: string;
  region: string;
  state: StackState;
}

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
      // Another account's record is not in this bucket.
      if (sourceAccountId !== undefined) continue;
      if (sourceStack === '' || sourceStack === SECRET_MASK || sourceStack.includes('{{resolve:')) {
        continue;
      }
      out.push({ stackName: sourceStack, region: sourceRegion });
    }
  }
  return out;
}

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
