import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as location from 'aws-cdk-lib/aws-location';
import * as s3tables from 'aws-cdk-lib/aws-s3tables';

/**
 * SdkKey must declare no PendingWindowInDays: CloudFormation then uses 30 days, and cdkd must
 * match.
 * covers: AWS::CodeBuild::ReportGroup
 * covers: AWS::CodeBuild::Project
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 * covers: AWS::Location::APIKey
 * covers: AWS::KMS::ReplicaKey
 * covers: AWS::KMS::Key
 * covers: AWS::ECR::Repository
 * covers: AWS::S3Tables::TableBucket
 * covers: AWS::AppConfig::Application
 * covers: AWS::AppConfig::Environment
 * covers: AWS::AppConfig::ConfigurationProfile
 */
export class ForceDeleteOptionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = 'cdkd-fdo';

    const group = new codebuild.ReportGroup(this, 'Reports', {
      reportGroupName: `${prefix}-reports`,
      deleteReports: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const project = new codebuild.Project(this, 'Project', {
      projectName: `${prefix}-project`,
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          build: {
            commands: [
              'mkdir -p r',
              'echo \'<testsuite name="s" tests="1"><testcase name="t"/></testsuite>\' > r/junit.xml',
            ],
          },
        },
        reports: { [group.reportGroupArn]: { files: ['r/junit.xml'], 'file-format': 'JUNITXML' } },
      }),
    });
    group.grantWrite(project);

    new location.CfnAPIKey(this, 'Key', {
      keyName: `${prefix}-key`,
      noExpiry: true,
      forceDelete: true,
      restrictions: {
        allowActions: ['geo-places:Geocode'],
        allowResources: [`arn:aws:geo-places:${this.region}::provider/default`],
      },
    });

    new kms.CfnReplicaKey(this, 'Replica', {
      primaryKeyArn: process.env.PRIMARY_KEY_ARN ?? 'arn:aws:kms:us-west-2:111111111111:key/mrk-unset',
      pendingWindowInDays: 7,
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'kms:*',
            Resource: '*',
          },
        ],
      },
    });

    new kms.CfnKey(this, 'CcKey', {
      description: `${prefix} cc-api key (go-to-k/cdkd#8640)`,
      pendingWindowInDays: 7,
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'kms:*',
            Resource: '*',
          },
        ],
      },
    });
    new kms.CfnKey(this, 'SdkKey', {
      description: `${prefix} SDK key, no pending window (go-to-k/cdkd#8651)`,
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'kms:*',
            Resource: '*',
          },
        ],
      },
    });
    new ecr.CfnRepository(this, 'Repo', {
      repositoryName: `${prefix}-repo`,
      emptyOnDelete: true,
    });
    new s3tables.CfnTableBucket(this, 'CcTableBucket', { tableBucketName: `${prefix}-tb` });
    // Opted into forced delete by the `autoDeleteImages` tag alone: do not add EmptyOnDelete.
    new ecr.CfnRepository(this, 'TagRepo', {
      repositoryName: `${prefix}-tag-repo`,
      tags: [{ key: 'aws-cdk:auto-delete-images', value: 'true' }],
    });

    const app = new appconfig.CfnApplication(this, 'App', { name: `${prefix}-app` });
    new appconfig.CfnEnvironment(this, 'Env', {
      applicationId: app.ref,
      name: 'e',
      deletionProtectionCheck: 'BYPASS',
    });
    const profile = new appconfig.CfnConfigurationProfile(this, 'Profile', {
      applicationId: app.ref,
      name: 'p',
      locationUri: 'hosted',
      deletionProtectionCheck: 'BYPASS',
    });
    new cdk.CfnOutput(this, 'ProfileId', { value: profile.ref });
  }
}
