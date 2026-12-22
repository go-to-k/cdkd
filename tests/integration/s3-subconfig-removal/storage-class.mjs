// Uses the SDK because the AWS CLI may not model DefaultStorageClass yet.
import { createRequire } from 'node:module';

// Resolve from the repository root, whose SDK version floor has this API.
const require = createRequire(new URL('../../../package.json', import.meta.url));
const {
  S3Client,
  GetBucketDefaultStorageClassCommand,
  PutBucketDefaultStorageClassCommand,
} = require('@aws-sdk/client-s3');

const [verb, bucket, region, storageClass] = process.argv.slice(2);
if (!bucket || !region || (verb !== 'get' && !(verb === 'put' && storageClass))) {
  console.error('usage: node storage-class.mjs get <bucket> <region> | put <bucket> <region> <class>');
  process.exit(2);
}

const client = new S3Client({ region });
if (verb === 'put') {
  await client.send(
    new PutBucketDefaultStorageClassCommand({
      Bucket: bucket,
      DefaultStorageClassConfiguration: { DefaultStorageClass: storageClass },
    })
  );
} else {
  const resp = await client.send(new GetBucketDefaultStorageClassCommand({ Bucket: bucket }));
  // Print `none` when absent, never the STANDARD default, so an empty answer cannot pass an
  // assertion.
  process.stdout.write(`${resp.DefaultStorageClassConfiguration?.DefaultStorageClass ?? 'none'}\n`);
}
