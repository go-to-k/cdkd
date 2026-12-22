import type { CfnTagEntry } from '../../tag-list.js';
import type { CreateContext } from '../../../types/resource.js';
import {
  type ObjectOwnership,
  PutBucketOwnershipControlsCommand,
  type PutBucketOwnershipControlsCommandInput,
} from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../s3-bucket-provider.js';
import { replayWarn } from '../../config-shape.js';
import { parseVersioning, sendVersioning } from './apply-core.js';
import {
  type ParsedBucketEncryption,
  effectiveBucketEncryption,
  parseBucketEncryption,
  sendBucketEncryption,
} from './apply-lifecycle.js';

export interface ConfigurationPlan {
  versioning?: string | null;
  ownership?: ParsedOwnershipControls;
  encryption?: ParsedBucketEncryption;
}

export function parseConfiguration(
  properties: Record<string, unknown>,
  skipDiffManaged: boolean,
  replayOnUnusable: ((message: string) => void) | undefined
): ConfigurationPlan {
  const plan: ConfigurationPlan = {};
  const versioningConfig = properties['VersioningConfiguration'];
  // `!= null`, not truthiness: a falsy malformed value must reach the parser so create refuses it
  // as update does.
  if (!skipDiffManaged && versioningConfig != null) {
    plan.versioning = parseVersioning(versioningConfig, replayOnUnusable) ?? null;
  }

  const ownershipControls = properties['OwnershipControls'] as
    | { Rules: Array<{ ObjectOwnership: string }> }
    | undefined;
  const normalizedOwnership = S3BucketProvider.emptyListConfigToUndefined(
    ownershipControls,
    'Rules'
  );
  // `!== undefined`, not truthiness: a falsy malformed value must be refused on create as on
  // update.
  if (!skipDiffManaged && normalizedOwnership !== undefined) {
    plan.ownership = parseOwnershipControls(normalizedOwnership);
  }

  // readCurrentState emits an empty rules array for no SSE, which AWS rejects on Put; normalize as
  // update does.
  const normalizedEncryption = S3BucketProvider.emptyListConfigToUndefined(
    properties['BucketEncryption'] as
      | { ServerSideEncryptionConfiguration: Array<Record<string, unknown>> }
      | undefined,
    'ServerSideEncryptionConfiguration'
  );
  if (!skipDiffManaged && normalizedEncryption !== undefined) {
    plan.encryption = parseBucketEncryption(normalizedEncryption, replayOnUnusable);
  }
  return plan;
}

/**
 * On update, `skipDiffManaged` leaves versioning, ownership and encryption to applySubConfigDiffs,
 * which handles removal.
 */
export async function applyConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>,
  options: {
    skipDiffManaged?: boolean;
    context?: CreateContext;
    parsed?: ConfigurationPlan;
  } & ({ skipTags: true } | { skipTags?: false; desiredTags: CfnTagEntry[] })
): Promise<Map<string, unknown>> {
  const { skipDiffManaged = false, context } = options;
  const skipTags = options.skipTags === true;
  const desiredTags = options.skipTags === true ? [] : options.desiredTags;
  const overrides = new Map<string, unknown>();
  const plan =
    options.parsed ??
    parseConfiguration(properties, skipDiffManaged, replayWarn(this.logger, context).onUnusable);

  if (plan.versioning === null) overrides.set('VersioningConfiguration', undefined);
  else if (plan.versioning !== undefined) {
    await sendVersioning.call(this, bucketName, plan.versioning);
  }

  if (!skipTags && desiredTags.length > 0) {
    await this.applyTags(bucketName, desiredTags);
  }

  if (plan.ownership !== undefined) {
    await sendOwnershipControls.call(this, bucketName, plan.ownership);
  }

  const publicAccessBlock = properties['PublicAccessBlockConfiguration'] as
    | Record<string, unknown>
    | undefined;
  if (publicAccessBlock) {
    await this.applyPublicAccessBlockConfiguration(bucketName, publicAccessBlock);
  }

  if (plan.encryption !== undefined) {
    await sendBucketEncryption.call(this, bucketName, plan.encryption);
    const kept = await effectiveBucketEncryption(
      properties['BucketEncryption'],
      () => this.readEncryption(bucketName),
      (m) => this.logger.warn(m)
    );
    if (kept !== undefined) overrides.set('BucketEncryption', kept);
  }
  return overrides;
}

export async function applyOwnershipControls(
  this: S3BucketProvider,
  bucketName: string,
  ownershipControls: { Rules: Array<{ ObjectOwnership: string }> }
): Promise<void> {
  await sendOwnershipControls.call(this, bucketName, parseOwnershipControls(ownershipControls));
}

export function parseOwnershipControls(ownershipControls: {
  Rules: Array<{ ObjectOwnership: string }>;
}): ParsedOwnershipControls {
  if (!Array.isArray(ownershipControls?.Rules)) {
    throw new Error(
      `OwnershipControls.Rules must be an array (got ` +
        `${ownershipControls?.Rules === undefined ? 'undefined' : typeof ownershipControls.Rules}` +
        `) — check for an unresolved intrinsic or a mis-nested template value`
    );
  }
  return {
    OwnershipControls: {
      Rules: ownershipControls.Rules.map((r) => ({
        ObjectOwnership: r.ObjectOwnership as ObjectOwnership,
      })),
    },
  };
}

export type ParsedOwnershipControls = Omit<PutBucketOwnershipControlsCommandInput, 'Bucket'>;

export async function sendOwnershipControls(
  this: S3BucketProvider,
  bucketName: string,
  parsed: ParsedOwnershipControls
): Promise<void> {
  await this.s3Client.send(
    new PutBucketOwnershipControlsCommand({ Bucket: bucketName, ...parsed })
  );
  this.logger.debug(`Applied ownership controls to bucket ${this.shown(bucketName)}`);
}
