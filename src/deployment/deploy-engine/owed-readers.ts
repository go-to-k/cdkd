import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { onlyRechecks } from '../../analyzer/diff-calculator/in-place-promotion.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { withSecretResends } from '../secret-resends.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import { noteMovedOutputs } from './output-generations.js';
import { secretMoveOf, worstMove, type SecretMove } from './sent-verdicts.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { isCreateOnlyCredentialAttribute } from '../../provisioning/create-only-credential-attributes.js';
import { suppliersOf } from './masking/noecho-attributes.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { isCustomResourceType } from '../secret-redaction/secret-attribute-keys.js';

/** Per producer, the keys of its readers that still hold what it returned before. */
export type OwedReaders = Map<string, Map<string, Map<string, SecretResend['move']>>>;

/**
 * Call when an update ended. No plan of a later run sees that a masked value moved, so a reader
 * that this run does not send must be marked in its own record, in the save that records the
 * producer.
 */
export function noteOwedReaders(
  engine: Pick<DeployEngine, 'secretsRun' | 'options'>,
  logicalId: string,
  change: ResourceChange,
  replaced: boolean,
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined
): void {
  const run = engine.secretsRun;
  for (const readers of run.owedReaders.values()) readers.delete(logicalId);
  // A new resource, or a handler that ran, may return another value for the same properties.
  const anew = replaced || isCustomResourceType(change.resourceType);
  const missed = run.missedOutputMoves.get(logicalId);
  if (missed !== undefined) {
    const moveOf: MoveOf = (attribute) => missed.get(attribute ?? '') ?? 'same';
    const owed = maskedReadersOf(logicalId, resources, template, conditions, moveOf);
    if (owed.size > 0) run.owedReaders.set(logicalId, owed);
    for (const reader of owed.keys()) {
      resources[reader] = withOwedReadsMarked(run.owedReaders, reader, resources[reader]!);
    }
    return;
  }
  const verdict = run.sentVerdicts.get(logicalId);
  if (verdict?.sent === false) return;
  if (!anew && verdict === undefined) {
    // It holds no secret, but an output may join its value to one.
    noteMovedOutputs(
      engine,
      logicalId,
      template,
      conditions,
      (attribute) =>
        isCreateOnlyCredentialAttribute(change.resourceType, attribute ?? '') ? 'same' : 'unknown',
      true
    );
    return;
  }
  const sentMoveOf: MoveOf = (attribute) => secretMoveOf(engine, logicalId, attribute) ?? 'same';
  const moveOf: MoveOf = (attribute) =>
    worstMove([anew ? 'unknown' : 'same', sentMoveOf(attribute)]);
  noteMovedOutputs(engine, logicalId, template, conditions, moveOf);
  const owed = maskedReadersOf(logicalId, resources, template, conditions, moveOf, sentMoveOf);
  if (owed.size > 0) run.owedReaders.set(logicalId, owed);
}

type MoveOf = (attribute: string | undefined) => SecretMove;

function maskedReadersOf(
  logicalId: string,
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined,
  moveOf: MoveOf,
  /** For a reader recorded in plain text: the producer held no secret before. */
  plainMoveOf: MoveOf = () => 'same'
): Map<string, Map<string, SecretResend['move']>> {
  const found = new Map<string, Map<string, SecretResend['move']>>();
  for (const [reader, record] of Object.entries(resources)) {
    if (reader === logicalId || !Object.hasOwn(template.Resources, reader)) continue;
    const desired = template.Resources[reader]?.Properties ?? {};
    for (const [key, value] of Object.entries(record.properties ?? {})) {
      if (!Object.hasOwn(desired, key)) continue;
      const readMoveOf = holdsMaskLeaf(value) ? moveOf : plainMoveOf;
      const moves: SecretMove[] = [];
      eachAttributeRead(takenFnIfArms(desired[key], conditions ?? {}), (target, attribute) => {
        if (target === logicalId) moves.push(readMoveOf(attribute));
      });
      const move = worstMove(moves);
      if (move !== 'same') found.set(reader, (found.get(reader) ?? new Map()).set(key, move));
    }
  }
  return found;
}

