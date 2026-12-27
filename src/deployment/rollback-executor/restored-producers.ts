import type { ResourceState } from '../../types/state.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { withSecretResends } from '../secret-resends.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import type { JournaledSecretMove } from './secret-moves.js';
import { maskedPropertyFingerprintsOf } from '../masked-property-fingerprints.js';
import {
  comparableSourcesOf,
  hiddenPropertyMoves,
} from '../secret-redaction/masked-sources/records.js';
import type { CompletedOperation, FailedOperation } from './types.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';

/**
 * The producers of `ops` whose rollback put their properties back. A restore writes a new record:
 * two masks compare equal also where the restore was refused.
 */
export function restoredProducers(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Readonly<Record<string, ResourceState>>,
  putBack: ReadonlySet<string> = new Set(),
  leftAsHeld: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): Set<string> {
  const holdsNew = (op: CompletedOperation): boolean =>
    movesOf(op, before[op.logicalId]).some(([key]) => leftAsHeld.get(op.logicalId)?.has(key));
  return new Set(
    ops.flatMap((op) => {
      const { logicalId, changeType, previousState } = op;
      return changeType === 'UPDATE' &&
        (putBack.has(logicalId) || hiddenMoves(op, before[logicalId]).length === 0) &&
        !holdsNew(op) &&
        previousState !== undefined &&
        Object.hasOwn(resources, logicalId) &&
        resources[logicalId] !== before[logicalId] &&
        keyOrderFreeJson(resources[logicalId]?.properties) ===
          keyOrderFreeJson(previousState.properties)
        ? [logicalId]
        : [];
    })
  );
}

/** Whether a failed update that stays behind may have left another secret: it sent one. */
export function leavesSecretInDoubt(
  op: Pick<
    FailedOperation,
    'refusedByAws' | 'replacementAttempt' | 'secretMoves' | 'previousState' | 'attemptedProperties'
  >
): boolean {
  if (op.refusedByAws === true || op.replacementAttempt === 'old-untouched') return false;
  if (op.secretMoves === undefined || op.attemptedProperties === undefined) return true;
  const hidden = (value: unknown): boolean =>
    holdsMaskLeaf(value) || valueMentionsDynamicReference(value);
  return Object.entries(op.secretMoves).some(
    ([key, how]) =>
      how !== 'written' ||
      hidden(op.previousState?.properties?.[key]) ||
      hidden(op.attemptedProperties?.[key])
  );
}

/** Whether AWS still holds, for one of `ops`, a value two equal masks hide. */
export function leavesHiddenMoves(
  ops: readonly CompletedOperation[],
  putBack: ReadonlySet<string> = new Set()
): boolean {
  return ops.some((op) => hiddenMoves(op).length > 0 && !putBack.has(op.logicalId));
}

/**
 * Marks each reader that no longer agrees with its producer: it kept what the producer returned to
 * the deploy and the rollback put the producer back, or the other way round.
 */
export function markUnrevertedReaders(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>,
  resources: Record<string, ResourceState>,
  restored: ReadonlySet<string>,
  leftAsHeld: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): void {
  const updated = new Set(ops.flatMap((op) => (op.changeType === 'UPDATE' ? [op.logicalId] : [])));
  const back = new Set([...restored, ...alreadyBack(ops, before)]);
  for (const op of ops) {
    const { logicalId } = op;
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    if (record === undefined) continue;
    const reads = record.dependencies ?? [];
    const revertedKeys =
      record === before[logicalId]
        ? () => false
        : (key: string) => !leftAsHeld.get(logicalId)?.has(key);
    const anyRestored = reads.some((id) => back.has(id));
    const kept = reads.filter((id) => updated.has(id) && !restored.has(id)).sort();
    resources[logicalId] = withSecretResends(
      record,
      movesOf(op, before[logicalId]).flatMap(([key, how]): Array<[string, SecretResend]> => {
        if (!revertedKeys(key)) {
          // The record shows the earlier text again, and AWS still holds what the new one gave.
          const textPutBack =
            (how === 'written' || op.secretMoves === undefined) && record !== before[logicalId];
          return anyRestored || textPutBack ? [[key, { move: 'unknown' }]] : [];
        }
        if (how === 'written') return [];
        return kept.length === 0
          ? []
          : [[key, { move: how === 'producer' ? 'moved' : 'unknown', producers: kept }]];
      })
    );
  }
}

