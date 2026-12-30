import { withGuardReadRetry } from '../../../deployment/guard-read-retry.js';
import { withJournaledBaselines } from '../../../deployment/journaled-baseline-scope.js';
import { neverReadPathsOf } from '../../../provisioning/never-read-paths.js';
import {
  filledPropertiesNote,
  keptPropertiesNote,
} from '../../../deployment/secret-redaction/moved-secret.js';
import { settleUnreadKeysAtCapture } from '../../../provisioning/unread-keys.js';
import { withoutSiblingBusStatements } from '../../../provisioning/event-bus-statements.js';
import { withoutRedactedSiblingMembers } from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { withAwsReadRecordedKeys } from '../../../state/unsettled-properties.js';
import { getLogger } from '../../../utils/logger.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  keepRecordedLiteralLeaves,
  maskObservedAtCoordinates,
  maskOffTemplateEchoes,
  maskedLeafCoordinatesOf,
  leavesInOrderOf,
  noEchoLeavesOf,
  redactForState,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { buildReadCurrentStateContext } from '../drift.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { hasUnverifiableParameterRefusal, type StackState } from '../../../types/state.js';
import { secretNamePrintingBags } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import type { ObservedBaselineRefusals } from './types.js';
import { stampCcUnsetKeysAtCapture } from '../../../provisioning/cc-unset-at-capture.js';
import {
  reconcileImportedProperties,
  reportImportedPendingChanges,
  type PendingChangeOutcome,
} from './pending-changes.js';
import { priorRecordOf } from './stack-state.js';
import { priorUnderKeysOf } from '../../../provisioning/readback-key-aliases.js';
import { reportDeployedDifferences } from './deployed-drift-baseline.js';
import {
  baselineHoldingExpected,
  type ExpectedBaseline,
} from '../../../deployment/expected-baseline.js';

/** Empty on purpose: redaction here is by position only. */
const NO_RECORDED_SECRETS: RecordedSecretValues = new Map();

function hasNoComparableConfiguration(resourceType: string): boolean {
  return (
    resourceType.startsWith('Custom::') ||
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType === 'AWS::CloudFormation::Stack'
  );
}

export interface ObservedCaptureOptions {
  /** Records of the region's other stacks. */
  siblings?: ReadCurrentStateContext['siblings'];
  only?: ReadonlySet<string>;
  loadJournal?: Parameters<typeof withJournaledBaselines>[1];
  /** Asked before the readback reaches the baseline or the recorded properties. */
  refuses?: (logicalId: string, readback: Record<string, unknown>) => boolean;
}

/**
 * Every captured bag must be redacted: readbacks hold decrypted secrets. Refused records must end
 * with no observedProperties.
 */
