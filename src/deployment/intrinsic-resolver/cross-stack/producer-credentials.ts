import type { StackState } from '../../../types/state.js';
import { displaySecretSegmentsOfState } from '../../../provisioning/secret-physical-id.js';
import { holdsCredential } from '../../../provisioning/nested-output-credentials.js';
import {
  type RecordedSecretValues,
  recordLogOnlyValue,
  wholeStringLeavesOf,
} from '../../secret-redaction.js';
import type { ResolverContext } from '../support.js';
import { readProducerStateOnce } from './producer-state.js';
import type { ExportIndexEntry } from '../../../state/export-index-store.js';

const reportedFailures = new WeakMap<object, Set<string>>();

const needlesByState = new WeakMap<object, readonly string[]>();

function producerNeedlesOf(state: StackState): readonly string[] {
  let needles = needlesByState.get(state);
  if (needles === undefined) {
    needles = [...new Set(displaySecretSegmentsOfState(state))].filter((n) => n !== '');
    needlesByState.set(state, needles);
  }
  return needles;
}

/** Without `secretNameNeedles` the bag may DECIDE from its log-only needles, so record nothing. */
function producerCredentialBagOf(context: ResolverContext): RecordedSecretValues | undefined {
  if (context.producerCredentialSink !== undefined) return context.producerCredentialSink;
  if (context.secretNameNeedles === undefined) return undefined;
  return context.secretNameSink ?? context.printingSecrets ?? context.recordedSecretValues;
}

function nonEmptyLeavesOf(value: unknown): string[] {
  return [...wholeStringLeavesOf(value)].filter((leaf) => leaf !== '');
}

function recordHeldNeedles(
  bag: RecordedSecretValues,
  leaves: readonly string[],
  state: StackState
): void {
  for (const needle of producerNeedlesOf(state)) {
    if (leaves.some((leaf) => holdsCredential(leaf, needle))) recordLogOnlyValue(bag, needle);
  }
}

/**
 * LOG-ONLY. Only the diff pass may add a state read here; never read across an account boundary
 * through this memo.
 */
export async function recordProducerCredentialNeedles(
  context: ResolverContext,
  value: unknown,
  producer: { stackName: string; region: string; state?: StackState | undefined },
  onFailure: () => void
): Promise<void> {
  if (context.producerCredentialSink === undefined) {
    recordCredentialNeedlesOfState(context, value, producer.state);
    return;
  }
  const bag = context.producerCredentialSink;
  const leaves = nonEmptyLeavesOf(value);
  if (leaves.length === 0) return;
  const state = await readProducerStateOnce(
    context.recordedImports ?? context.recordedSecretValues ?? context,
    context.stateBackend,
    producer.stackName,
    producer.region,
    () => {
      let seen = reportedFailures.get(bag);
      if (seen === undefined) {
        seen = new Set();
        reportedFailures.set(bag, seen);
      }
      const key = JSON.stringify([producer.stackName, producer.region]);
      if (seen.has(key)) return;
      seen.add(key);
      onFailure();
    },
    producer.state
  );
  if (state === undefined) return;
  recordHeldNeedles(bag, leaves, state);
}

/** Never cache a cross-account state: the producer-state memo is keyed by stack and region only. */
export function recordCredentialNeedlesOfState(
  context: ResolverContext,
  value: unknown,
  state: StackState | undefined
): void {
  if (state === undefined || state === null || typeof state !== 'object') return;
  const bag = producerCredentialBagOf(context);
  if (bag === undefined) return;
  const leaves = nonEmptyLeavesOf(value);
  if (leaves.length === 0) return;
  recordHeldNeedles(bag, leaves, state);
}

export function recordMarkedExportNeedles(
  context: ResolverContext,
  entry: Pick<ExportIndexEntry, 'value' | 'credential'>
): void {
  if (entry.credential !== true) return;
  const bag = producerCredentialBagOf(context);
  if (bag === undefined) return;
  for (const leaf of nonEmptyLeavesOf(entry.value)) recordLogOnlyValue(bag, leaf);
}
