import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** CDKD_TEST_DECLARE=true names the defaults the base template leaves out, and drops one it names. */
export class DeclaredDefaultInPlaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const declare = process.env.CDKD_TEST_DECLARE === 'true';
    const queue = new sqs.CfnQueue(this, 'Queue');

    const rule = { scheduleExpression: 'rate(30 days)', state: 'DISABLED' };
    new events.CfnRule(this, 'NamedRule', {
      ...rule,
      name: 'cdkd-integ-declared-default',
      eventBusName: declare ? 'default' : undefined,
    });
    new events.CfnRule(this, 'DroppedRule', {
      ...rule,
      eventBusName: declare ? undefined : 'default',
    });
    new events.CfnRule(this, 'ArnRule', {
      ...rule,
      eventBusName: declare
        ? cdk.Fn.sub('arn:${AWS::Partition}:events:${AWS::Region}:${AWS::AccountId}:event-bus/default')
        : 'default',
    });
    const bus = new events.CfnEventBus(this, 'Bus', { name: 'cdkd-integ-declared-default' });
    new events.CfnRule(this, 'BusRule', {
      eventPattern: { source: ['cdkd.integ'] },
      state: 'DISABLED',
      eventBusName: declare ? bus.attrArn : bus.ref,
    });

    new appsync.CfnGraphQLApi(this, 'Api', {
      name: 'cdkd-integ-declared-default',
      authenticationType: 'API_KEY',
      visibility: declare ? 'GLOBAL' : undefined,
      apiType: declare ? 'GRAPHQL' : undefined,
    });

    const role = new iam.CfnRole(this, 'Role', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'scheduler.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    new scheduler.CfnSchedule(this, 'Schedule', {
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: 'rate(30 days)',
      state: 'DISABLED',
      target: { arn: queue.attrArn, roleArn: role.attrArn },
      groupName: declare ? 'default' : undefined,
    });

    new iam.CfnManagedPolicy(this, 'Policy', {
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'sqs:SendMessage', Resource: queue.attrArn }],
      },
      path: declare ? '/' : undefined,
    });

    const application = new appconfig.CfnApplication(this, 'Application', {
      name: 'cdkd-integ-declared-default',
    });
    new appconfig.CfnConfigurationProfile(this, 'Profile', {
      applicationId: application.ref,
      name: 'profile',
      locationUri: 'hosted',
      type: declare ? 'AWS.Freeform' : undefined,
    });

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.94.0.0/16' });
    const acl = new ec2.CfnNetworkAcl(this, 'Acl', { vpcId: vpc.ref });
    new ec2.CfnNetworkAclEntry(this, 'AclEntry', {
      networkAclId: acl.ref,
      ruleNumber: 100,
      protocol: -1,
      ruleAction: 'allow',
      cidrBlock: '10.0.0.0/8',
      egress: declare ? false : undefined,
    });
  }
}
