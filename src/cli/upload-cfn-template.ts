import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
import { resolveBucketRegion } from '../utils/aws-region-resolver.js';
import type { TemplateFormat } from './yaml-cfn.js';
import { expectedOwnerParam } from '../utils/expected-bucket-owner.js';
import { purgeNoncurrentKeyVersions } from '../state/s3-noncurrent-version-purge.js';
import { getLogger } from '../utils/logger.js';
import { migrateTmpKey } from '../state/state-key-layout.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { s3ClientDefaults } from '../utils/s3-client-defaults.js';

export const CFN_TEMPLATE_BODY_LIMIT = 51_200;

export const CFN_TEMPLATE_URL_LIMIT = 1_048_576;

export { MIGRATE_TMP_PREFIX } from '../state/state-key-layout.js';

export interface CfnUploadS3ClientOpts {
  profile?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
}

export interface UploadCfnTemplateArgs {
  bucket: string;
  body: string;
  stackName: string;
  format?: TemplateFormat;
  s3ClientOpts?: CfnUploadS3ClientOpts;
}

export async function uploadCfnTemplate(
  args: UploadCfnTemplateArgs
): Promise<{ url: string; s3Uri: string; cleanup: () => Promise<void> }> {
  const { bucket, body, stackName, format, s3ClientOpts } = args;
  const region = await resolveBucketRegion(bucket, {
    ...(s3ClientOpts?.profile && { profile: s3ClientOpts.profile }),
    ...(s3ClientOpts?.credentials && { credentials: s3ClientOpts.credentials }),
  });
  const s3 = new S3Client({
    ...awsClientDefaults({ profile: s3ClientOpts?.profile }),
    ...s3ClientDefaults(),
    region,
    ...(s3ClientOpts?.profile && { profile: s3ClientOpts.profile }),
    ...(s3ClientOpts?.credentials && { credentials: s3ClientOpts.credentials }),
  });
  const ext = format === 'yaml' ? 'yaml' : 'json';
  const contentType = format === 'yaml' ? 'application/x-yaml' : 'application/json';
  const key = migrateTmpKey(stackName, String(Date.now()), ext);
  try {
    await s3.send(
      new PutObjectCommand({
        ...(await expectedOwnerParam(s3)),
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      })
    );
  } catch (err) {
    s3.destroy();
    throw err;
  }
  const { urlSuffix } = derivePartitionAndUrlSuffix(region);
  const url = `https://${bucket}.s3.${region}.${urlSuffix}/${key}`;
  // State bucket is versioned: purge old versions even if delete fails; purge errors must not
  // replace the delete's error.
  const cleanup = async (): Promise<void> => {
    try {
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key, ...(await expectedOwnerParam(s3)) })
      );
    } finally {
      try {
        await purgeNoncurrentKeyVersions(s3, bucket, [key], {
          requestFields: await expectedOwnerParam(s3),
          logger: getLogger(),
          objectDescription: 'the transient CloudFormation template body uploaded for this command',
        });
      } catch (purgeError) {
        getLogger().warn(
          `Could not purge noncurrent versions of the transient template ` +
            `s3://${bucket}/${key}; its previous versions survive and remain readable ` +
            `via GetObject with a VersionId. Grant s3:ListBucketVersions and ` +
            `s3:DeleteObjectVersion on the state bucket, or purge the key by hand. ` +
            `Underlying error: ` +
            `${describeAwsFailure(purgeError).detail}`
        );
      } finally {
        s3.destroy();
      }
    }
  };
  return { url, s3Uri: `s3://${bucket}/${key}`, cleanup };
}

export const LARGE_INLINE_RESOURCE_THRESHOLD = 4096;

export interface LargeInlineResource {
  logicalId: string;
  resourceType: string;
  approxBytes: number;
}

export function findLargeInlineResources(
  template: Record<string, unknown>,
  threshold: number = LARGE_INLINE_RESOURCE_THRESHOLD
): LargeInlineResource[] {
  const result: LargeInlineResource[] = [];
  const resources = template['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return result;
  }
  for (const [logicalId, resource] of Object.entries(resources as Record<string, unknown>)) {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) continue;
    const r = resource as Record<string, unknown>;
    const resourceType = typeof r['Type'] === 'string' ? (r['Type'] as string) : '<unknown>';
    const properties = r['Properties'];
    if (properties === undefined || properties === null) continue;
    let approxBytes: number;
    try {
      approxBytes = JSON.stringify(properties).length;
    } catch {
      continue;
    }
    if (approxBytes >= threshold) {
      result.push({ logicalId, resourceType, approxBytes });
    }
  }
  result.sort((a, b) => b.approxBytes - a.approxBytes);
  return result;
}
