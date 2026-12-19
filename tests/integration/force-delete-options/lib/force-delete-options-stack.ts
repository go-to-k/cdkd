import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as location from 'aws-cdk-lib/aws-location';
import * as s3tables from 'aws-cdk-lib/aws-s3tables';

/**
 * Integ probe for the write-only force / pending-window delete options Cloud
 * Control `DeleteResource` drops (go-to-k/cdkd#7515).
 *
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
 *
 * - `Reports` (`deleteReports: true`) holds a report from a build verify.sh
 *   runs: CodeBuild refuses to delete it without `deleteReports`.
 * - `Key` (`ForceDelete: true`) is used once by verify.sh: Location refuses to
 *   delete a key used within 90 days without `ForceDelete`.
 * - `Replica` (`PendingWindowInDays: 7`) replicates a multi-Region key
 *   verify.sh creates in another region (`PRIMARY_KEY_ARN`): without the
 *   window the replica is scheduled for the service default, 30 days.
 * - `Profile` (`DeletionProtectionCheck: BYPASS`): its delete carries the value.
 * - `CcKey` (`PendingWindowInDays: 7`) and `Repo` (`EmptyOnDelete: true`,
 *   holding an image verify.sh pushes) have SDK providers; verify.sh moves
 *   both onto Cloud Control with `--recreate-via-cc-api`. Their sticky
 *   exemption never returns a delete to the SDK provider, so the Cloud
 *   Control delete must carry each value (go-to-k/cdkd#8640): without them
 *   the key is scheduled for 30 days and the repository delete is refused.
 * - `SdkKey` declares no `PendingWindowInDays` and stays on the SDK route:
 *   CloudFormation schedules such a key for 30 days, its documented default,
 *   so cdkd must too (go-to-k/cdkd#8651; it used to send 7).
 *
 * Every other type here has no SDK provider, so each goes through Cloud
 * Control; verify.sh asserts that premise from the state records.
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
    // go-to-k/cdkd#8667: a table bucket moved onto Cloud Control, then
    // re-created under --force-stateful-recreation holding a table the stack
    // did not create: its Cloud Control delete must empty it first.
    new s3tables.CfnTableBucket(this, 'CcTableBucket', { tableBucketName: `${prefix}-tb` });
    // go-to-k/cdkd#8667: opted into the forced delete by CDK's legacy
    // `autoDeleteImages` tag alone, no EmptyOnDelete.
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
