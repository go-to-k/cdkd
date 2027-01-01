import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { explicitNamePropertyFor } from '../../../provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState, StackOrphanRecord, StackState } from '../../../types/state.js';
import { keepRetainedAccessKeys } from '../../stack-access-keys.js';
import { displayIdent, displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  type OrphanAdoptionOutcome,
  makeSiblingClaimReader,
  planOrphanAdoption,
} from '../../orphan-adoption.js';
import type { CompletedOperation, FailedOperation } from '../../rollback-executor.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import { orphanRecordsPrintingBag } from '../../secret-name-needles.js';
import { keepPersistedPlainRecordLeaves } from '../../rollback-executor/replay-secrets.js';
import { applyNoEchoPersist, noEchoPositionSources } from '../noecho.js';
import {
  isSameGenerationBag,
  redactionClaimOf,
  maskSecretsInText,
  redactForState,
  scrubResourceRecord,
  maskAtCoordinates,
  noEchoCoordinatesOf,
} from '../../secret-redaction.js';
import { withDefinitionsMasked } from '../../secret-redaction/off-template-echo.js';
import {
  markWrittenFromDeployedTemplate,
  withMaskedPropertyFingerprints,
} from '../../masked-property-fingerprints.js';
import {
  collectTrimmedAt,
  type TrimmedAtByToken,
  withTrimmedAt,
} from '../../trimmed-references.js';
import type { RollbackDeps } from './deps.js';

export function redactOperationsForJournal<T extends CompletedOperation | FailedOperation>(
  deps: RollbackDeps,
  operations: T[]
): T[] {
  return operations.map((op) => {
    const secrets = deps.secretsRun().perResourceSecrets.get(op.logicalId);
    const templateProps = deps.secretsRun().perResourceTemplateProps.get(op.logicalId);
    const sources =
      templateProps === undefined ? undefined : noEchoPositionSources(deps.noEchoRun());
    const byPosition = <B>(bag: B, resolverOrder: boolean): B =>
      sources === undefined || templateProps === undefined
        ? bag
        : maskAtCoordinates(
            bag,
            noEchoCoordinatesOf(templateProps, bag, {
              ...sources,
              resourceType: op.resourceType,
              resolverOrder,
            })
          );
    if ((!secrets || secrets.size === 0) && !op.previousState && sources === undefined) return op;
    const ownSecrets = secrets ?? new Map<string, string>();
    const next = { ...op } as CompletedOperation & FailedOperation;
    if (next.properties) {
      const properties = next.properties;
      next.properties = byPosition(
        templateProps === undefined
          ? redactForState(properties, { provenance: 'value-scan', secrets: ownSecrets })
          : redactForState(properties, {
              provenance: 'template-derived',
              secrets: ownSecrets,
              source: templateProps,
              generation: redactionClaimOf(properties),
            }),
        isSameGenerationBag(properties)
      );
    }
    if (next.attemptedProperties) {
      const attempted = next.attemptedProperties;
      next.attemptedProperties = byPosition(
        templateProps === undefined
          ? redactForState(attempted, { provenance: 'value-scan', secrets: ownSecrets })
          : redactForState(attempted, {
              provenance: 'template-derived',
              secrets: ownSecrets,
              source: templateProps,
              generation: 'same-generation',
            }),
        true
      );
      const trims: TrimmedAtByToken = new Map();
      collectTrimmedAt(next.attemptedProperties, attempted, '/properties', [ownSecrets], trims);
      const provenance = withTrimmedAt(undefined, trims);
      if (provenance !== undefined) next.attemptedReferenceProvenance = provenance;
      if (next.customResourceStackId !== undefined) {
        const run = deps.secretsRun();
        const stamped = withMaskedPropertyFingerprints(
          { properties: next.attemptedProperties } as ResourceState,
          markWrittenFromDeployedTemplate({}),
          templateProps,
          secrets,
          run.fingerprintNoEchoValues,
          run.perResourceInputFingerprints.get(op.logicalId)
        );
        next.maskedPropertyFingerprints = stamped.maskedPropertyFingerprints;
        next.maskedPropertyInputFingerprints = stamped.maskedPropertyInputFingerprints;
      }
    }
    if (next.forwardUnsettledValues) {
      const forward = next.forwardUnsettledValues;
      next.forwardUnsettledValues = byPosition(
        templateProps === undefined
          ? redactForState(forward, { provenance: 'value-scan', secrets: ownSecrets })
          : redactForState(forward, {
              provenance: 'template-derived',
              secrets: ownSecrets,
              source: templateProps,
              generation: 'same-generation',
            }),
        true
      );
    }
    if (next.previousState) {
      // Keep 'state-readback' explicit: the derived default can mask the baseline that a rollback
      // restores.
      const previous = next.previousState;
      const adopted = adoptedOrphanRecords.get(deps.owner);
      const loaded = adopted?.has(op.logicalId) ? adopted.get(op.logicalId) : previous;
      const redacted = applyNoEchoPersist(
        deps.noEchoRun(),
        deps.noEchoDeps(),
        op.logicalId,
        previous,
        keepPersistedPlainRecordLeaves(
          scrubResourceRecord(previous, ownSecrets, undefined, 'state-readback', {
            observed: isSameGenerationBag(previous.observedProperties)
              ? 'same-generation'
              : 'unproven',
          }),
          previous,
          loaded ?? {}
        ),
        undefined,
        {},
        undefined,
        true
      );
      if (next.cutOffMarks !== undefined) {
        const { cutOffMarks, ...bare } = next;
        const [marked] = redactOperationsForJournal<FailedOperation>(deps, [
          { ...bare, previousState: { ...previous, ...cutOffMarks } },
        ]);
        const { unsettledItems } = marked!.previousState!;
        next.cutOffMarks = { ...cutOffMarks, ...(unsettledItems && { unsettledItems }) };
      }
      // As a save does: an earlier version may have left a secret in the snapshot.
      next.previousState = withDefinitionsMasked({ own: redacted })['own']!;
    }
    return next as unknown as T;
  });
}