export function hasMaskedReader(
  logicalId: string,
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate | undefined,
  conditions: Record<string, boolean> | undefined
): boolean {
  return (
    template !== undefined &&
    maskedReadersOf(logicalId, resources, template, conditions, () => 'moved').size > 0
  );
}

/** Whether an update of more than a possible move, or a create, reads `logicalId`, also through others. */
export function suppliesSentReader(
  logicalId: string,
  plan: ReadonlyMap<string, ResourceChange> | undefined,
  template: CloudFormationTemplate | undefined,
  conditions: Record<string, boolean> | undefined
): boolean {
  const seen = new Set([logicalId]);
  for (const producer of seen) {
    for (const [id, change] of plan ?? []) {
      if (seen.has(id) || (change.changeType !== 'UPDATE' && change.changeType !== 'CREATE')) {
        continue;
      }
      let reads = false;
      const desired = takenFnIfArms(template?.Resources[id]?.Properties, conditions ?? {});
      eachAttributeRead(desired, (target) => (reads ||= target === producer));
      if (!reads) continue;
      const own = (change.propertyChanges ?? []).some((pc) => pc.inPlacePropagated !== true);
      if (change.changeType === 'CREATE' || (own && !onlyRechecks(change))) return true;
      seen.add(id);
    }
  }
  return false;
}

/** Says which readers this deploy left behind: the plan ran before their producer was sent. */
export function warnOfOwedReaders(
  engine: Pick<DeployEngine, 'secretsRun' | 'logger'>,
  context: Parameters<typeof suppliersOf>[1]
): void {
  const left = new Map<string, { keys: Set<string>; producers: Set<string> }>();
  for (const [producer, readers] of engine.secretsRun.owedReaders) {
    for (const [reader, keys] of readers) {
      const at = left.get(reader) ?? { keys: new Set(), producers: new Set() };
      for (const key of keys.keys()) at.keys.add(key);
      at.producers.add(producer);
      if (at.keys.size > 0) left.set(reader, at);
    }
  }
  for (const [reader, { keys, producers }] of left) {
    const shown = (ids: Iterable<string>): string =>
      [...ids].map((id) => displayIdent(id)).join(', ');
    const stacks = [...producers].filter(
      (id) => context.resources[id]?.resourceType === 'AWS::CloudFormation::Stack'
    );
    const change = [
      ...suppliersOf(
        [...producers].filter((id) => !stacks.includes(id)),
        context
      ).map((id) => displayIdent(id)),
      ...stacks.map(
        (id) => safeMsg`the resource inside ${displayIdent(id)} that supplies the value`
      ),
    ].join(', ');
    engine.logger.warn(
      safeMsg`${displayIdent(reader)}: ${shown(keys)} was not sent: it reads ${shown(producers)}, which this deploy updated, and the secret there may have changed. ` +
        `The next deploy sends it, or refuses where it cannot read the value again. To be sure, ` +
        `change a property of ${change} in that deploy (for a custom resource, a nonce; for an ` +
        `access key, its Serial).`
    );
  }
}

/** `record` with each key it was not sent marked, so that the next deploy sends it. */
export function withOwedReadsMarked(
  owedReaders: OwedReaders,
  logicalId: string,
  record: ResourceState
): ResourceState {
  const marks = new Map<string, SecretResend & { producers: string[] }>();
  for (const [producer, readers] of owedReaders) {
    for (const [key, move] of readers.get(logicalId) ?? []) {
      const recorded = record.properties?.[key];
      // Plain text differs from the secret by itself.
      if (!holdsMaskLeaf(recorded) && !valueMentionsDynamicReference(recorded)) continue;
      const mark = marks.get(key) ?? { move, producers: [] };
      marks.set(key, {
        move: mark.move === 'moved' ? 'moved' : move,
        producers: [...mark.producers, producer].sort(),
      });
    }
  }
  return withSecretResends(record, marks);
}
