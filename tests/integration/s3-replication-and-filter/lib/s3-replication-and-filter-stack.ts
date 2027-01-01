import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';

/**   covers: AWS::S3::Bucket, AWS::IAM::Role, AWS::KMS::Key */
export class S3ReplicationAndFilterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const account = cdk.Stack.of(this).account;

    const suffix = process.env.CDKD_TEST_RUN_ID || account;
    const srcName = `cdkd-repl-src-${suffix}`;
    const legacyName = `cdkd-repl-legacy-${suffix}`;
    const dstName = `cdkd-repl-dst-${suffix}`;
    const logName = `cdkd-repl-log-${suffix}`;

    // The auto-delete tag is required: S3 may deliver logs here, and cdkd refuses to delete a
    // non-empty bucket without it.
    const log = new s3.CfnBucket(this, 'LogBucket', {
      bucketName: logName,
      tags: [{ key: 'aws-cdk:auto-delete-objects', value: 'true' }],
      // Set LoggingConfiguration on the L1 prop: an override deep-merges `{}` away.
      loggingConfiguration: update ? {} : { logFilePrefix: 'self/' },
    });
    log.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (process.env.CDKD_TEST_BLOCKED_EMPTY === 'true') {
      log.addPropertyOverride('BucketEncryption', {
        ServerSideEncryptionConfiguration: [
          {
            ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
            BlockedEncryptionTypes: {},
          },
        ],
      });
    }

    // S3 validates the target bucket's policy during PutBucketLogging, so the policy must exist
    // first.
    const logPolicy = new s3.CfnBucketPolicy(this, 'LogBucketPolicy', {
      bucket: logName,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'S3ServerAccessLogsPolicy',
            Effect: 'Allow',
            Principal: { Service: 'logging.s3.amazonaws.com' },
            Action: 's3:PutObject',
            Resource: `arn:aws:s3:::${logName}/access/*`,
            Condition: { StringEquals: { 'aws:SourceAccount': account } },
          },
        ],
      },
    });
    logPolicy.node.addDependency(log);

    const dst = new s3.CfnBucket(this, 'DestBucket', {
      bucketName: dstName,
      versioningConfiguration: { status: 'Enabled' },
    });
    dst.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Key is for the replication rule only: SSE-KMS default encryption on a bucket would widen the
    // drift comparison.
    const replicaKey = new kms.Key(this, 'ReplicaKey', {
      description: 'cdkd s3 replication SSE-KMS integ (#1523)',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    const role = new iam.Role(this, 'ReplicationRole', {
      assumedBy: new iam.ServicePrincipal('s3.amazonaws.com'),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*'],
        resources: [replicaKey.keyArn],
      })
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetReplicationConfiguration', 's3:ListBucket'],
        resources: [`arn:aws:s3:::${srcName}`, `arn:aws:s3:::${legacyName}`],
      })
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          's3:GetObjectVersionForReplication',
          's3:GetObjectVersionAcl',
          's3:GetObjectVersionTagging',
        ],
        resources: [`arn:aws:s3:::${srcName}/*`, `arn:aws:s3:::${legacyName}/*`],
      })
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ReplicateObject', 's3:ReplicateDelete', 's3:ReplicateTags'],
        resources: [`arn:aws:s3:::${dstName}/*`],
      })
    );

    // A V2 filter on any rule would require V2 selectors on every rule in the bucket.
    const emptyFilter = process.env.CDKD_TEST_EMPTY_FILTER === 'true';
    const legacy = new s3.CfnBucket(this, 'LegacyBucket', {
      bucketName: legacyName,
      versioningConfiguration: { status: 'Enabled' },
      replicationConfiguration: {
        role: role.roleArn,
        rules: [
          {
            status: update ? 'Disabled' : 'Enabled',
            destination: { bucket: dst.attrArn },
            ...(update && { id: 'test-rule' }),
            ...(emptyFilter
              ? { filter: {}, priority: 12, deleteMarkerReplication: { status: 'Disabled' } }
              : update && process.env.CDKD_TEST_REMOVAL !== 'true' && { prefix: 'archive/' }),
          },
        ],
      },
    });
    legacy.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const src = new s3.CfnBucket(this, 'SourceBucket', {
      bucketName: srcName,
      versioningConfiguration: { status: 'Enabled' },
      loggingConfiguration: {
        destinationBucketName: logName,
        logFilePrefix: 'access/',
        // Set on the L1 prop: an override deep-merges `PartitionedPrefix: {}` away.
        targetObjectKeyFormat: {
          partitionedPrefix: update ? {} : { partitionDateSource: 'EventTime' },
        },
      },
      // Must stay non-default: AWS defaults to all_storage_classes_128K, so asserting that would
      // pass even with no write.
      lifecycleConfiguration: {
        transitionDefaultMinimumObjectSize: 'varies_by_storage_class',
        rules: [{ id: 'expire-noncurrent', status: 'Enabled', expirationInDays: 30 }],
      },
      replicationConfiguration: {
        role: role.roleArn,
        rules: [
          {
            id: 'combined-and-filter',
            status: 'Enabled',
            priority: 1,
            deleteMarkerReplication: { status: 'Disabled' },
            filter: {
              and: {
                prefix: update ? 'data/' : 'logs/',
                tagFilters: [{ key: 'replicate', value: 'yes' }],
              },
            },
            // AWS requires replicationTime and metrics together, and accepts only 15 minutes.
            destination: {
              bucket: dst.attrArn,
              replicationTime: { status: 'Enabled', time: { minutes: 15 } },
              metrics: { status: 'Enabled', eventThreshold: { minutes: 15 } },
              encryptionConfiguration: { replicaKmsKeyId: replicaKey.keyArn },
            },
            // AWS requires sseKmsEncryptedObjects together with the destination's
            // encryptionConfiguration.
            sourceSelectionCriteria: {
              replicaModifications: { status: 'Enabled' },
              sseKmsEncryptedObjects: { status: 'Enabled' },
            },
          },
        ],
      },
    });
    src.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    src.node.addDependency(dst);
    src.node.addDependency(role);
    src.node.addDependency(logPolicy);

    new cdk.CfnOutput(this, 'SourceBucketName', { value: srcName });
    new cdk.CfnOutput(this, 'ReplicaKeyArn', { value: replicaKey.keyArn });
  }
}
