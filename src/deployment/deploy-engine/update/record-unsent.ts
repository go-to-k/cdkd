import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import { isOwedOnly } from '../../create-only-credential-reads.js';
import { hasMaskedReader, suppliesSentReader } from '../owed-readers.js';
import { secretResendOf, withoutSecretResends } from '../../secret-resends.js';
import {
  secretMoveReadBy,
  secretRotationOf,
  worstMove,
  type SecretMove,
} from '../sent-verdicts.js';
import type { FreshNoEchoLeaf } from '../../secret-redaction.js';
import { liveHoldsFreshLeaves, type FreshNoEchoReadback } from '../../deploy-value-equality.js';
import { readsOnlyUnchangedChildren } from '../../nested-output-reads.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import {
  unrecordedReferencesNote,
  withSpelledBackfill,
} from '../../masked-property-fingerprints.js';
import type { ResolvedUpdateInputs } from './resolve-inputs.js';
import { withPropertySourcesOf } from '../../secret-redaction/masked-sources/records.js';
import { withRefreshedReadVersions } from '../read-provenance-moved.js';
import { withSplitTextRecorded } from './settle-split-pieces.js';
import { stampRepairedKeys } from './repeated-secret-repair.js';

/** What a run that proved everything unchanged still records. */
export interface UnsentUpdate {
  logicalId: string;
  record: ResourceState;
  stateResources: Record<string, ResourceState>;
  /** What this run would send, and the secrets in it. */
  resolved: Pick<ResolvedUpdateInputs, 'desiredProps' | 'resolvedProps' | 'updateSecrets'>;
  /** Properties written another way that hold the value sent before. */
  sentAgain: ReadonlySet<string>;
  /** Recorded in the clear until now: the save masks them. */
  newlyHidden: readonly string[];
  provenanceUnchanged: Parameters<typeof withRefreshedReadVersions>[1];
  judgedSplits: Parameters<typeof withSplitTextRecorded>[1];
}

export function recordUnsentUpdate(
  engine: Pick<DeployEngine, 'secretsRun'>,
  unsent: UnsentUpdate
): void {
  const { logicalId, record, stateResources, provenanceUnchanged, judgedSplits } = unsent;
  const now = (): ResourceState => stateResources[logicalId] ?? record;
  if (record.secretResends !== undefined) {
    stateResources[logicalId] = withoutSecretResends(now());
  }
  if (provenanceUnchanged.length > 0) {
    stateResources[logicalId] = withRefreshedReadVersions(now(), provenanceUnchanged);
  }
  if (unsent.sentAgain.size + unsent.newlyHidden.length > 0) {
    // Else the next comparison finds the property written another way again.
    const stamped = { ...now() };
    stampRepairedKeys(
      stamped,
      unsent.sentAgain,
      unsent.resolved.desiredProps,
      engine.secretsRun.perResourceInputFingerprints.get(logicalId) ?? {},
      unsent.newlyHidden
    );
    const spelled = engine.secretsRun.perResourceSpelledFingerprints.get(logicalId);
    stateResources[logicalId] =
      spelled === undefined ? stamped : withSpelledBackfill(stamped, spelled);
  }
  if (unsent.sentAgain.size > 0) {
    const { resolvedProps, updateSecrets } = unsent.resolved;
    stateResources[logicalId] = withPropertySourcesOf(
      now(),
      resolvedProps,
      unsent.sentAgain,
      updateSecrets
    );
  }
  if (judgedSplits.size > 0) {
    stateResources[logicalId] = withSplitTextRecorded(
      now(),
      judgedSplits,
      unsent.resolved.desiredProps,
      engine.secretsRun.perResourceInputFingerprints.get(logicalId)
    );
  }
}

/** Nothing is sent, so nothing else records or names these. */
export async function noteUnsentUpdate(
  engine: DeployEngine,
  { logicalId, record, stateResources }: UnsentUpdate
): Promise<void> {
  for (const key of engine.secretsRun.unrecordedReferences.get(logicalId)?.keys() ?? []) {
    engine.logger.warn(unrecordedReferencesNote(logicalId, key, false));
  }
  const spelled = engine.secretsRun.perResourceSpelledFingerprints.get(logicalId);
  if (spelled !== undefined) {
    stateResources[logicalId] = withSpelledBackfill(stateResources[logicalId] ?? record, spelled);
  }
  await engine.earlier?.warnOfHiddenText?.(stateResources, logicalId);
}

/** Whether a read that gave only the mask is known to have moved: two equal masks prove nothing. */
export function readsMovedUnread(
  { context, resolvedProps }: Pick<ResolvedUpdateInputs, 'context' | 'resolvedProps'>,
  moveOf: (key: string) => SecretMove
): boolean {
  return (
    (context.redactedAttributeReads?.length ?? 0) > 0 &&
    Object.entries(resolvedProps).some(
      ([key, value]) => holdsMaskLeaf(value) && moveOf(key) === 'moved'
    )
  );
}

/** Call for a resource not sent because AWS holds its secrets: they serve its readers. */
export function noteProvenHeld(
  engine: Pick<DeployEngine, 'secretsRun'>,
  record: ResourceState,
  logicalId: string,
  /** By what the record says it was last sent. */
  unmoved: ReadonlySet<string>,
  readBack: readonly string[]
): void {
  engine.secretsRun.provenHeldKeys.set(
    logicalId,
    new Set([
      ...readBack,
      ...[...unmoved].filter((key) => secretResendOf(record, key) === undefined),
    ])
  );
}

