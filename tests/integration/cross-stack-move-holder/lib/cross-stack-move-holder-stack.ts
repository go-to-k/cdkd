import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

const PREFIX = 'CdkdCrossMove';

export class CrossStackMoveBaseStack extends cdk.Stack {
  readonly subnet: ec2.CfnSubnet;
  readonly table: ec2.CfnRouteTable;
  readonly acl: ec2.CfnNetworkAcl;
  readonly securityGroup: ec2.CfnSecurityGroup;
  readonly group: iam.CfnGroup;
  readonly user: iam.CfnUser;
  readonly queue: sqs.CfnQueue;
  readonly topic: sns.CfnTopic;
  readonly fn: lambda.CfnFunction;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const tags = (name: string) => [{ key: 'Name', value: `${PREFIX}-${name}` }];
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.83.0.0/16', tags: tags('vpc') });
    this.subnet = new ec2.CfnSubnet(this, 'Subnet', { vpcId: vpc.ref, cidrBlock: '10.83.1.0/24' });
    this.table = new ec2.CfnRouteTable(this, 'Table', { vpcId: vpc.ref, tags: tags('table') });
    this.acl = new ec2.CfnNetworkAcl(this, 'Acl', { vpcId: vpc.ref, tags: tags('acl') });
    this.securityGroup = new ec2.CfnSecurityGroup(this, 'SecurityGroup', {
      groupDescription: 'cdkd cross-stack move',
      groupName: `${PREFIX}-sg`,
      vpcId: vpc.ref,
      securityGroupEgress: [{ ipProtocol: 'tcp', fromPort: 80, toPort: 80, cidrIp: '10.83.0.0/16' }],
    });
    this.group = new iam.CfnGroup(this, 'Group', { groupName: `${PREFIX}-group` });
    this.user = new iam.CfnUser(this, 'User', { userName: `${PREFIX}-user` });
    this.queue = new sqs.CfnQueue(this, 'Queue', { queueName: `${PREFIX}-queue` });
    this.topic = new sns.CfnTopic(this, 'Topic', { topicName: `${PREFIX}-topic` });
    const role = new iam.CfnRole(this, 'Role', {
      roleName: `${PREFIX}-role`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    this.fn = new lambda.CfnFunction(this, 'Function', {
      functionName: `${PREFIX}-function`,
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      code: { zipFile: 'exports.handler = async () => "ok";' },
      role: role.attrArn,
    });
    for (const value of [
      this.subnet.ref,
      this.table.ref,
      this.acl.ref,
      this.securityGroup.attrGroupId,
      this.group.ref,
      this.user.ref,
      this.queue.ref,
      this.queue.attrArn,
      this.topic.ref,
      this.fn.ref,
    ]) {
      this.exportValue(value);
    }
  }
}

export interface CrossStackMoveHolderProps extends cdk.StackProps {
  readonly base: CrossStackMoveBaseStack;
  readonly place: 'One' | 'Two';
}

/**
 * `CDKD_TEST_PLACE` is the stack that declares the eight objects, `One` or `Two`.
 * `CDKD_TEST_UPDATE=fail` adds a queue AWS refuses after them.
 */
export class CrossStackMoveHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, { base, place, ...props }: CrossStackMoveHolderProps) {
    super(scope, id, props);
    new sns.CfnTopic(this, 'Own', { topicName: `${PREFIX}-own-${place}` });
    if ((process.env.CDKD_TEST_PLACE ?? 'One') !== place) return;

    const allow = (service: string, action: string, resource: string) => ({
      Version: '2012-10-17',
      Statement: [
        { Sid: 'moved', Effect: 'Allow', Principal: { Service: service }, Action: action, Resource: resource },
      ],
    });
    const moved: cdk.CfnResource[] = [
      new ec2.CfnSubnetRouteTableAssociation(this, 'Association', {
        subnetId: base.subnet.ref,
        routeTableId: base.table.ref,
      }),
      new ec2.CfnNetworkAclEntry(this, 'Entry', {
        networkAclId: base.acl.ref,
        ruleNumber: 100,
        protocol: -1,
        ruleAction: 'allow',
        cidrBlock: '10.0.0.0/8',
      }),
      new ec2.CfnSecurityGroupEgress(this, 'Egress', {
        groupId: base.securityGroup.attrGroupId,
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        cidrIp: '10.0.0.0/8',
      }),
      new iam.CfnUserToGroupAddition(this, 'Member', {
        groupName: base.group.ref,
        users: [base.user.ref],
      }),
      new sqs.CfnQueuePolicy(this, 'QueuePolicy', {
        queues: [base.queue.ref],
        policyDocument: allow('sns.amazonaws.com', 'sqs:SendMessage', base.queue.attrArn),
      }),
      new sns.CfnTopicPolicy(this, 'TopicPolicy', {
        topics: [base.topic.ref],
        policyDocument: allow('events.amazonaws.com', 'sns:Publish', base.topic.ref),
      }),
      new sns.CfnSubscription(this, 'Subscription', {
        topicArn: base.topic.ref,
        protocol: 'sqs',
        endpoint: base.queue.attrArn,
      }),
      new lambda.CfnEventInvokeConfig(this, 'InvokeConfig', {
        functionName: base.fn.ref,
        qualifier: '$LATEST',
        maximumRetryAttempts: 1,
      }),
    ];
    if (process.env.CDKD_TEST_UPDATE === 'fail') {
      // Out of range, so AWS refuses it.
      const failing = new sqs.CfnQueue(this, 'Failing', {
        queueName: `${PREFIX}-failing`,
        messageRetentionPeriod: 1,
      });
      moved.forEach((resource) => failing.addDependency(resource));
    }
  }
}
