// Reads or writes a bucket's DefaultStorageClass (go-to-k/cdkd#7461) through
// cdkd's own @aws-sdk/client-s3: the AWS CLI may not model the API yet.
//
//   node storage-class.mjs get <bucket> <region>          -> prints the class
//   node storage-class.mjs put <bucket> <region> <class>
import { createRequire } from 'node:module';

// Resolved from the repository root, whose floor is the first release with the API.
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
  // Absent (no configuration in the response) prints as `none`, never as the
  // STANDARD default, so an assertion cannot pass on an empty answer.
  process.stdout.write(`${resp.DefaultStorageClassConfiguration?.DefaultStorageClass ?? 'none'}\n`);
}
