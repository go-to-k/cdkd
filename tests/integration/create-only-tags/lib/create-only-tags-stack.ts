import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';

/**
 * covers: AWS::MediaLive::CloudWatchAlarmTemplate
 * covers: AWS::MediaLive::CloudWatchAlarmTemplateGroup
 * covers: AWS::MediaLive::EventBridgeRuleTemplate
 * covers: AWS::MediaLive::EventBridgeRuleTemplateGroup
 * covers: AWS::S3::AccessGrant
 * covers: AWS::S3::AccessGrantsInstance
 * covers: AWS::S3::AccessGrantsLocation
 * covers: AWS::SageMaker::Project
 */
export class CreateOnlyTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = 'cdkd-create-only-tags';
    const declared = process.env.CDKD_TEST_DECLARED;
    const list = declared ? { Tags: [{ Key: 'declared', Value: declared }] } : {};
    const map = declared ? { Tags: { declared } } : {};
    const add = (name: string, type: string, properties: object) =>
      new cdk.CfnResource(this, name, { type, properties: { ...properties } });

    const alarms = add('AlarmGroup', 'AWS::MediaLive::CloudWatchAlarmTemplateGroup', {
      Name: `${prefix}-alarms`,
      ...map,
    });
    add('Alarm', 'AWS::MediaLive::CloudWatchAlarmTemplate', {
      Name: `${prefix}-alarm`,
      GroupIdentifier: alarms.getAtt('Id'),
      ComparisonOperator: 'GreaterThanThreshold',
      DatapointsToAlarm: 1,
      EvaluationPeriods: 1,
      MetricName: 'ActiveAlerts',
      Period: 60,
      Statistic: 'Maximum',
      TargetResourceType: 'MEDIALIVE_CHANNEL',
      Threshold: 1,
      TreatMissingData: 'ignore',
      ...map,
    });
    const rules = add('RuleGroup', 'AWS::MediaLive::EventBridgeRuleTemplateGroup', {
      Name: `${prefix}-rules`,
      ...map,
    });
    // Its description changes beside the tags: Cloud Control applies one, the tag API the other.
    add('Rule', 'AWS::MediaLive::EventBridgeRuleTemplate', {
      Name: `${prefix}-rule`,
      Description: process.env.CDKD_TEST_DESCRIPTION ?? 'first',
      GroupIdentifier: rules.getAtt('Id'),
      EventType: 'MEDIALIVE_CHANNEL_ALERT',
      ...map,
    });

    const bucket = new s3.Bucket(this, 'Bucket', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const grants = new iam.Role(this, 'GrantsRole', {
      assumedBy: new iam.ServicePrincipal('access-grants.s3.amazonaws.com'),
    });
    grants.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:SetSourceIdentity'],
        principals: [new iam.ServicePrincipal('access-grants.s3.amazonaws.com')],
      })
    );
    bucket.grantRead(grants);
    const instance = add('Instance', 'AWS::S3::AccessGrantsInstance', { ...list });
    const location = add('Location', 'AWS::S3::AccessGrantsLocation', {
      IamRoleArn: grants.roleArn,
      LocationScope: `s3://${bucket.bucketName}`,
      ...list,
    });
    location.addDependency(instance);
    location.node.addDependency(grants);
    add('Grant', 'AWS::S3::AccessGrant', {
      AccessGrantsLocationId: location.ref,
      AccessGrantsLocationConfiguration: { S3SubPrefix: 'x/*' },
      Permission: 'READ',
      Grantee: { GranteeType: 'IAM', GranteeIdentifier: grants.roleArn },
      ...list,
    });

    const template = new assets.Asset(this, 'Template', {
      path: path.join(import.meta.dirname, 'project-template.json'),
    });
    const provisioner = new iam.Role(this, 'ProjectRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('sagemaker.amazonaws.com'),
        new iam.ServicePrincipal('cloudformation.amazonaws.com')
      ),
    });
    provisioner.addToPolicy(
      new iam.PolicyStatement({ actions: ['cloudformation:*'], resources: ['*'] })
    );
    template.grantRead(provisioner);
    const project = add('Project', 'AWS::SageMaker::Project', {
      // AWS keeps the name of a deleted project taken.
      ProjectName: `cdkd-tags-${process.env.CDKD_TEST_RUN_ID ?? 'synth'}`,
      TemplateProviderDetails: [
        {
          CfnTemplateProviderDetail: {
            TemplateName: 'template',
            TemplateURL: template.httpUrl,
            RoleARN: provisioner.roleArn,
          },
        },
      ],
      ...list,
    });
    project.node.addDependency(provisioner);

    // A cluster is billed by the hour, so the caller brings one.
    const cluster = process.env.CDKD_TEST_CLUSTER_ARN;
    if (cluster) {
      add('Panel', 'AWS::Route53RecoveryControl::ControlPanel', {
        Name: `${prefix}-panel`,
        ClusterArn: cluster,
        ...list,
      });
    }
  }
}
