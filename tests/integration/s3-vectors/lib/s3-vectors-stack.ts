import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';

export class S3VectorsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Exercise the #609 Tags backfill: the bucket gains user tags wired
    // through `CreateVectorBucket.tags` and read back via
    // `ListTagsForResource`. The L1 `CfnVectorBucket` accepts a standard
    // `Array<cdk.CfnTag>`.
    //
    // CDKD_TEST_UPDATE=true mutates the tag set so a second deploy exercises
    // the in-place Tags UPDATE path (TagResource for env-changed + owner-added,
    // UntagResource for team-removed) — the path that was a silent no-op before
    // this fix. VectorBucketName is held constant (it is create-only; changing
    // it would force a replacement, not an update).
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const tags = isUpdate
      ? [
          { key: 'env', value: 'cdkd-integ-updated' }, // changed value
          { key: 'owner', value: 'cdkd' }, // added
          // 'team' removed
        ]
      : [
          { key: 'env', value: 'cdkd-integ' },
          { key: 'team', value: 'platform' },
        ];

    // Issue #1385: the provider read the encryption sub-keys with the WRONG
    // CFn spellings (`SSEType` / `KMSKeyArn`), so both lookups were always
    // `undefined` and CreateVectorBucket silently shipped the account-default
    // encryption instead of this customer-managed key. `EncryptionConfiguration`
    // is create-only, so it is held CONSTANT across the CDKD_TEST_UPDATE branch
    // above (a change would force a replacement, not the Tags in-place update
    // that phase exercises).
    // Default key policy (account root) only — deliberately NO
    // `s3vectors.amazonaws.com` grant. This fixture proves the CONFIGURATION
    // reaches AWS (CreateVectorBucket / GetVectorBucket both succeed and echo
    // the key back); it writes no vectors, so it would not catch an
    // AccessDenied on the actual encrypt path. That is out of scope for #1385,
    // which is purely about the CFn key spelling never reaching the SDK call.
    const key = new kms.Key(this, 'VectorBucketKey', {
      description: 'cdkd s3-vectors integ CMK (issue #1385)',
      enableKeyRotation: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const vectorBucket = new s3vectors.CfnVectorBucket(this, 'VectorBucket', {
      vectorBucketName: `${this.stackName}-vector-bucket`.toLowerCase(),
      encryptionConfiguration: {
        sseType: 'aws:kms',
        kmsKeyArn: key.keyArn,
      },
      tags,
    });

    // PR #8389: LoggingConfiguration (added by the 2026-12-16 schema refresh;
    // not yet typed in this aws-cdk-lib, hence the override). The baseline
    // deploy sets it, CDKD_TEST_UPDATE=true changes its prefix and date
    // source, and CDKD_TEST_REMOVAL=true (with the update mode, so the tags
    // stay the sibling it keeps) removes it, which turns logging off as
    // CloudFormation does. CloudFormation needed no bucket policy on the
    // target for PutVectorBucketLogging, so none is declared here.
    const logBucket = new s3.Bucket(this, 'VectorLogBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // Log objects AWS delivers during the run would otherwise fail the
      // bucket's delete.
      autoDeleteObjects: true,
    });
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      vectorBucket.addPropertyOverride('LoggingConfiguration', {
        TargetBucket: logBucket.bucketName,
        TargetPrefix: isUpdate ? 'vlogs-updated/' : 'vlogs/',
        TargetObjectKeyFormat: {
          PartitionedPrefix: { PartitionDateSource: isUpdate ? 'DeliveryTime' : 'EventTime' },
        },
      });
    }

    new cdk.CfnOutput(this, 'VectorLogBucketName', {
      value: logBucket.bucketName,
      description: 'S3 bucket the vector bucket logs to (PR #8389)',
    });

    new cdk.CfnOutput(this, 'VectorBucketName', {
      value: vectorBucket.ref,
      description: 'S3 Vector Bucket name',
    });

    // Issue #5309: no `vectorBucketName`. The CFn schema leaves it optional
    // (CloudFormation generates one); the provider used to refuse the create.
    // No tags or encryption, so the update phase leaves it untouched: its
    // generated name must survive that redeploy.
    const namelessBucket = new s3vectors.CfnVectorBucket(this, 'NamelessVectorBucket', {});

    // Issue #6749: an in-stack index (Cloud Control route: no SDK provider).
    // Every destroy deletes it just before its bucket, whose delete refuses a
    // bucket still listing an index, so the destroys measure that the index
    // has left the listing by then; Phase 1.9's needle names the out-of-stack
    // index alone.
    // By ARN: the index's `VectorBucketName` is a bare name (at most 63
    // characters), and this bucket's `Ref` resolves to its ARN there.
    new s3vectors.CfnIndex(this, 'StackIndex', {
      vectorBucketArn: namelessBucket.attrVectorBucketArn,
      dataType: 'float32',
      dimension: 4,
      distanceMetric: 'cosine',
    });

    new cdk.CfnOutput(this, 'NamelessVectorBucketName', {
      value: namelessBucket.ref,
      description: 'Generated name of the nameless S3 Vector Bucket',
    });

    new cdk.CfnOutput(this, 'VectorBucketKeyArn', {
      value: key.keyArn,
      description: 'CMK the vector bucket must be encrypted with',
    });
  }
}
