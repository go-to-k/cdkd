import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';

export class CloudTrailTrailStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removalPhase = process.env['CDKD_TEST_REMOVAL'] === 'true';
    const advancedPhase = process.env['CDKD_TEST_ADVANCED'] === 'true';
    const dropValuesPhase = process.env['CDKD_TEST_DROP_VALUES'] === 'true';
    // The role loses its grant; the trail stops declaring the log group, which AWS keeps.
    const grantOffPhase = process.env['CDKD_TEST_GRANT_OFF'] === 'true';
    const suffix = cdk.Stack.of(this).account;

    const trailBucket = new s3.Bucket(this, 'TrailBucket', {
      bucketName: `cdkd-integ-ct-${suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // CloudTrail can write a validation object even with logging disabled, so the bucket must
      // empty itself.
      autoDeleteObjects: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
    });

    trailBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSCloudTrailAclCheck',
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        actions: ['s3:GetBucketAcl'],
        resources: [trailBucket.bucketArn],
      })
    );
    trailBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSCloudTrailWrite',
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        actions: ['s3:PutObject'],
        // Must cover both phases: phase 1 writes under the key prefix, phase 2 at the bucket root.
        resources: [`${trailBucket.bucketArn}/*`],
        conditions: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control' } },
      })
    );

    const trailTopic = new sns.Topic(this, 'TrailTopic', {
      topicName: `cdkd-integ-ct-${suffix}`,
    });
    trailTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSCloudTrailSNSPolicy',
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [trailTopic.topicArn],
      })
    );

    const trailLogGroup = new logs.LogGroup(this, 'TrailLogGroup', {
      logGroupName: `/aws/cloudtrail/cdkd-integ-${suffix}`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const trailLogsRole = new iam.Role(this, 'TrailLogsRole', {
      assumedBy: new iam.ServicePrincipal('cloudtrail.amazonaws.com'),
      inlinePolicies: {
        logs: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: grantOffPhase
                ? ['logs:DescribeLogStreams']
                : ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [trailLogGroup.logGroupArn],
            }),
          ],
        }),
      },
    });

    const trailKey = new kms.Key(this, 'TrailKey', {
      description: 'cdkd cloudtrail KMSKeyId removal-reset integ (#1533)',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    trailKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSCloudTrailEncrypt',
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        actions: ['kms:GenerateDataKey*'],
        resources: ['*'],
        conditions: {
          StringLike: {
            'kms:EncryptionContext:aws:cloudtrail:arn': `arn:${cdk.Aws.PARTITION}:cloudtrail:*:${suffix}:trail/*`,
          },
        },
      })
    );
    trailKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSCloudTrailDescribeKey',
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        actions: ['kms:DescribeKey'],
        resources: ['*'],
      })
    );

    const trail = new cloudtrail.CfnTrail(this, 'Trail', {
      trailName: `cdkd-integ-ct-${suffix}`,
      s3BucketName: trailBucket.bucketName,
      isLogging: false,
      ...(removalPhase
        ? {}
        : {
            s3KeyPrefix: grantOffPhase ? 'grantoff' : 'integprefix',
            snsTopicName: trailTopic.topicName,
            // The key exists in every phase; phase 2 removes only the trail's reference to it.
            kmsKeyId: trailKey.keyArn,
            // CDK's logGroupArn already ends with ':*'; CloudTrail rejects a doubled suffix.
            ...(grantOffPhase
              ? {}
              : {
                  cloudWatchLogsLogGroupArn: trailLogGroup.logGroupArn,
                  cloudWatchLogsRoleArn: trailLogsRole.roleArn,
                }),
            isMultiRegionTrail: true,
            enableLogFileValidation: true,
            // AWS rejects a multi-region trail that excludes global service events.
            includeGlobalServiceEvents: true,
            // `WriteOnly` is deliberately not the AWS default (`All`), so a reset differs from a
            // retention.
            eventSelectors: [
              {
                readWriteType: 'WriteOnly',
                includeManagementEvents: true,
                dataResources: [
                  {
                    type: 'AWS::Lambda::Function',
                    ...(dropValuesPhase ? {} : { values: ['arn:aws:lambda'] }),
                  },
                ],
              },
            ],
          }),
      ...(advancedPhase
        ? {
            advancedEventSelectors: [
              {
                name: 'cdkd-integ-s3-data',
                // Deliberately not sorted by `field`: AWS returns them sorted, so this proves the
                // list compares as a set.
                fieldSelectors: [
                  { field: 'eventCategory', equalTo: ['Data'] },
                  { field: 'resources.type', equalTo: [cloudtrail.DataResourceType.S3_OBJECT] },
                  { field: 'resources.ARN', startsWith: [`${trailBucket.bucketArn}/`] },
                ],
              },
            ],
            aggregationConfigurations: [{ eventCategory: 'Data', templates: ['API_ACTIVITY'] }],
          }
        : {}),
    });
    // AWS checks the grant on this update too, since the trail keeps its log group.
    if (grantOffPhase) trailLogsRole.node.addDependency(trail);
    // `false` is not the AWS default. An override because the L1 may predate the property.
    if (!removalPhase) {
      trail.addPropertyOverride('RecursiveLogging', false);
    }
    // An override too: the L1 may not have `EventCategories`. The second one leaves it out.
    if (process.env['CDKD_TEST_INSIGHTS'] === 'true') {
      trail.addPropertyOverride('EventSelectors', [
        {
          ReadWriteType: 'All',
          IncludeManagementEvents: true,
          DataResources: [{ Type: 'AWS::Lambda::Function', Values: ['arn:aws:lambda'] }],
        },
      ]);
      trail.addPropertyOverride('InsightSelectors', [
        { InsightType: 'ApiCallRateInsight', EventCategories: ['Management', 'Data'] },
        { InsightType: 'ApiErrorRateInsight' },
      ]);
    }
    // CloudTrail validates bucket and topic policies at create, and the template implies neither
    // dependency.
    trail.addDependency(trailBucket.policy!.node.defaultChild as s3.CfnBucketPolicy);
    trail.addDependency(
      trailTopic.node.findChild('Policy').node.defaultChild as sns.CfnTopicPolicy
    );

    // Never declares includeGlobalServiceEvents. Multi-region is on in phases 2 and 2e only.
    const silentTrail = new cloudtrail.CfnTrail(this, 'SilentTrail', {
      trailName: `cdkd-integ-ct-silent-${suffix}`,
      s3BucketName: trailBucket.bucketName,
      isLogging: false,
      ...(removalPhase && !advancedPhase ? { isMultiRegionTrail: true } : {}),
    });
    silentTrail.addDependency(trailBucket.policy!.node.defaultChild as s3.CfnBucketPolicy);

    // Declares true in phase 1 only, and never isMultiRegionTrail.
    const droppedTrail = new cloudtrail.CfnTrail(this, 'DroppedTrail', {
      trailName: `cdkd-integ-ct-dropped-${suffix}`,
      s3BucketName: trailBucket.bucketName,
      isLogging: false,
      ...(removalPhase ? {} : { includeGlobalServiceEvents: true }),
    });
    droppedTrail.addDependency(trailBucket.policy!.node.defaultChild as s3.CfnBucketPolicy);

    new cdk.CfnOutput(this, 'TrailName', { value: `cdkd-integ-ct-${suffix}` });
    new cdk.CfnOutput(this, 'TrailKeyArn', { value: trailKey.keyArn });
  }
}
