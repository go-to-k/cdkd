import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../provisioning/protection-refusal.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../types/state.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { green } from '../../utils/colors.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deleteSkippedMessage } from '../delete-outcome.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { createSecretMasker, maskSecretsInText, unionOfSecretBags } from '../secret-redaction.js';
import { orphanRecordsPrintingBag } from '../secret-name-needles.js';
import { deleteMinTimeoutMs, withOwnDeleteDeadline } from '../own-delete-deadline.js';
import { untrackedOldCopyNote } from '../old-copy-mismatch.js';
import { withStackRecords } from '../stack-records-scope.js';
import {
  supersededKeptRemedy,
  addSuperseded,
  deleteSupersededEntry,
  removeSuperseded,
  supersededDependentsFirst,
  supersededHeldByOtherTypeWarning,
  supersededHolderOf,
  supersededWaitsFor,
  supersededWaitsForOtherTypeNote,
} from '../superseded-resources.js';
import { secretNameBagFor, stackSecretNameMasker } from './masking.js';
import { ACCESS_KEY_REFUSED_SKIP_REASON, isAccessKeySkipReason } from '../stack-access-keys.js';

/**
 * Run after creates/updates/deletes so users of the old resource have moved off. MUTATES
 * host.supersededResources.
 */
export async function retryCarriedSupersededResources(
  engine: DeployEngine,
  host: Pick<StackState, 'supersededResources'>,
  carried: readonly SupersededResourceRecord[],
  resources: Record<string, ResourceState>,
  options: CarriedRetryOptions = {}
): Promise<boolean> {
  let changed = false;
  if (carried.length === 0) return changed;
  const retryOne = carriedSupersededRetrier(engine, host, resources, options);
  // Dependents first, or a replaced role/group refuses deletion while the old profile or
  // membership holds it.
  for (const entry of supersededDependentsFirst(carried)) {
    if (engine.interrupted) break;
    if (await retryOne(entry)) changed = true;
  }
  return changed;
}

export interface CarriedRetryOptions {
  waitInUse?: boolean;
  /** A queued pass runs in the root's context, which names the root. */
  stackName?: string;
}

