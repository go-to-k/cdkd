import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**   covers: AWS::S3::Bucket */
export class S3SubconfigRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removed = process.env['CDKD_TEST_UPDATE'] === 'true';
    const accelRollback = removed && process.env['CDKD_TEST_ACCEL_ROLLBACK'] === 'true';
    const account = cdk.Stack.of(this).account;

    const bucket = new s3.CfnBucket(this, 'SubconfigBucket', {
      bucketName: `cdkd-subconfig-removal-${account}`,

      versioningConfiguration: removed ? undefined : { status: 'Enabled' },

      ownershipControls: removed
        ? undefined
        : { rules: [{ objectOwnership: 'BucketOwnerPreferred' }] },

      bucketEncryption: removed
        ? undefined
        : {
            serverSideEncryptionConfiguration: [
              {
                serverSideEncryptionByDefault: {
                  sseAlgorithm: 'aws:kms',
                  kmsMasterKeyId: 'alias/aws/s3',
                },
                bucketKeyEnabled: true,
              },
            ],
          },

      accelerateConfiguration: accelRollback
        ? { accelerationStatus: 'Suspended' }
        : removed
          ? undefined
          : { accelerationStatus: 'Enabled' },

      publicAccessBlockConfiguration: removed
        ? undefined
        : {
            blockPublicAcls: true,
            blockPublicPolicy: true,
            ignorePublicAcls: true,
            restrictPublicBuckets: true,
          },
    });

    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (!removed) bucket.addPropertyOverride('DefaultStorageClass', 'INTELLIGENT_TIERING');

    if (accelRollback) {
      // SQS refuses retention under 60 s: this deliberate failure, after the bucket update, forces
      // the rollback.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.addDependency(bucket);
    }

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.ref });

    const metadataRemoved = process.env['CDKD_TEST_METADATA_REMOVED'] === 'true';
    const metadataBucket = new s3.CfnBucket(this, 'MetadataBucket', {
      tags: metadataRemoved
        ? [{ key: 'cdkd-2762', value: 'abac-off' }]
        : removed
        ? [
            { key: 'cdkd-2762', value: 'updated' },
            { key: 'cdkd-2762-added', value: 'added' },
          ]
        : [
            { key: 'cdkd-2762', value: 'base' },
            { key: 'cdkd-2762-dropped', value: 'base' },
          ],
    });
    metadataBucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    metadataBucket.addPropertyOverride('BucketNamePrefix', 'cdkd-2762-metadata');
    metadataBucket.addPropertyOverride('BucketNamespace', 'account-regional');
    // Built from the name, not a Ref: the bucket refers to the role.
    const metadataBucketArn = cdk.Fn.sub(
      'arn:aws:s3:::cdkd-2762-metadata-${AWS::AccountId}-${AWS::Region}-an'
    );
    const annotationRole = (id: string): iam.CfnRole =>
      new iam.CfnRole(this, id, {
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'metadata.s3.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
        policies: [
          {
            policyName: 'annotations',
            policyDocument: {
              Version: '2012-10-17',
              Statement: [
                {
                  Effect: 'Allow',
                  Action: [
                    's3:GetObjectAnnotation',
                    's3:GetObjectVersionAnnotation',
                    's3:ListBucket',
                    's3:ListBucketVersions',
                  ],
                  Resource: [metadataBucketArn, cdk.Fn.join('', [metadataBucketArn, '/*'])],
                },
              ],
            },
          },
        ],
      });
    const annotationRoles = [annotationRole('AnnotationRoleA'), annotationRole('AnnotationRoleB')];
    if (!metadataRemoved) {
      metadataBucket.addPropertyOverride('AbacStatus', 'Enabled');
      metadataBucket.addPropertyOverride('MetadataConfiguration', {
        JournalTableConfiguration: {
          RecordExpiration: { Expiration: 'ENABLED', Days: removed ? 8 : 7 },
          EncryptionConfiguration: { SseAlgorithm: 'AES256' },
        },
        InventoryTableConfiguration: { ConfigurationState: removed ? 'ENABLED' : 'DISABLED' },
        // Enabled only after the roles have propagated (verify.sh Phase 1a).
        ...(removed || process.env['CDKD_TEST_ANNOTATION'] === 'true'
          ? {
              AnnotationTableConfiguration: {
                ConfigurationState: 'ENABLED',
                Role: annotationRoles[removed ? 1 : 0]!.attrArn,
              },
            }
          : {}),
      });
      new cdk.CfnOutput(this, 'JournalTableArn', {
        value: metadataBucket.getAtt('MetadataConfiguration.JournalTableConfiguration.TableArn')
          .toString(),
      });
    }
    new cdk.CfnOutput(this, 'MetadataBucketName', { value: metadataBucket.ref });
    new cdk.CfnOutput(this, 'AnnotationRoleAArn', { value: annotationRoles[0]!.attrArn });
    new cdk.CfnOutput(this, 'AnnotationRoleBArn', { value: annotationRoles[1]!.attrArn });
  }
}
