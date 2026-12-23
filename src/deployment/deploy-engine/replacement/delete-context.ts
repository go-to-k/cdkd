import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  PRE_DELETE_SNAPSHOT_TYPES,
  buildFinalSnapshotIdentifier,
  ccRoutedFinalSnapshotIdentifier,
  createPreDeleteFinalSnapshot,
  replacementDeletePolicy,
  unsupportedFinalSnapshotError,
} from '../../../provisioning/final-snapshot.js';
import { getAwsClients } from '../../../utils/aws-clients.js';
import { stackSecretNameMasker } from '../masking.js';
import type { ReplacementDeps } from './run-state.js';

export function replacementDeleteContext(
  deps: ReplacementDeps,
  updateReplacePolicy: string | undefined
): {
  deletionPolicy: string;
  skipFinalSnapshot?: true;
  maskStackSecretNames: (text: string) => string;
} {
  return {
    deletionPolicy: replacementDeletePolicy(updateReplacePolicy),
    ...(deps.options.skipFinalSnapshot === true && { skipFinalSnapshot: true as const }),
    maskStackSecretNames: stackSecretNameMasker(deps.secretsRun()),
  };
}

export async function prepareFinalSnapshotForDelete(
  deps: ReplacementDeps,
  logicalId: string,
  resourceType: string,
  currentResource: {
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    properties?: Record<string, unknown> | undefined;
    attributes?: Record<string, unknown> | undefined;
  },
  policy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined,
  mask?: (text: string) => string
): Promise<string | undefined> {
  const attemptStartedAt = Date.now();
  if (policy !== 'Snapshot' || deps.options.skipFinalSnapshot === true) return undefined;
  if (ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType) && currentResource.provisionedBy !== 'cc-api') {
    return buildFinalSnapshotIdentifier(currentResource.physicalId, resourceType);
  }
  if (ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType)) {
    return ccRoutedFinalSnapshotIdentifier({
      resourceType,
      logicalId,
      physicalId: currentResource.physicalId,
      region: deps.stackRegion,
      logger: deps.logger,
      skipFlagHint: '--skip-final-snapshot',
      ...(mask !== undefined && { mask }),
      properties: currentResource.properties,
    });
  }
  if (PRE_DELETE_SNAPSHOT_TYPES.has(resourceType)) {
    // An EBS snapshot completed before this delete began misses later writes; never reuse it.
    await takePreDeleteSnapshot(deps, logicalId, resourceType, currentResource.physicalId, mask, {
      attemptStartedAt,
      recorded: { recordedAttributes: currentResource.attributes },
    });
    return undefined;
  }
  throw unsupportedFinalSnapshotError(logicalId, resourceType, '--skip-final-snapshot');
}

/**
 * For PRE_DELETE_SNAPSHOT types the returned id only marks the snapshot as owed; the delete takes
 * it.
 */
export async function prepareCreateFirstFinalSnapshot(
  deps: ReplacementDeps,
  logicalId: string,
  resourceType: string,
  currentResource: {
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    properties?: Record<string, unknown> | undefined;
    attributes?: Record<string, unknown> | undefined;
  },
  policy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined,
  mask?: (text: string) => string
): Promise<string | undefined> {
  if (
    policy === 'Snapshot' &&
    deps.options.skipFinalSnapshot !== true &&
    PRE_DELETE_SNAPSHOT_TYPES.has(resourceType)
  ) {
    return buildFinalSnapshotIdentifier(currentResource.physicalId, resourceType);
  }
  return prepareFinalSnapshotForDelete(
    deps,
    logicalId,
    resourceType,
    currentResource,
    policy,
    mask
  );
}

export function owesPreDeleteSnapshot(
  resourceType: string,
  finalSnapshotIdentifier: string | undefined
): boolean {
  return finalSnapshotIdentifier !== undefined && PRE_DELETE_SNAPSHOT_TYPES.has(resourceType);
}

export async function takePreDeleteSnapshot(
  deps: ReplacementDeps,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  mask: ((text: string) => string) | undefined,
  options: Parameters<typeof createPreDeleteFinalSnapshot>[5]
): Promise<void> {
  // Use region-pinned clients: a concurrent stack can repoint getAwsClients(), and a NotFound
  // would skip the snapshot.
  const logger =
    mask === undefined
      ? deps.logger
      : {
          info: (message: string) => deps.logger.info(mask(message)),
          debug: (message: string) => deps.logger.debug(mask(message)),
        };
  const clients = deps.options.finalSnapshotClients ?? getAwsClients();
  await createPreDeleteFinalSnapshot(resourceType, physicalId, logicalId, clients, logger, options);
}
