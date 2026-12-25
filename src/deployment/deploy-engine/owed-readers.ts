import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { onlyRechecks } from '../../analyzer/diff-calculator/in-place-promotion.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import {
  owedPassedSecret,
  passedSecretSendFailed,
  PASSED_SECRET_MACS,
  resendPassedSecretMacs,
} from '../passed-secret-marks.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { isCustomResourceType } from '../secret-redaction/secret-attribute-keys.js';

/** Per producer, the keys of its readers that still hold what it returned before. */
export type OwedReaders = Map<string, Map<string, Set<string>>>;

/**
 * Call when an update ended. No plan of a later run sees that a masked value moved, so a reader
 * that this run does not send must be marked in its own record, in the save that records the
 * producer.
 */
export function noteOwedReaders(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  change: ResourceChange,
  replaced: boolean,
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined
): void {
  const run = engine.secretsRun;
  for (const readers of run.owedReaders.values()) readers.delete(logicalId);
  if (run.unsentUpdates.has(logicalId)) return;
  // A custom resource runs its handler, which may return another value for the same properties.
  const moved =
    replaced || isCustomResourceType(change.resourceType) || run.sentUnprovenMask.has(logicalId);
  if (!moved) return;
  const owed = maskedReadersOf(logicalId, resources, template, conditions);
  if (owed.size > 0) run.owedReaders.set(logicalId, owed);
}

function maskedReadersOf(
  logicalId: string,
  resources: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined
): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const [reader, record] of Object.entries(resources)) {
    if (reader === logicalId || !Object.hasOwn(template.Resources, reader)) continue;
    const desired = template.Resources[reader]?.Properties ?? {};
    for (const [key, value] of Object.entries(record.properties ?? {})) {
      if (!holdsMaskLeaf(value) || !Object.hasOwn(desired, key)) continue;
      eachAttributeRead(takenFnIfArms(desired[key], conditions ?? {}), (target) => {
        if (target === logicalId) found.set(reader, (found.get(reader) ?? new Set()).add(key));
      });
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
    template !== undefined && maskedReadersOf(logicalId, resources, template, conditions).size > 0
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

/** `record` with each key it was not sent marked, so that the next deploy sends it. */
export function withOwedReadsMarked(
  owedReaders: OwedReaders,
  logicalId: string,
  record: ResourceState
): ResourceState {
  const producers = new Map<string, string[]>();
  for (const [producer, readers] of owedReaders) {
    for (const key of readers.get(logicalId) ?? []) {
      if (!holdsMaskLeaf(record.properties?.[key])) continue;
      producers.set(key, [...(producers.get(key) ?? []), producer]);
    }
  }
  if (producers.size === 0) return record;
  const macs: Record<string, Record<string, unknown>> = { ...record.noEchoValueMacs };
  for (const [key, ids] of producers) {
    // One an earlier run left is not undone with what this run did.
    const marked = passedSecretSendFailed(record, key)
      ? resendPassedSecretMacs(owedPassedSecret(record, key) ? [] : undefined)
      : resendPassedSecretMacs(ids);
    macs[key] = { ...(Object.hasOwn(macs, key) && macs[key]), [PASSED_SECRET_MACS]: marked };
  }
  return { ...record, noEchoValueMacs: macs } as ResourceState;
}
