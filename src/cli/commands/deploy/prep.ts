import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { ExportIndexStore } from '../../../state/export-index-store.js';
import type { AwsClients } from '../../../utils/aws-clients.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import {
  legacyStateBucketFallbackRegion,
  reconcileExportIndexRegion,
  withOtherIndexRemoval,
  type EffectiveRegion,
} from '../../region-options.js';
import {
  resolveStateBucketWithDefaultAndSource,
  stateBucketExistenceConfirmed,
} from '../../config-loader.js';
import { ensureAwsEmulatorStateBucket } from '../emulator-auto-bootstrap.js';
import type { DeployCommandOptions } from './types.js';
import type { ConsoleLogger } from '../../../utils/logger.js';

export async function prepareStateInfra(args: {
  options: DeployCommandOptions;
  region: string;
  effectiveRegion: EffectiveRegion;
  awsClients: AwsClients;
  logger: ConsoleLogger;
}): Promise<{
  stateBucket: string;
  preflightStateBackend: S3StateBackend;
  exportIndexStore: ExportIndexStore;
}> {
  const { options, region, effectiveRegion, awsClients, logger } = args;
  if (!options.dryRun) {
    await ensureAwsEmulatorStateBucket({
      cliBucket: options.stateBucket,
      region,
      s3: awsClients.s3,
      sts: awsClients.sts,
    });
  }
  const resolvedStateBucket = await resolveStateBucketWithDefaultAndSource(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );
  const stateBucket = resolvedStateBucket.bucket;

  const preflightStateBackend = new S3StateBackend(
    awsClients.s3,
    {
      bucket: stateBucket,
      prefix: options.statePrefix,
    },
    {
      region,
      ...(options.profile && { profile: options.profile }),
    }
  );
  await preflightStateBackend.verifyBucketExists({
    existenceAlreadyProbed: stateBucketExistenceConfirmed(resolvedStateBucket),
  });

  const runIndexRegion = await reconcileExportIndexRegion({
    effective: effectiveRegion,
    probe: preflightStateBackend,
    statePrefix: options.statePrefix,
    logger,
  });
  const newIndexStore = (indexRegion: string): ExportIndexStore =>
    new ExportIndexStore(
      awsClients.s3,
      stateBucket,
      options.statePrefix,
      indexRegion,
      preflightStateBackend,
      { profile: options.profile }
    );
  const exportIndexStore = withOtherIndexRemoval(newIndexStore(runIndexRegion), {
    effective: effectiveRegion,
    runIndexRegion,
    statePrefix: options.statePrefix,
    probe: preflightStateBackend,
    createStore: newIndexStore,
    logger,
  });
  return { stateBucket, preflightStateBackend, exportIndexStore };
}

export async function fetchCallerIdentity(region: string) {
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const stsClient = new STSClient({
    ...awsClientDefaults(),
    region,
  });
  try {
    return await stsClient.send(new GetCallerIdentityCommand({}));
  } finally {
    stsClient.destroy();
  }
}
