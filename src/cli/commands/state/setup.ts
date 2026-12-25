import { plainOrDescribed } from '../../../utils/pasteable-command.js';
import { Option } from 'commander';
import { parseStackRegion } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { S3StateBackend, type StackStateRef } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { formatLockOperation, formatLockOwner } from '../../../state/lock-contention-message.js';
import { type LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { lockHolderLiveness } from '../../../state/lock-holder-liveness.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import { commandExportIndex } from '../../export-index.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
  stackRegionResolver,
} from '../../region-options.js';
import { resolveStateBucketWithDefault } from '../../config-loader.js';
import { describedStackRef } from './refs.js';

export type StateSetup = Awaited<ReturnType<typeof setupStateBackend>>;

/** Callers MUST call the returned dispose() in a finally block. */
export async function setupStateBackend(options: {
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  roleArn?: string;
}): Promise<{
  stateBackend: S3StateBackend;
  lockManager: LockManager;
  awsClients: AwsClients;
  region: string;
  regionFor: (stackName: string) => Promise<string>;
  bucket: string;
  prefix: string;
  exportIndexStore: ExportIndexStore;
  dispose: () => void;
}> {
  // Fold --region once here, before it reaches any SDK client, ARN or state key.
  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  // Pass the region explicitly: the SDK's own chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  const region = effectiveRegion.region;
  const bucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );
  const prefix = options.statePrefix;
  const stateConfig = { bucket, prefix };
  const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
    region,
    ...(options.profile && { profile: options.profile }),
  });
  const lockManager = new LockManager(awsClients.s3, stateConfig);

  await stateBackend.verifyBucketExists();

  const exportIndexStore = await commandExportIndex({
    effective: effectiveRegion,
    s3: awsClients.s3,
    bucket: stateConfig.bucket,
    prefix: stateConfig.prefix,
    profile: options.profile,
    stateBackend,
    logger: getLogger(),
  });

  return {
    stateBackend,
    lockManager,
    awsClients,
    region,
    regionFor: stackRegionResolver({
      effective: effectiveRegion,
      probe: stateBackend,
      logger: getLogger(),
    }),
    bucket,
    prefix,
    exportIndexStore,
    // The backend may have replaced its S3 client, which awsClients.destroy() does not reach.
    dispose: () => {
      awsClients.destroy();
      stateBackend.destroyClient();
    },
  };
}

export function renderRecovery(
  options: { profile?: string | undefined },
  setup: { bucket: string; prefix: string }
): LockRecoveryContext {
  return { profile: options.profile, stateBucket: setup.bucket, statePrefix: setup.prefix };
}

export function sortRefs(refs: StackStateRef[]): StackStateRef[] {
  return refs.slice().sort((a, b) => {
    if (a.stackName < b.stackName) return -1;
    if (a.stackName > b.stackName) return 1;
    const ar = a.region ?? '￿';
    const br = b.region ?? '￿';
    if (ar < br) return -1;
    if (ar > br) return 1;
    return 0;
  });
}

export function stackRegionOption(): Option {
  return new Option(
    '--stack-region <region>',
    'Region of the stack record to operate on. Required when the same stack name has state in multiple regions.'
  ).argParser(parseStackRegion);
}

export async function warnOnLiveForeignLock(
  lockManager: LockManager,
  stackName: string,
  region: string | undefined,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  try {
    const info = await lockManager.getLockInfo(stackName, region);
    // An unreadable expiry warns on purpose.
    if (!info) return;
    const expiryKnown = Number.isFinite(info.expiresAt);
    if (expiryKnown && info.expiresAt <= Date.now()) return;
    const where = region
      ? describedStackRef({ stackName, region })
      : `${plainOrDescribed(stackName, 'stack name')} (legacy lock key)`;
    const owner = info.owner ? formatLockOwner(info.owner) : '';
    const operation = info.operation ? `, operation: ${formatLockOperation(info.operation)}` : '';
    const liveness = owner && expiryKnown ? lockHolderLiveness(info.owner) : undefined;
    logger.warn(
      safeMsg`Force-releasing a LIVE lock on ${where} ` +
        safeMsg`${owner ? `held by ${owner}${operation}` : 'held by an unnamed holder'}. ` +
        (liveness?.state === 'running'
          ? `That process is still running and will keep writing; its next state write `
          : liveness?.state === 'gone'
            ? safeMsg`No process ${liveness.pid} is running on this machine, so that run was probably ` +
              `killed or crashed; if it is still writing after all, its next state write `
            : expiryKnown
              ? `The lock has not expired, so a process may still be writing; its next state write `
              : `The lock records no readable expiry, so a process may still be writing; its next state write `) +
        `may recreate the record being removed here.`
    );
  } catch {
    // Best-effort: a lock read never blocks `state orphan`.
  }
}