export function carriedSupersededRetrier(
  engine: DeployEngine,
  host: Pick<StackState, 'supersededResources'>,
  resources: Record<string, ResourceState>,
  options: CarriedRetryOptions = {}
): (entry: SupersededResourceRecord) => Promise<boolean> {
  const view = {
    ...(options.stackName !== undefined && { stackName: options.stackName }),
    letGoScope: engine.stackRecordsView?.runKey ?? resources,
    live: () => Object.entries(resources),
    survivors: () => Object.entries(resources),
  };
  return async (entry) => {
    let changed = false;
    const { logicalId } = entry;
    const { physicalId, resourceType } = entry.state;
    const bag = unionOfSecretBags([
      secretNameBagFor(engine.secretsRun, logicalId),
      orphanRecordsPrintingBag([entry]),
    ]);
    const holder = supersededHolderOf(entry, resources);
    if (holder !== undefined && supersededWaitsFor(entry, resources).length > 0) {
      withPrintingSecrets(bag, () =>
        engine.logger.warn(
          safeMsg`  ⚠ ${supersededWaitsForOtherTypeNote(entry, holder.resourceType)}`
        )
      );
      return changed;
    }
    if (holder !== undefined) {
      removeSuperseded(host, entry);
      changed = true;
      if (holder.resourceType !== resourceType) {
        withPrintingSecrets(bag, () =>
          engine.logger.warn(
            safeMsg`  ⚠ ${supersededHeldByOtherTypeWarning(entry, holder.resourceType)}`
          )
        );
        return changed;
      }
      withPrintingSecrets(bag, () =>
        engine.logger.debug(
          safeMsg`Superseded ${logicalId} (${displayPhysicalId(resourceType, physicalId)}) is held by a record again; not deleting it`
        )
      );
      return changed;
    }
    await withPrintingSecrets(bag, () =>
      withStackRecords(view, async () => {
        engine.logger.info(
          safeMsg`  Deleting old ${logicalId} (${displayPhysicalId(resourceType, physicalId)}), superseded by an earlier deploy...`
        );
        let outcome;
        try {
          const route = engine.providerRegistry.getProviderFor({
            resourceType,
            ...(entry.state.provisionedBy !== undefined && {
              provisionedBy: entry.state.provisionedBy,
            }),
          });
          outcome = await deleteSupersededEntry(entry, {
            provider: route.provider,
            region: engine.stackRegion,
            maskSecrets: createSecretMasker(bag),
            secretCorpora: [bag],
            maskStackSecretNames: stackSecretNameMasker(engine.secretsRun),
            stop: () => engine.interrupted,
            once: options.waitInUse !== true,
            withDeadline: (context, send) =>
              withOwnDeleteDeadline(
                {
                  logicalId,
                  resourceType,
                  region: engine.stackRegion,
                  minTimeoutMs: deleteMinTimeoutMs({
                    providerRegistry: engine.providerRegistry,
                    provider: route.provider,
                    resourceType,
                    provisionedBy: entry.state.provisionedBy,
                    context,
                  }),
                  label: `Old ${logicalId}`,
                  warn: (message) => engine.logger.warn(message),
                },
                send
              ),
            holderProvider: () => engine.providerRegistry.getProvider(resourceType),
            warn: (message) =>
              engine.logger.warn(
                safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(resourceType, physicalId)}): ${message}`
              ),
            preDeleteSnapshot: {
              clients: engine.options.finalSnapshotClients ?? getAwsClients(),
              logger: {
                info: (message) => engine.logger.info(maskSecretsInText(message, bag)),
                debug: (message) => engine.logger.debug(maskSecretsInText(message, bag)),
              },
            },
          });
        } catch (error) {
          outcome = { kind: 'failed' as const, error };
        }
        if (outcome.kind === 'failed') {
          if (outcome.replacement !== undefined) {
            addSuperseded(host, outcome.replacement);
            changed = true;
          }
          const detail =
            maskSecretsInText(describeAwsFailure(outcome.error).detail, bag) +
            protectionRefusalNote(outcome.error, physicalId);
          engine.logger.warn(
            safeMsg`  ⚠ Failed to delete old resource ${logicalId} (${displayPhysicalId(resourceType, physicalId)}): ${detail}. ${supersededKeptRemedy({ error: outcome.error, resourceType, physicalId })}.`
          );
          return;
        }
        // The guard warned: the row stays recorded; a refusal is an unaddressed delete.
        if (outcome.kind === 'notDeleted' && isAccessKeySkipReason(outcome.reason)) {
          if (outcome.reason === ACCESS_KEY_REFUSED_SKIP_REASON)
            engine.replacementRun.refusedOldCopies++;
          return;
        }
        removeSuperseded(host, entry);
        changed = true;
        if (outcome.kind === 'gone') {
          engine.logger.info(
            safeMsg`  ${green('✓')} Old ${logicalId} (${displayPhysicalId(resourceType, physicalId)}) is already gone; no delete was sent`
          );
          return;
        }
        if (outcome.kind === 'notOurs') {
          engine.logger.warn(
            safeMsg`  ⚠ Old ${logicalId} (${displayPhysicalId(resourceType, physicalId)}) was not deleted: ${outcome.cause}. ${untrackedOldCopyNote(resourceType)}`
          );
          return;
        }
        if (outcome.kind === 'notDeleted') {
          engine.logger.warn(
            safeMsg`  ⚠ ${deleteSkippedMessage(logicalId, displayPhysicalId(resourceType, physicalId), outcome.reason, 'while cleaning up the superseded resource', { commandFreeLine: true })}. Delete it manually — it is no longer tracked in state.`
          );
          return;
        }
        engine.logger.info(
          safeMsg`  ${green('✓')} Old ${logicalId} (${displayPhysicalId(resourceType, physicalId)}) deleted`
        );
      })
    );
    return changed;
  };
}
