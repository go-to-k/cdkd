import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * An S3 bucket with lifecycle rules — a daily pattern. The fixture mixes a
 * prefix-scoped rule (CFn emits a top-level `Prefix`, the deprecated "V1" form)
 * with a rule that has NO prefix and NO filter (an
 * AbortIncompleteMultipartUpload-only rule). S3 forbids mixing V1 (top-level
 * `Prefix`) and V2 (`Filter`) rules in a single PutBucketLifecycleConfiguration
 * call ("Filter element can only be used in Lifecycle V2"). CloudFormation
 * normalizes this transparently; cdkd must too, or both CREATE and UPDATE fail.
 *
 *   covers: AWS::S3::Bucket
 *
 * Phase 1 creates the bucket with the prefix rule + the abort-only rule (this
 * alone reproduces the V1/V2 mix bug on CREATE). Phase 2 (CDKD_TEST_UPDATE=true)
 * shortens the GLACIER transition + adds a Filter-based rule (ObjectSizeGreaterThan),
 * which must be an in-place PutBucketLifecycleConfiguration UPDATE (not a bucket
 * replacement).
 */
export class S3LifecycleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    // Issue #2227 cross-region-adopt arm, present ONLY when `verify.sh`'s
    // Phase 0 sets the variable, so every other phase deploys the stack it
    // always deployed.
    //
    // It carries its own PER-RUN UNIQUE name, and that is the whole point.
    // Measured 2026-08-26: once an S3 bucket name has existed in one region,
    // re-creating it in ANOTHER answers `OperationAborted` for well over ten
    // minutes (40 retries across 10 min never cleared it), while `HeadBucket`
    // already reports 404. Planting the collision on a name the fixture reuses
    // therefore poisons that name for the rest of the run AND for the next
    // one. A fresh name per run is only ever created in a single region, so the
    // arm costs nothing and is repeatable.
    const xrArmBucket = process.env.CDKD_XR_ARM_BUCKET;
    if (xrArmBucket) {
      new s3.CfnBucket(this, 'XrArmBucket', { bucketName: xrArmBucket });
    }

    // Issue #2422 phase 1c: present ONLY while `verify.sh` sets the variable.
    // `verify.sh` plants a state record for this logical id naming a DIFFERENT
    // bucket, so the deploy replaces it (BucketName is create-only) and the old
    // bucket's delete runs inside an UPDATE. Per-run unique, as above.
    const depArmReplaceBucket = process.env.CDKD_DEP_ARM_REPLACE_BUCKET;
    if (depArmReplaceBucket) {
      new s3.CfnBucket(this, 'DepArmReplaceBucket', { bucketName: depArmReplaceBucket });
    }

    // go-to-k/cdkd#4684 / #6621 phase 2d: present ONLY while `verify.sh` sets
    // the variable. The phase renames it (a replacement that creates the new
    // bucket and defers the old one's delete), fails the deploy on the queue
    // below (`--no-rollback`), deletes the old bucket out of band, plants a
    // bucket under the OLD name, and runs `cdkd rollback`: the re-adopt must
    // refuse that bucket rather than take it. The tag is what an adoption would
    // overwrite. Per-run unique names, as above.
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
        // After the replacement; the old bucket's delete waits for a success.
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
        // CFn spells this day count `TransitionInDays`, while the SDK member is
        // `NoncurrentDays`. cdkd read only the SDK spelling, so every CDK
        // `noncurrentVersionTransitions` reached AWS without a schedule
        // (issue #1388). Standard L2, i.e. the path every current user takes.
        // Must be SHORTER than `noncurrentVersionExpiration` above: S3 rejects
        // the config outright when a noncurrent transition is not strictly
        // before the noncurrent expiration. That rejection is itself proof the
        // value now reaches AWS -- pre-fix the day count was `undefined`, so
        // S3 had nothing to compare and the whole schedule was silently lost.
        noncurrentVersionTransitions: [
          {
            storageClass: s3.StorageClass.GLACIER,
            transitionAfter: cdk.Duration.days(15),
          },
        ],
      },
      // Tag-scoped rule (issue #1424). `tagFilters` synthesizes to a RULE-level
      // `TagFilters`, which cdkd did not read — the rule gathered no scope at
      // all and fell through to the catch-all `Filter: { Prefix: '' }`, so this
      // expiration would have applied to EVERY object in the bucket. Two tags
      // on purpose: the SDK's `Tag` member holds one, so this must land as
      // `Filter.And.Tags`.
      {
        id: 'tag-scoped',
        enabled: true,
        tagFilters: { env: 'prod', team: 'core' },
        expiration: cdk.Duration.days(400),
      },
      // No prefix, no filter -> needs the empty V2 Filter S3 requires. Mixed with
      // the prefix rule above, this is what trips the V1/V2 mix bug.
      {
        id: 'abort-mpu',
        enabled: true,
        abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
      },
    ];

    if (update) {
      // A rule with an explicit size Filter (V2). All three rules must end up in
      // V2 Filter form on the wire.
      rules.push({
        id: 'big-objects',
        enabled: true,
        objectSizeGreaterThan: 1024 * 1024,
        expiration: cdk.Duration.days(180),
      });
    }

    // No objects are ever written, so a plain DESTROY removal policy suffices —
    // autoDeleteObjects (a Custom Resource + Lambda) is intentionally avoided to
    // keep the fixture to a single S3 resource.
    new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-lifecycle-test-${cdk.Stack.of(this).account}`,
      versioned: true,
      lifecycleRules: rules,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // L1 on purpose: the CFn schema still accepts the LEGACY SINGULAR action
    // forms (`Transition`, `NoncurrentVersionTransition`) and the scalar
    // `NoncurrentVersionExpirationInDays`, plus a rule-level
    // `ExpiredObjectDeleteMarker` — none of which the L2 `LifecycleRule` can
    // emit. Hand-written / imported / `cdkd import --migrate-from-cloudformation`
    // templates carry these shapes, and cdkd dropped all four (issue #1388 /
    // #1424). A rule whose ONLY action is the delete-marker cleanup is the
    // sharpest case: dropped, it becomes an action-less rule that S3 rejects
    // outright.
    new s3.CfnBucket(this, 'LegacyBucket', {
      bucketName: `cdkd-lifecycle-legacy-${cdk.Stack.of(this).account}`,
      versioningConfiguration: { status: 'Enabled' },
      // Issue #1430, same class as the lifecycle shapes below: a CFn spelling
      // with no SDK member behind it. CFn's `EventBridgeConfiguration` carries
      // a REQUIRED boolean, while the SDK's block is an EMPTY structure whose
      // PRESENCE enables delivery — so the boolean has nothing to map onto and
      // has to be translated into presence/absence. cdkd emitted the SDK block
      // whenever the CFn block existed, so this `false` came up with
      // EventBridge notifications ON: the inverse of the template.
      //
      // Ground truth is a real CloudFormation A/B of this exact shape (stack
      // Cdkd1430EbProbe, us-east-1, 2026-08-10): `false` -> no EventBridge
      // block; `true` -> `{}`. `EbEnabledBucket` below is the `true` half, and
      // it is what keeps the `false` assertion from passing vacuously.
      //
      // L1 is required, not a stylistic choice: the L2's `eventBridgeEnabled`
      // routes through a Custom::S3BucketNotifications custom resource, which
      // never reaches `S3BucketProvider`'s own NotificationConfiguration path.
      // The two buckets SWAP their booleans in UPDATE mode. Without that the
      // notification block is byte-identical across phases, `diffSubConfig`
      // short-circuits on JSON equality, and `applyNotificationConfiguration`
      // is never invoked in phase 2 — so a phase-2 assertion would be a
      // persistence re-read masquerading as UPDATE-path coverage. Swapping
      // exercises the `true -> false` flip (the user-visible scenario this fix
      // creates) and the `false -> true` direction in one deploy.
      notificationConfiguration: { eventBridgeConfiguration: { eventBridgeEnabled: update } },
      lifecycleConfiguration: {
        rules: [
          {
            id: 'legacy-singular',
            status: 'Enabled',
            prefix: 'archive/',
            transition: { storageClass: 'GLACIER', transitionInDays: 90 },
            noncurrentVersionTransition: { storageClass: 'GLACIER', transitionInDays: 30 },
            noncurrentVersionExpirationInDays: 365,
            // go-to-k/cdkd#8445: a `false` marker the writer never sends.
            // Phase 2f's settle proof must read it as equal to its absence.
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

    // The other half of the issue #1430 pair, carrying the INVERSE of
    // LegacyBucket in both phases. Two buckets rather than one because the
    // values are mutually exclusive per bucket, and because asserting only the
    // `false` side would pass just as happily if cdkd stopped applying
    // NotificationConfiguration altogether — whichever bucket is currently
    // `true` is the vacuity guard for the one that is `false`.
    new s3.CfnBucket(this, 'EbEnabledBucket', {
      bucketName: `cdkd-lifecycle-ebtrue-${cdk.Stack.of(this).account}`,
      notificationConfiguration: { eventBridgeConfiguration: { eventBridgeEnabled: !update } },
    });

    // Issue #1759: a MALFORMED `EventBridgeEnabled`. `coerceCfnBoolean` answers
    // `undefined` for it, and the pre-fix gate was
    // `!isPlainObject(eb) || coerce(...) !== false` — so `undefined !== false`
    // took the ENABLE arm and every value cdkd cannot read turned EventBridge
    // delivery ON, on a LIVE bucket, with no warning anywhere.
    //
    // A template-path deploy REFUSES the value on create AND, since issue
    // #3740, on update too (since #7896 the scalar pre-flight refuses a string
    // like 'yes' first) (only the rollback revert arms and
    // `cdkd drift --revert` still warn and SKIP the whole notification
    // configuration). So phase 1 deploys a usable `false`, and phase 2b
    // (`CDKD_TEST_EB_MALFORMED=true`, on top of the phase-2 template) replaces
    // it with a malformed value: the deploy must FAIL before any write and AWS
    // must still hold NO EventBridge block. Pre-#1759, that update CREATED one.
    // Its own toggle, not `update`, so phase 2's ordinary update still lands.
    //
    // `addPropertyOverride` on purpose (the memory rule that an L1 validator
    // refuses the shape): `CfnBucket`'s typed props declare
    // `eventBridgeEnabled` as `boolean | IResolvable`, so a bare string is
    // unreachable through the construct API — and a hand-written / imported /
    // `cdkd import --migrate-from-cloudformation` template carries exactly it.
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
    // Phase 2c (issue #3740): the #1759 warn-and-SKIP now lives on the REPLAY
    // path only, so verify.sh drives it through the rollback REVERT arm. An
    // ordinary in-place change (a tag) on this bucket lands, then a queue AWS
    // refuses fails the deploy (`--no-rollback`); verify.sh doctors the
    // journal's previous record to carry `'yes'` and runs `cdkd rollback`.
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
      // Issue #2422: a bucket the failing deploy CREATES before the queue
      // fails (the dependency orders it first), so `cdkd rollback` deletes it
      // through its rollback-of-a-CREATE arm. verify.sh routes that delete
      // through Cloud Control and denies the guard's probe on the bucket.
      // Per-run unique name, set only by phase 2c.
      // allow-mode-gated-drop: created only by the failing deploy; the rollback deletes it and every later step correctly omits it.
      const depArmRollbackBucketName = process.env.CDKD_DEP_ARM_ROLLBACK_BUCKET;
      if (depArmRollbackBucketName) {
        const depArmRollbackBucket = new s3.CfnBucket(this, 'DepArmRollbackBucket', {
          bucketName: depArmRollbackBucketName,
        });
        failing.addDependency(depArmRollbackBucket);
      }
    }

    // Issue #1748: the TOLERATED key spellings, which no L2 and no typed L1
    // prop can emit — cdkd accepts them on the desired side while
    // `readCurrentState` emits only the CFn one, so a record written in the
    // tolerated spelling can never match the readback.
    //
    // Raw `addPropertyOverride` on purpose for the string `Enabled: 'false'`:
    // `CfnBucket`'s typed props declare a boolean `enabled` only. A
    // hand-written / imported / `cdkd import --migrate-from-cloudformation`
    // template carries it. The topic and transition items are plain CFn shape
    // and use the override only to sit beside it.
    //
    // Only spellings the nested pre-flights do NOT refuse belong here.
    // `TopicArn` (for the required `Topic`) and `NoncurrentDays` (for the
    // required `TransitionInDays`) are refused before any AWS call, and the
    // provider no longer reads them (issue #3585); the SDK alias `Days` and a
    // topic `Id` are not CFn members and are refused too (#7947).
    const topic = new sns.Topic(this, 'NotifyTopic', {
      topicName: `cdkd-lifecycle-notify-${cdk.Stack.of(this).account}`,
    });
    // S3 VALIDATES the destination when the notification configuration is PUT
    // (it publishes a test event), so the topic policy has to exist FIRST —
    // hence an explicit TopicPolicy plus a DependsOn below rather than
    // `addToResourcePolicy`, whose policy resource the bucket does not
    // reference and which cdkd's DAG therefore has no edge to order against.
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
    // The scalar `Event`: CFn declares the event as the SCALAR `Event` while
    // the SDK member is the LIST `Events`, and `readNotification` must emit the
    // CFn spelling back.
    // No `Id`: the CFn `TopicConfiguration` has none, and cdkd refuses an
    // undeclared nested member pre-flight as CloudFormation does (#7947).
    // go-to-k/cdkd#8453 phase 2i: the update REMOVES the whole notification
    // and lifecycle configurations (an empty Put, `DeleteBucketLifecycle`).
    const removeAliasConfigs = update && process.env.CDKD_TEST_REMOVE_ALIAS_CONFIGS === 'true';
    if (!removeAliasConfigs) {
      aliasBucket.addPropertyOverride('NotificationConfiguration.TopicConfigurations', [
        { Topic: topic.topicArn, Event: 's3:ObjectCreated:*' },
      ]);
    }
    // `TransitionInDays`, the CFn spelling: the SDK alias `Days` the applier
    // also reads is not a CFn `Transition` member, so it is refused pre-flight
    // since #7947. The day count CHANGES in UPDATE mode so phase 2 exercises the
    // update path rather than re-reading a persisted phase-1 value.
    // Issue #1751: a CFn STRING boolean. CloudFormation is stringly typed and
    // cdkd is not, so `Enabled: 'false'` is a legitimate hand-written /
    // imported declaration — the wire must send the COERCED boolean and the
    // record must hold the coerced value, since `inventorySdkToCfn` reads
    // `IsEnabled` back as a boolean. Unreachable through the typed L1 prop
    // (`enabled` is `boolean | IResolvable`), hence the override.
    //
    // Disabled on purpose: an ENABLED inventory writes a daily report into the
    // destination, and this fixture is torn down long before one is generated —
    // but `false` is also the value the #1751 guard exists to protect, since
    // the pre-fix `?? true` default would have flipped exactly this to ON.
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
        // go-to-k/cdkd#8451 phase 2h: no `Id`, so S3 generates one.
        { Status: 'Enabled', Prefix: 'idless/', ExpirationInDays: 400 },
      ]);
    }
  }
}
