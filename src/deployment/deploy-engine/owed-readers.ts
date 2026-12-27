import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { onlyRechecks } from '../../analyzer/diff-calculator/in-place-promotion.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { secretResendOf, withSecretResends } from '../secret-resends.js';
import {
  holdsSameReferenceText,
  inputFingerprinter,
  valueTextVerdict,
  type MaskedInputSources,
} from '../masked-property-fingerprints.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import { noteMovedOutputs } from './output-generations.js';
import { resourcesReading } from './template-readers.js';
import {
  provenMoveOf,
  secretMoveOf,
  secretRotationOf,
  worstMove,
  type SecretMove,
} from './sent-verdicts.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { isCreateOnlyCredentialAttribute } from '../../provisioning/create-only-credential-attributes.js';
import { suppliersOf } from './masking/noecho-attributes.js';
import { asIsMessage, displayIdent, safeMsg } from '../../utils/display-safe.js';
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
    noteMovedOutputs(engine, logicalId, template, conditions, moveOf, moveOf);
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
      () => 'unknown',
      () => false
    );
    return;
  }
  const sentMoveOf: MoveOf = (attribute) => secretMoveOf(engine, logicalId, attribute) ?? 'same';
  const moveOf: MoveOf = (attribute) =>
    provenMoveOf(engine, logicalId, attribute) ??
    worstMove([anew ? 'unknown' : 'same', sentMoveOf(attribute)]);
  const holdsSecret = mayHoldSecret(run, logicalId, resources[logicalId]);
  noteMovedOutputs(
    engine,
    logicalId,
    template,
    conditions,
    moveOf,
    (attribute) =>
      provenMoveOf(engine, logicalId, attribute) ??
      worstMove([
        anew ? 'unknown' : 'same',
        secretRotationOf(engine, logicalId, attribute) ?? 'same',
      ]),
    (attribute) =>
      holdsSecret || isCreateOnlyCredentialAttribute(change.resourceType, attribute ?? '')
  );
  const owed = maskedReadersOf(logicalId, resources, template, conditions, moveOf, sentMoveOf);
  if (owed.size > 0) run.owedReaders.set(logicalId, owed);
}

function mayHoldSecret(
  run: DeployEngine['secretsRun'],
  logicalId: string,
  record: ResourceState | undefined
): boolean {
  if (record === undefined) return true;
  return (
    (run.perResourceSecrets.get(logicalId)?.size ?? 0) > 0 ||
    (run.sentVerdicts.get(logicalId)?.keys.size ?? 0) > 0 ||
    (record.noEchoAttributeNames?.length ?? 0) > 0 ||
    (record.noEchoLeaves?.length ?? 0) > 0 ||
    [record.properties, record.attributes].some(
      (bag) => holdsMaskLeaf(bag) || valueMentionsDynamicReference(bag)
    )
  );
}

/**
 * A reader still built from the same text needs nothing where only the way its producer is written
 * changed. Call after `noteOwedReaders`, whose marks a save in between must hold.
 */
export async function dropReadersOfARewrite(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined,
  sourcesOf: () => MaskedInputSources | undefined
): Promise<void> {
  const { owedReaders, sentVerdicts, missedOutputMoves } = engine.secretsRun;
  const owed = owedReaders.get(logicalId);
  const rewritten = sentVerdicts.get(logicalId)?.rewritten;
  if (owed === undefined || !rewritten?.size || missedOutputMoves.has(logicalId)) return;
  const sources = sourcesOf();
  for (const [reader, keys] of owed) {
    const desired = template.Resources[reader]?.Properties ?? {};
    const fingerprints = sources && inputFingerprinter(desired, sources);
    for (const key of [...keys.keys()]) {
      if (secretResendOf(resources[reader] ?? {}, key) !== undefined) continue;
      const moves: SecretMove[] = [];
      eachAttributeRead(takenFnIfArms(desired[key], conditions ?? {}), (target, attribute) => {
        if (target === logicalId) moves.push(rewritten.get(attribute ?? '') ?? 'moved');
      });
      const move = worstMove(moves);
      if (move === 'moved') continue;
      const sameText =
        (await valueTextVerdict(resources[reader], key, fingerprints)) === 'same' ||
        (await holdsSameReferenceText(resources[reader]?.properties?.[key], key, fingerprints));
      if (!sameText) continue;
      if (move === 'same') keys.delete(key);
      else keys.set(key, move);
    }
    if (keys.size === 0) owed.delete(reader);
  }
  if (owed.size === 0) owedReaders.delete(logicalId);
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
  for (const reader of resourcesReading(template, logicalId)) {
    const record = Object.hasOwn(resources, reader) ? resources[reader] : undefined;
    if (record === undefined || reader === logicalId) continue;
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

/** What makes the deploy that sends their readers have the values of `producers` again. */
export function supplyAgain(
  producers: Iterable<string>,
  context: Parameters<typeof suppliersOf>[1]
): string {
  const isStack = (id: string): boolean =>
    context.resources[id]?.resourceType === 'AWS::CloudFormation::Stack';
  const ids = [...producers];
  const change = [
    ...suppliersOf(
      ids.filter((id) => !isStack(id)),
      context
    ).map((id) => displayIdent(id)),
    ...ids
      .filter(isStack)
      .map((id) => safeMsg`the resource inside ${displayIdent(id)} that supplies the value`),
  ].join(', ');
  return safeMsg`change a property of ${change} in the next deploy (for a custom resource, a nonce; for an access key, its Serial)`;
}

/** Says which readers this deploy left behind: the plan ran before their producer was sent. */
export function warnOfOwedReaders(
  engine: Pick<DeployEngine, 'secretsRun' | 'logger' | 'options'>,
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
    engine.logger.warn(
      safeMsg`${displayIdent(reader)}: ${shown(keys)} was not sent: it reads ${shown(producers)}, which this deploy updated, and the secret there may have changed. ` +
        (engine.options.parentStackInfo !== undefined
          ? 'A later deploy runs this nested stack only if something in it or its parameters changes. To send the value, '
          : 'The next deploy sends it, or says so again where it cannot read the value. To be sure, ') +
        safeMsg`${asIsMessage(supplyAgain(producers, context))}.`
    );
  }
}

/** `record` with each key it was not sent marked, so that the next deploy sends it. */
export function withOwedReadsMarked(
  owedReaders: OwedReaders,
  logicalId: string,
  record: ResourceState
): ResourceState {
  if (owedReaders.size === 0) return record;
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

/** Where a reader finds that `key` moved, so that its mark still says so if it is not sent. */
export function noteReadMoved(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  key: string,
  resources: Record<string, ResourceState>
): void {
  const { owedReaders } = engine.secretsRun;
  let marked = false;
  for (const readers of owedReaders.values()) {
    const moves = readers.get(logicalId);
    if (moves?.get(key) !== 'unknown') continue;
    moves.set(key, 'moved');
    marked = true;
  }
  const record = resources[logicalId];
  if (marked && record !== undefined) {
    resources[logicalId] = withOwedReadsMarked(owedReaders, logicalId, record);
  }
}