export async function captureObservedForImportedResources(
  stackState: StackState,
  providerRegistry: ProviderRegistry,
  logger: ReturnType<typeof getLogger>,
  unsafeObservedBaselineLogicalIds: ObservedBaselineRefusals,
  rebuiltLogicalIds: ReadonlySet<string>,
  reconcile: 'reconcile-with-aws' | ReadonlySet<string>,
  existingState?: StackState | null,
  options: ObservedCaptureOptions = {}
): Promise<void> {
  const otherStackWriters = options.siblings;
  const entries = Object.entries(stackState.resources ?? {}).filter(
    ([logicalId]) => options.only?.has(logicalId) ?? true
  );
  if (entries.length === 0) return;
  const reconciles = (logicalId: string): boolean =>
    rebuiltLogicalIds.has(logicalId) &&
    (reconcile === 'reconcile-with-aws' || reconcile.has(logicalId));
  const seedsDeployed = (logicalId: string): boolean =>
    rebuiltLogicalIds.has(logicalId) &&
    reconcile !== 'reconcile-with-aws' &&
    !reconcile.has(logicalId);
  const deployedOutcomes = new Map<string, { resourceType: string; outcome: ExpectedBaseline }>();
  const pendingOutcomes = new Map<
    string,
    { resourceType: string; outcome: PendingChangeOutcome }
  >();
  const uncompared = new Map<string, string>();
  const noteUncompared = (logicalId: string, resourceType: string): void => {
    if (reconciles(logicalId) && !hasNoComparableConfiguration(resourceType)) {
      uncompared.set(logicalId, resourceType);
    }
  };
  const printingBagOf = secretNamePrintingBags(stackState.resources ?? {}, undefined);

  const captureAll = (captures: () => Promise<void>[]): Promise<void[]> =>
    withJournaledBaselines(
      existingState ?? stackState,
      options.loadJournal ?? (async () => null),
      () => Promise.all(captures())
    );
  await captureAll(() =>
    entries.map(([logicalId, resource]) =>
      withPrintingSecrets(printingBagOf(logicalId), async () => {
        // Skip when properties may not spell the dynamic reference (plaintext leak); preserved
        // refused records keep their marker.
        const preservedRefusal =
          resource.observedBaselineRefused === true && !rebuiltLogicalIds.has(logicalId);
        if (preservedRefusal) {
          delete resource.observedProperties;
          delete resource.lateReadPathsUnsetAtCapture;
          delete resource.observedCaptureMissed;
          logger.debug(
            `observedProperties capture SKIPPED for preserved ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.resourceType)}): a previous 'cdkd import' run refused this record's baseline and this run did not re-import it, so its recorded properties are still the ones that refusal distrusted. Re-import it, or deploy a change to it, to restore a baseline — unless its refusal is an unverifiable-parameter one, which only a replacement or a proving re-import discharges.`
          );
          return;
        }
        const refusals = unsafeObservedBaselineLogicalIds;
        const parameterRefusalStands =
          refusals.unverifiableParameter.has(logicalId) ||
          (hasUnverifiableParameterRefusal(resource) && !refusals.hadDeployedParameterSource);
        if (unsafeObservedBaselineLogicalIds.has(logicalId) || parameterRefusalStands) {
          // Set the marker on the record before returning; this object is what saveState writes.
          resource.observedBaselineRefused = true;
          resource.observedBaselineRefusalReason = parameterRefusalStands
            ? 'unverifiable-parameter'
            : 'incomplete-resolution';
          delete resource.observedProperties;
          delete resource.lateReadPathsUnsetAtCapture;
          delete resource.observedCaptureMissed;
          logger.debug(
            `observedProperties capture SKIPPED for imported ${logicalId} (${resource.resourceType}): the recorded properties cannot be shown to spell every dynamic reference the deployed resource was built from, so they cannot position a redaction — capturing an AWS readback against them could persist a resolved secret in plaintext. Drift will compare against the recorded properties for this resource until ${
              parameterRefusalStands
                ? `it is REPLACED, or re-imported while a CloudFormation stack can prove its parameters were deployed at their 'Default' — an in-place deploy binds the same 'Default' and cannot restore the baseline`
                : `the next successful deploy`
            }.`
          );
          noteUncompared(logicalId, resource.resourceType);
          return;
        }
        // Clear the refusal marker here, not on capture success, or resources with no readback
        // stay refused forever.
        delete resource.observedBaselineRefused;
        delete resource.observedBaselineRefusalReason;
        try {
          const { provider, provisionedBy: routedTo } = providerRegistry.getProviderFor({
            resourceType: resource.resourceType,
            provisionedBy: resource.provisionedBy,
          });
          if (!provider.readCurrentState) {
            noteUncompared(logicalId, resource.resourceType);
            return;
          }
          const contextOf = (): ReadCurrentStateContext =>
            buildReadCurrentStateContext(stackState, logicalId, otherStackWriters);
          // Rebuilt per attempt: a read notes in it what it could not read.
          let captureContext!: ReadCurrentStateContext;
          const readback = await withGuardReadRetry(
            () => {
              captureContext = contextOf();
              return provider.readCurrentState!(
                resource.physicalId,
                logicalId,
                resource.resourceType,
                resource.properties ?? {},
                captureContext
              );
            },
            logicalId,
            { silent: true }
          );
          const held = rebuiltLogicalIds.has(logicalId) ? undefined : { ...resource };
          // Not every provider leaves a sibling's member out, and the readback may be recorded as
          // the declared properties too.
          const observed =
            readback === undefined || readback === RESOURCE_NOT_FOUND
              ? readback
              : withoutRedactedSiblingMembers(
                  resource.resourceType,
                  resource.physicalId,
                  withoutSiblingBusStatements(resource, readback, captureContext),
                  resource.properties,
                  captureContext.siblings,
                  { previous: resource.observedProperties, context: captureContext }
                );
          if (
            observed !== undefined &&
            observed !== RESOURCE_NOT_FOUND &&
            options.refuses?.(logicalId, observed) === true
          ) {
            delete resource.observedProperties;
            delete resource.observedMaskedLeaves;
            resource.observedCaptureMissed = true;
            // Tells the next deploy that an import, not an update, left no baseline here.
            resource.awsReadRecordedKeys ??= [];
            noteUncompared(logicalId, resource.resourceType);
            return;
          }
          if (observed !== undefined && observed !== RESOURCE_NOT_FOUND) {
            delete resource.observedCaptureMissed;
            // Redact by position before persisting: the readback can hold decrypted secrets, and
            // the secrets map is empty here, so value matching finds nothing.
            // A record this import did not rebuild can hold the mask where nothing names it.
            const marked = [
              ...(rebuiltLogicalIds.has(logicalId)
                ? []
                : maskedLeafCoordinatesOf(resource.properties ?? {})),
              ...(noEchoLeavesOf(resource) ?? []),
            ];
            const redacted = keepRecordedLiteralLeaves(
              observed,
              redactForState(
                marked.length > 0
                  ? maskObservedAtCoordinates(
                      observed,
                      resource.properties ?? {},
                      marked,
                      resource.resourceType
                    )
                  : observed,
                {
                  provenance: 'state-baseline',
                  secrets: NO_RECORDED_SECRETS,
                  source: resource.properties ?? {},
                  resourceType: resource.resourceType,
                }
              ),
              resource.properties ?? {}
            );
            const prior = rebuiltLogicalIds.has(logicalId)
              ? priorRecordOf(existingState, logicalId, resource)
              : undefined;
            const echoes = maskOffTemplateEchoes({
              bag: redacted,
              readback: observed,
              properties: resource.properties ?? {},
              noEchoLeaves: resource.noEchoLeaves,
              physicalId: resource.physicalId,
              moved: {
                snapshot: (prior ?? resource).observedProperties,
                neverRead: neverReadPathsOf(provider, resource.resourceType, resource.properties),
                maskedLeaves: (prior ?? resource).observedMaskedLeaves,
              },
              ...(prior
                ? {
                    unsent: true,
                    prior: [
                      priorUnderKeysOf(resource.resourceType, resource.properties ?? {}, prior),
                    ],
                  }
                : { previous: leavesInOrderOf(redacted, resource) }),
              publicTokens: new Set(
                [stackState.region, stackState.stackName].filter(
                  (token): token is string => typeof token === 'string' && token !== ''
                )
              ),
            });
            if (echoes.kept.length > 0) {
              logger.warn(
                safeMsg`${logicalIdShown(logicalId)} (${resourceTypeShown(resource.resourceType)}): ${keptPropertiesNote(echoes.kept)}`
              );
            }
            if (echoes.filled.length > 0) {
              logger.warn(
                safeMsg`${logicalIdShown(logicalId)} (${resourceTypeShown(resource.resourceType)}): ${filledPropertiesNote(echoes.filled)}`
              );
            }
            const read = redactForState(echoes.bag, {
              provenance: 'state-baseline',
              secrets: NO_RECORDED_SECRETS,
              source: resource.properties ?? {},
              resourceType: resource.resourceType,
            });
            if (echoes.leaves.length > 0) resource.observedMaskedLeaves = echoes.leaves;
            else delete resource.observedMaskedLeaves;
            const readContext = buildReadCurrentStateContext(
              stackState,
              logicalId,
              otherStackWriters
            );
            let claimed = resource.properties ?? {};
            if (reconciles(logicalId)) {
              try {
                const outcome = await reconcileImportedProperties({
                  logicalId,
                  resource,
                  provider,
                  observed: read,
                  readContext,
                  unreadKeys: captureContext.unreadKeys ?? new Set(),
                });
                pendingOutcomes.set(logicalId, { resourceType: resource.resourceType, outcome });
                claimed = outcome.properties;
              } catch (err) {
                logger.debug(
                  safeMsg`Comparing imported ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.resourceType)}) with AWS failed: ${err instanceof Error ? err.name : typeof err} — its template properties are recorded as they are.`
                );
                noteUncompared(logicalId, resource.resourceType);
              }
            }
            const expected = await baselineHoldingExpected({
              logicalId,
              record: resource,
              claimed,
              read,
              provider,
              readContext,
              against: rebuiltLogicalIds.has(logicalId) ? 'template' : 'drift-baseline',
            });
            resource.observedProperties = redactForState(expected.baseline, {
              provenance: 'state-baseline',
              secrets: NO_RECORDED_SECRETS,
              source: resource.properties ?? {},
              resourceType: resource.resourceType,
            });
            if (seedsDeployed(logicalId) && !expected.compared) {
              logger.warn(
                safeMsg`Migrated ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.resourceType)}) in ${displayStackName(stackState.stackName)} could not be compared with the template CloudFormation last deployed, so 'cdkd drift' does not report a property AWS holds differently from it.`
              );
            } else if (seedsDeployed(logicalId)) {
              deployedOutcomes.set(logicalId, {
                resourceType: resource.resourceType,
                outcome: expected,
              });
            }
            stampCcUnsetKeysAtCapture(resource, provider, routedTo);
            settleUnreadKeysAtCapture(resource, captureContext.unreadKeys ?? new Set(), held);
          } else {
            noteUncompared(logicalId, resource.resourceType);
          }
        } catch (err) {
          // Never log err.message: a JSON SyntaxError quotes the input, possibly a secret, and
          // there is nothing to mask it with.
          logger.debug(
            `observedProperties capture for imported ${logicalId} (${resource.resourceType}) failed: ${err instanceof Error ? err.name : typeof err} — drift will fall back to template properties for this resource until the next successful deploy.`
          );
          noteUncompared(logicalId, resource.resourceType);
        }
      })
    )
  );
  // Write reconciled properties only after all reads, so no resource's read context sees a
  // half-reconciled sibling.
  for (const [logicalId, { outcome }] of pendingOutcomes) {
    const record = stackState.resources[logicalId];
    if (record !== undefined && outcome.recorded.length > 0) {
      record.properties = outcome.properties;
      stackState.resources[logicalId] = withAwsReadRecordedKeys(record, outcome.recorded);
    }
  }
  if (deployedOutcomes.size > 0) {
    reportDeployedDifferences(logger, displayStackName(stackState.stackName), deployedOutcomes);
  }
  if (pendingOutcomes.size > 0 || uncompared.size > 0) {
    reportImportedPendingChanges(
      logger,
      displayStackName(stackState.stackName),
      pendingOutcomes,
      uncompared
    );
  }
}
