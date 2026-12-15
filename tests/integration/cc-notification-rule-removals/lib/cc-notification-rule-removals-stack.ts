import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * #8310. The event and target lists win even when the singular options disagree.
 * No build runs and neither topic has a subscription.
 *
 * covers: AWS::CodeStarNotifications::NotificationRule
 */
export class NotificationRuleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const name = `${id}-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;
    const role = new cdk.aws_iam.CfnRole(this, 'BuildRole', {
      roleName: name,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: { Service: 'codebuild.amazonaws.com' }, Action: 'sts:AssumeRole' }],
      },
    });
    const project = new cdk.aws_codebuild.CfnProject(this, 'Project', {
      name,
      serviceRole: role.attrArn,
      source: { type: 'NO_SOURCE', buildSpec: 'version: 0.2\nphases:\n  build:\n    commands: ["true"]' },
      artifacts: { type: 'NO_ARTIFACTS' },
      environment: { type: 'LINUX_CONTAINER', computeType: 'BUILD_GENERAL1_SMALL', image: 'aws/codebuild/standard:7.0' },
    });
    const topic = new cdk.aws_sns.CfnTopic(this, 'Listed', { topicName: name + '-listed' });
    const other = new cdk.aws_sns.CfnTopic(this, 'Other', { topicName: name + '-other' });
    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const rule = new cdk.aws_codestarnotifications.CfnNotificationRule(this, 'Rule', {
      detailType: 'BASIC',
      name,
      resource: project.attrArn,
      status: 'DISABLED',
      eventTypeIds: ['codebuild-project-build-state-failed'],
      targets: [{ targetType: 'SNS', targetAddress: topic.ref }],
      ...(updating ? {} : { eventTypeId: 'codebuild-project-build-state-succeeded', targetAddress: other.ref }),
    });
    for (const resource of [role, project, topic, other, rule]) {
      resource.overrideLogicalId(resource.node.id);
      resource.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
  }
}