/** The same for a reader of such resources that nothing changed. */
export function noteUnmovedReads(
  engine: Parameters<typeof secretMoveReadBy>[0],
  record: ResourceState,
  logicalId: string,
  desired: Readonly<Record<string, unknown>>,
  conditions: Record<string, boolean> | undefined
): void {
  const unmoved = Object.keys(desired).filter(
    (key) => secretMoveReadBy(engine, desired[key], conditions) === 'same'
  );
  if (unmoved.length > 0) noteProvenHeld(engine, record, logicalId, new Set(unmoved), []);
}

/**
 * The keys of a reader proven to hold what this deploy would send: built from the same text as what
 * was sent, of secrets that stayed at their versions, or read back from AWS where no record shows
 * whether their producer moved.
 */
export async function heldReaderKeys(
  engine: Pick<DeployEngine, 'secretsRun' | 'replacementRun'>,
  logicalId: string,
  record: ResourceState,
  resolved: Pick<ResolvedUpdateInputs, 'resourceType' | 'resolvedProps' | 'sameTextOverProducers'>,
  proofs: {
    /** Of a property, with the arms of its conditions taken. */
    source: (key: string) => unknown;
    leavesAt: (key: string) => readonly FreshNoEchoLeaf[];
    settled: (key: string) => boolean;
    versionMoveOf: (key: string, valueProven: boolean) => SecretMove;
    readOnce: () => Promise<FreshNoEchoReadback>;
    /** False where the resource is sent anyway: then only what costs no read is told. */
    mayHold: boolean;
  }
): Promise<{ byText: string[]; byRead: string[] }> {
  const byText: string[] = [];
  const byRead: string[] = [];
  if (!proofs.mayHold && leftByFailedRun(engine, logicalId)) return { byText, byRead };
  const { unchangedChildRuns, unsentProven, unsentUnproven } = engine.secretsRun;
  const mayRead = proofs.mayHold && unsentUnproven.size > 0;
  const unsent = {
    has: (id: string): boolean =>
      unchangedChildRuns.has(id) || unsentProven.has(id) || unsentUnproven.has(id),
  };
  for (const key of Object.keys(resolved.resolvedProps)) {
    const leaves = proofs.leavesAt(key);
    if (leaves.length === 0) continue;
    if (
      secretResendOf(record, key) === undefined &&
      secretMoveReadBy(engine, proofs.source(key), undefined, secretRotationOf) === 'same' &&
      proofs.versionMoveOf(key, true) === 'same' &&
      (await resolved.sameTextOverProducers(key))
    ) {
      byText.push(key);
      continue;
    }
    if (!mayRead || proofs.settled(key)) continue;
    if (!readsOnlyUnchangedChildren(proofs.source(key), unsent, engine.replacementRun.plan))
      continue;
    const read = await proofs.readOnce();
    if ('failure' in read || !Object.hasOwn(read.live, key)) continue;
    if (liveHoldsFreshLeaves(read.live, resolved, key, leaves)) byRead.push(key);
  }
  return { byText, byRead };
}

/** The failed update may have reached AWS with other properties than the record's. */
function leftByFailedRun(engine: Pick<DeployEngine, 'replacementRun'>, logicalId: string): boolean {
  return (engine.replacementRun.ccCreateSegments ?? []).some((segment) =>
    (segment.failedOperations ?? []).some(
      (op) => op.logicalId === logicalId && op.changeType === 'UPDATE'
    )
  );
}

/**
 * AWS holds the secrets this deploy would send. Its readers may still hold what it held before, and
 * a failed update may have left its other properties.
 */
export function mustSendHeld(
  engine: Pick<DeployEngine, 'replacementRun'>,
  logicalId: string,
  held: {
    moves: readonly SecretMove[];
    byMac: boolean;
    resources: Record<string, ResourceState>;
    template: CloudFormationTemplate | undefined;
    conditions: Record<string, boolean> | undefined;
  }
): boolean {
  const { byMac, resources, template, conditions } = held;
  if (leftByFailedRun(engine, logicalId)) return true;
  if (worstMove(held.moves) === 'moved')
    return hasMaskedReader(logicalId, resources, template, conditions);
  // What AWS reports back is served without a send.
  return byMac && suppliesSentReader(logicalId, engine.replacementRun.plan, template, conditions);
}

/** An unfinished nested stack whose parameters are as written, and only owed a moved secret: it stays marked. */
export function unfinishedOwesOnly(
  change: ResourceChange,
  record: ResourceState,
  properties: Readonly<Record<string, unknown>>
): boolean {
  return (
    change.nestedChildUnfinished === true &&
    (change.propertyChanges ?? []).length > 0 &&
    (change.propertyChanges ?? []).every((pc) => isOwedOnly(pc, record, properties))
  );
}

/** Names, before they are sent, the keys whose references this deploy could not record. */
export function warnUnrecordedReferences(engine: DeployEngine, logicalId: string): void {
  for (const [key, shown] of engine.secretsRun.unrecordedReferences.get(logicalId) ?? []) {
    if (!shown) engine.logger.warn(unrecordedReferencesNote(logicalId, key, true));
  }
}