const adoptedOrphanRecords = new WeakMap<object, Map<string, ResourceState | undefined>>();

/** Mutates currentState in place: later code reads and saves this same object. */
export async function adoptRollbackOrphans(
  deps: RollbackDeps,
  currentState: StackState,
  effectiveTemplate: CloudFormationTemplate
): Promise<OrphanAdoptionOutcome> {
  const records = currentState.orphans ?? [];
  const named = orphanRecordsPrintingBag(records);
  const plan = await withPrintingSecrets(named, () =>
    planOrphanAdoption({
      records,
      // Read before the adoption splice below, so resources adopted now do not count as already
      // managed.
      managedLogicalIds: new Set(Object.keys(currentState.resources)),
      template: effectiveTemplate,
      stackName: currentState.stackName,
      region: deps.stackRegion,
      getProvider: (type, provisionedBy) =>
        deps.providerRegistry.getProviderFor({
          resourceType: type,
          ...(provisionedBy !== undefined && { provisionedBy }),
        }).provider,
      nameProperties: (type) => {
        const property = explicitNamePropertyFor(type);
        return property === undefined ? [] : [property];
      },
      readSiblingClaims: makeSiblingClaimReader({
        stateBackend: deps.stateBackend,
        selfStackName: currentState.stackName,
        selfRegion: deps.stackRegion,
        logger: deps.logger,
      }),
      logger: { debug: (m) => deps.logger.debug(m) },
      newScheme: currentState.stackInstanceId !== undefined,
    })
  );

  for (const notice of plan.notices) deps.logger.info(maskSecretsInText(notice, named));
  for (const warning of plan.warnings) deps.logger.warn(maskSecretsInText(warning, named));

  // Install before the refusal throw, so a refused run never leaves an earlier run's map.
  const adoptedFrom = new Map<string, ResourceState | undefined>();
  adoptedOrphanRecords.set(deps.owner, adoptedFrom);

  if (plan.refusals.length > 0) {
    throw new Error(
      safeMsg`Deploy refused — cdkd left ${plan.refusals.length} resource(s) in AWS that it cannot ` +
        'safely re-adopt:' +
        plan.refusals.map((r) => safeMsg`\n  ${maskSecretsInText(r, named)}`).join('')
    );
  }

  for (const [logicalId, record] of Object.entries(plan.adopted)) {
    adoptedFrom.set(logicalId, records.findLast((r) => r.logicalId === logicalId)?.state);
    currentState.resources[logicalId] = record;
    deps.logger.info(
      safeMsg`Adopting ${displayIdent(logicalId)} (${displayIdent(record.resourceType)}) left in AWS ` +
        safeMsg`by an earlier rollback as ${displaySafe(maskSecretsInText(String(displayPhysicalId(record.resourceType, record.physicalId)), named))}`
    );
  }
  if (records.length > 0) {
    await keepDroppedOrphanKeys(records, plan.remaining, currentState.resources);
    currentState.orphans = plan.remaining;
  }

  return plan;
}

/** A dropped orphan row naming a key its logical id's record does not hold goes to `retained.json`. */
async function keepDroppedOrphanKeys(
  records: readonly StackOrphanRecord[],
  remaining: readonly StackOrphanRecord[],
  managed: Readonly<Record<string, ResourceState | undefined>>
): Promise<void> {
  const left = new Set(remaining);
  for (const record of records) {
    if (left.has(record)) continue;
    const current = managed[record.logicalId];
    const { resourceType, physicalId } = record.state ?? {};
    if (current?.resourceType === resourceType && current?.physicalId === physicalId) continue;
    await keepRetainedAccessKeys(resourceType, record.logicalId, physicalId);
  }
}
