import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Prefix rule (V1) + filterless rule is deliberate: S3 rejects V1/V2 mixed in one call, so cdkd
 * must normalize like CFn.
 *   covers: AWS::S3::Bucket
 */
export class S3LifecycleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    // Per-run unique name: after use in one region, S3 refuses it in another (`OperationAborted`)
    // for well over 10 minutes.
    const xrArmBucket = process.env.CDKD_XR_ARM_BUCKET;
    if (xrArmBucket) {
      new s3.CfnBucket(this, 'XrArmBucket', { bucketName: xrArmBucket });
    }

    const depArmReplaceBucket = process.env.CDKD_DEP_ARM_REPLACE_BUCKET;
    if (depArmReplaceBucket) {
      new s3.CfnBucket(this, 'DepArmReplaceBucket', { bucketName: depArmReplaceBucket });
    }

    // The bucket's tag is what a wrong re-adopt would overwrite.
    const renameArmBucketName = process.env.CDKD_RENAME_ARM_BUCKET;
    if (renameArmBucketName) {
      const renameArm = new s3.CfnBucket(this, 'RenameArmBucket', {
        bucketName: renameArmBucketName,
        tags: [{ key: 'cdkd-integ-arm', value: 'template' }],
      });
      // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later step correctly omit it.
      if (process.env.CDKD_RENAME_ARM_FAIL === 'true') {
        const renameArmFailing = new sqs.CfnQueue(this, 'RenameArmFailingQueue', {
          queueName: `${cdk.Stack.of(this).stackName}-rename-arm-failing`,
          messageRetentionPeriod: 9999999,
        });
        // Orders the failure after the replacement; the old bucket's delete waits for a successful
        // deploy.
        renameArmFailing.addDependency(renameArm);
      }
    }

    const rules: s3.LifecycleRule[] = [
      {
        id: 'archive',
        enabled: true,
        prefix: 'logs/',
        transitions: [
          {
            storageClass: s3.StorageClass.INFREQUENT_ACCESS,
            transitionAfter: cdk.Duration.days(30),
          },
          {
            storageClass: s3.StorageClass.GLACIER,
            transitionAfter: cdk.Duration.days(update ? 60 : 90),
          },
        ],
        expiration: cdk.Duration.days(update ? 365 : 730),
        noncurrentVersionExpiration: cdk.Duration.days(30),
        // Must be SHORTER than `noncurrentVersionExpiration`, or S3 rejects the config.
        noncurrentVersionTransitions: [
          {
            storageClass: s3.StorageClass.GLACIER,
            transitionAfter: cdk.Duration.days(15),
          },
        ],
      },
      // Two tags on purpose: S3's `Tag` holds one, so this must land as `Filter.And.Tags`.
      {
        id: 'tag-scoped',
        enabled: true,
        tagFilters: { env: 'prod', team: 'core' },
        expiration: cdk.Duration.days(400),
      },
      {
        id: 'abort-mpu',
        enabled: true,
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
      },
    ];

    if (update) {
      rules.push({
        id: 'big-objects',
        enabled: true,
        objectSizeGreaterThan: 1024 * 1024,
        expiration: cdk.Duration.days(180),
      });
    }

    new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-lifecycle-test-${cdk.Stack.of(this).account}`,
      versioned: true,
      lifecycleRules: rules,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // L1 on purpose: the L2 cannot emit the legacy singular transition forms or rule-level
    // `ExpiredObjectDeleteMarker`.
    new s3.CfnBucket(this, 'LegacyBucket', {
      bucketName: `cdkd-lifecycle-legacy-${cdk.Stack.of(this).account}`,
      versioningConfiguration: { status: 'Enabled' },
      // L1: the L2 uses a custom resource. Booleans swap on UPDATE, else the unchanged block is
      // never re-applied.
      notificationConfiguration: { eventBridgeConfiguration: { eventBridgeEnabled: update } },
      lifecycleConfiguration: {
        rules: [
          {
            id: 'legacy-singular',
            status: 'Enabled',
            prefix: 'archive/',
            transition: { storageClass: 'GLACIER', transitionInDays: 90 },
            noncurrentVersionTransition: {
              storageClass: 'GLACIER',
              transitionInDays: 30,
              newerNoncurrentVersions: update ? 3 : undefined,
            },
            noncurrentVersionExpirationInDays: 365,
            // A `false` marker the writer never sends; phase 2f must read it as equal to absence.
            expiredObjectDeleteMarker: false,
          },
          {
            id: 'legacy-delete-marker',
            status: 'Enabled',
            prefix: 'markers/',
            expiredObjectDeleteMarker: true,
          },
        ],
      },
    });

    // Inverse of LegacyBucket: whichever is `true` keeps the `false` assertion from passing
    // vacuously.
    new s3.CfnBucket(this, 'EbEnabledBucket', {
      bucketName: `cdkd-lifecycle-ebtrue-${cdk.Stack.of(this).account}`,
      notificationConfiguration: { eventBridgeConfiguration: { eventBridgeEnabled: !update } },
    });

    // Override because the L1 types refuse a string. The malformed value has its own toggle so
    // phase 2's update still lands.
    const ebMalformed = new s3.CfnBucket(this, 'EbMalformedBucket', {
      bucketName: `cdkd-lifecycle-ebmalformed-${cdk.Stack.of(this).account}`,
      notificationConfiguration: { eventBridgeConfiguration: { eventBridgeEnabled: false } },
    });
    if (update && process.env.CDKD_TEST_EB_MALFORMED === 'true') {
      ebMalformed.addPropertyOverride(
        'NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled',
        'yes'
      );
    }
    // allow-mode-gated-drop: the probe tag exists only for the failing deploy; the rollback and every later step correctly remove it.
    if (update && process.env.CDKD_TEST_EB_REVERT === 'true') {
      ebMalformed.tags.setTag('RevertProbe', '1');
    }
    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later step correctly omit it.
    if (update && process.env.CDKD_TEST_EB_REVERT === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${cdk.Stack.of(this).stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(ebMalformed);
      // The dependency makes this bucket get CREATED before the queue fails, so rollback has it to
      // delete.
      // allow-mode-gated-drop: created only by the failing deploy; the rollback deletes it and every later step correctly omits it.
      const depArmRollbackBucketName = process.env.CDKD_DEP_ARM_ROLLBACK_BUCKET;
      if (depArmRollbackBucketName) {
        const depArmRollbackBucket = new s3.CfnBucket(this, 'DepArmRollbackBucket', {
          bucketName: depArmRollbackBucketName,
        });
        failing.addDependency(depArmRollbackBucket);
      }
    }

    // For aliasBucket below: use only tolerated spellings the nested pre-flights accept;
    // `TopicArn`, `NoncurrentDays`, `Days` and a topic `Id` are refused.
    const topic = new sns.Topic(this, 'NotifyTopic', {
      topicName: `cdkd-lifecycle-notify-${cdk.Stack.of(this).account}`,
    });
    // S3 publishes a test event on the notification PUT, so the TopicPolicy must exist first
    // (explicit DependsOn).
    const topicPolicy = new sns.TopicPolicy(this, 'NotifyTopicPolicy', {
      topics: [topic],
      policyDocument: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [new iam.ServicePrincipal('s3.amazonaws.com')],
            actions: ['sns:Publish'],
            resources: [topic.topicArn],
            conditions: {
              StringEquals: { 'aws:SourceAccount': cdk.Stack.of(this).account },
            },
          }),
        ],
      }),
    });

    const aliasBucket = new s3.CfnBucket(this, 'AliasSpellingBucket', {
      bucketName: `cdkd-lifecycle-alias-${cdk.Stack.of(this).account}`,
    });
    aliasBucket.node.addDependency(topicPolicy);
    // Scalar CFn `Event` on purpose (SDK has list `Events`). No `Id`: not a CFn member, refused
    // pre-flight.
    const removeAliasConfigs = update && process.env.CDKD_TEST_REMOVE_ALIAS_CONFIGS === 'true';
    if (!removeAliasConfigs) {
      aliasBucket.addPropertyOverride('NotificationConfiguration.TopicConfigurations', [
        { Topic: topic.topicArn, Event: 's3:ObjectCreated:*' },
      ]);
    }
    // String 'false' tests coercion. The day count changes on UPDATE to exercise the update path.
    aliasBucket.addPropertyOverride('InventoryConfigurations', [
      {
        Id: 'alias-inventory',
        Enabled: 'false',
        IncludedObjectVersions: 'All',
        ScheduleFrequency: 'Daily',
        Destination: {
          BucketArn: `arn:aws:s3:::cdkd-lifecycle-alias-${cdk.Stack.of(this).account}`,
          Format: 'CSV',
          Prefix: 'inv/',
        },
      },
    ]);
    if (!removeAliasConfigs) {
      aliasBucket.addPropertyOverride('LifecycleConfiguration.Rules', [
        {
          Id: 'alias-transitions',
          Status: 'Enabled',
          Prefix: 'alias/',
          Transitions: [{ TransitionInDays: update ? 60 : 90, StorageClass: 'GLACIER' }],
        },
        // No `Id` on purpose: S3 generates one.
        { Status: 'Enabled', Prefix: 'idless/', ExpirationInDays: 400 },
      ]);
    }
  }
}
