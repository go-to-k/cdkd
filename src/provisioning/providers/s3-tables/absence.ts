import {
  GetNamespaceCommand,
  GetTableBucketCommand,
  GetTableCommand,
} from '@aws-sdk/client-s3tables';
import type { S3TablesProvider } from '../s3-tables-provider.js';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';
import { arnInRegion } from '../orphan-absence-ids.js';

/** A table bucket ARN `create()` records. */
const TABLE_BUCKET_ARN =
  /^arn:aws[a-z-]*:s3tables:[a-z0-9-]+:\d{12}:bucket\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** A namespace or table name. */
const TABLE_ITEM_NAME = /^[a-z0-9_]{1,255}$/;

/**
 * go-to-k/cdkd#7977: whether S3 Tables holds nothing under a table bucket's
 * ARN, a namespace's `<bucketARN>|<namespace>` or a table's
 * `<bucketARN>|<namespace>|<name>`: the `Get*` on exactly those keys answers
 * `NotFoundException` (for a parent, also a segment of the id) in the
 * stack's region, which the bucket ARN must name too.
 */
export async function readS3TablesAbsence(
  this: S3TablesProvider,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  const [bucketArn = '', namespace, name, ...rest] = physicalId.split('|');
  if (!TABLE_BUCKET_ARN.test(bucketArn) || rest.length > 0) return undefined;
  if (!arnInRegion(bucketArn, 's3tables', expectedRegion, /^bucket\//)) return undefined;
  const client = this.getClient();
  let probe: () => Promise<boolean | undefined>;
  if (resourceType === 'AWS::S3Tables::TableBucket' && namespace === undefined) {
    probe = async () => {
      const resp = await client.send(new GetTableBucketCommand({ tableBucketARN: bucketArn }));
      return resp.arn === bucketArn ? false : undefined;
    };
  } else if (
    resourceType === 'AWS::S3Tables::Namespace' &&
    namespace !== undefined &&
    TABLE_ITEM_NAME.test(namespace) &&
    name === undefined
  ) {
    probe = async () => {
      const resp = await client.send(
        new GetNamespaceCommand({ tableBucketARN: bucketArn, namespace })
      );
      return resp.namespace?.[0] === namespace ? false : undefined;
    };
  } else if (
    resourceType === 'AWS::S3Tables::Table' &&
    namespace !== undefined &&
    TABLE_ITEM_NAME.test(namespace) &&
    name !== undefined &&
    TABLE_ITEM_NAME.test(name)
  ) {
    probe = async () => {
      const resp = await client.send(
        new GetTableCommand({ tableBucketARN: bucketArn, namespace, name })
      );
      return resp.name === name ? false : undefined;
    };
  } else {
    return undefined;
  }
  return readAbsenceInRegion(client, expectedRegion, probe, (error) =>
    errorNamed(error, 'NotFoundException')
  );
}