/** The producers an earlier rollback that was cut short had put back. */
function alreadyBack(
  ops: readonly CompletedOperation[],
  before: Readonly<Record<string, ResourceState>>
): string[] {
  return ops.flatMap(({ logicalId, changeType, previousState, secretMoves }) =>
    changeType === 'UPDATE' &&
    previousState !== undefined &&
    Object.keys(secretMoves ?? {}).length === 0 &&
    keyOrderFreeJson(before[logicalId]?.properties) === keyOrderFreeJson(previousState.properties)
      ? [logicalId]
      : []
  );
}

/**
 * Marks what this step left as AWS held it, in the save of the step itself: a run killed after
 * that save has no later one, and the record already shows the earlier text.
 */
export function markLeftAsHeld(
  op: CompletedOperation,
  record: ResourceState,
  left: ReadonlySet<string>,
  putBack: ReadonlySet<string> = new Set(),
  deployed?: ResourceState
): ResourceState {
  const reads = (record.dependencies ?? []).some((id) => putBack.has(id));
  return withSecretResends(
    record,
    movesOf(op, deployed).flatMap(([key, how]): Array<[string, SecretResend]> =>
      left.has(key) && (how === 'written' || op.secretMoves === undefined || reads)
        ? [[key, { move: 'unknown' }]]
        : []
    )
  );
}

/**
 * The journal of an older cdkd names no moved property. The records then tell which text moved, and
 * a mask that nothing proves unmoved may have: that cdkd names no secret version behind it.
 */
function movesOf(
  op: CompletedOperation,
  after: ResourceState | undefined
): Array<[string, JournaledSecretMove]> {
  if (op.secretMoves !== undefined) return Object.entries(op.secretMoves);
  if (op.changeType !== 'UPDATE' || op.previousState === undefined) return [];
  const earlier = maskedPropertyFingerprintsOf(op.previousState);
  const now = maskedPropertyFingerprintsOf(after ?? {});
  const versions = new Set(after === undefined ? [] : hiddenPropertyMoves(op.previousState, after));
  return Object.entries(op.previousState.properties ?? {}).flatMap(
    ([key, value]): Array<[string, JournaledSecretMove]> => {
      const text = now.get(key);
      if (text !== undefined && earlier.has(key) && earlier.get(key) !== text) {
        return [[key, 'written']];
      }
      const unproven =
        holdsMaskLeaf(value) &&
        (after === undefined || !sameSources(op.previousState!, after, key));
      return unproven || versions.has(key) ? [[key, 'unknown']] : [];
    }
  );
}

/** Whether both records say what each mask in the property `key` stands for, and it is the same. */
function sameSources(before: ResourceState, after: ResourceState, key: string): boolean {
  const of = (record: ResourceState): string =>
    JSON.stringify(
      comparableSourcesOf(record).filter(
        ({ path }) => path[0] === 'properties' && String(path[1]) === key
      )
    );
  return of(before) !== '[]' && of(before) === of(after);
}

/** Those of the moves that two equal records do not show. */
export const hiddenMoves = (op: CompletedOperation, after?: ResourceState): string[] =>
  movesOf(op, after).flatMap(([key, how]) => (how === 'written' ? [] : [key]));

/** The marks for what this update sent and its rollback could not show as put back. */
export function unrevertedMoves(op: CompletedOperation): Array<[string, SecretResend]> {
  return movesOf(op, undefined).map(([key]) => [key, { move: 'unknown' }]);
}
