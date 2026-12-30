import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

const LETTERS = ['a', 'b', 'c', 'd'];
const octet = (letter: string): number => LETTERS.indexOf(letter) + 1;

/**
 * `CDKD_TEST_ID` prefixes the logical ids (a rename moves every one). `CDKD_TEST_LIST` is what the
 * lists hold, by index, so removing or adding a first entry moves every later one to another id.
 */
export class IdenticalCreateRenameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const p = process.env.CDKD_TEST_ID ?? 'P';
    const list = [...(process.env.CDKD_TEST_LIST ?? 'abc')];
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const moved: cdk.CfnResource[] = [];

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.78.0.0/16',
      tags: [{ key: 'Name', value: `${id}-vpc` }],
    });
    const igw = new ec2.CfnInternetGateway(this, 'Igw', {
      tags: [{ key: 'Name', value: `${id}-igw` }],
    });
    const attach = new ec2.CfnVPCGatewayAttachment(this, 'Attach', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });
    const table = new ec2.CfnRouteTable(this, 'Table', {
      vpcId: vpc.ref,
      tags: [{ key: 'Name', value: `${id}-table` }],
    });
    const acl = new ec2.CfnNetworkAcl(this, 'Acl', {
      vpcId: vpc.ref,
      tags: [{ key: 'Name', value: `${id}-acl` }],
    });
    const sg = new ec2.CfnSecurityGroup(this, 'Sg', {
      vpcId: vpc.ref,
      groupName: `${id}-sg`,
      groupDescription: 'identical create',
    });
    const subnets = [1, 2].map(
      (n) => new ec2.CfnSubnet(this, `Subnet${n}`, { vpcId: vpc.ref, cidrBlock: `10.78.${n}.0/24` })
    );
    subnets.forEach((subnet, i) =>
      moved.push(
        new ec2.CfnSubnetRouteTableAssociation(this, `${p}Assoc${i}`, {
          subnetId: subnet.ref,
          routeTableId: table.ref,
        })
      )
    );

    const role = new iam.CfnRole(this, 'Role', {
      roleName: `${id}-role`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: ['glue.amazonaws.com', 'lambda.amazonaws.com'] },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    const job = new glue.CfnJob(this, `${p}Job`, {
      name: `${id}-job`,
      role: role.attrArn,
      command: { name: 'glueetl', scriptLocation: 's3://cdkd-integ-none/x.py', pythonVersion: '3' },
      glueVersion: '5.0',
    });
    const trigger = new glue.CfnTrigger(this, `${p}Trigger`, {
      name: `${id}-trigger`,
      type: 'ON_DEMAND',
      actions: [{ jobName: `${id}-job` }],
    });
    trigger.addDependency(job);
    moved.push(job, trigger);

    const bus = new events.CfnEventBus(this, 'Bus', { name: `${id}-bus` });
    const vended = new logs.CfnLogGroup(this, 'Vended', { logGroupName: `/aws/vendedlogs/${id}` });
    const source = new logs.CfnDeliverySource(this, 'Source', {
      name: `${id}-source`,
      resourceArn: bus.attrArn,
      logType: 'ERROR_LOGS',
    });
    const destination = new logs.CfnDeliveryDestination(this, 'Destination', {
      name: `${id}-destination`,
      destinationResourceArn: cdk.Fn.sub(
        'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:${Name}',
        { Name: vended.ref }
      ),
    });
    const delivery = new logs.CfnDelivery(this, `${p}Delivery`, {
      deliverySourceName: source.ref,
      deliveryDestinationArn: destination.attrArn,
    });
    moved.push(delivery);

    const fn = new lambda.CfnFunction(this, 'Fn', {
      functionName: `${id}-fn`,
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: role.attrArn,
      code: { zipFile: 'exports.handler = async () => ({});' },
    });
    const group = new logs.CfnLogGroup(this, 'Group', { logGroupName: `/cdkd-integ/${id}` });
    const allow = new lambda.CfnPermission(this, 'Allow', {
      action: 'lambda:InvokeFunction',
      functionName: fn.ref,
      principal: 'logs.amazonaws.com',
      sourceArn: group.attrArn,
    });
    ['one', 'two'].forEach((name) => {
      const filter = new logs.CfnSubscriptionFilter(this, `Filter${name}`, {
        filterName: name,
        filterPattern: name,
        logGroupName: group.ref,
        destinationArn: fn.attrArn,
      });
      filter.addDependency(allow);
    });

    const iamGroup = new iam.CfnGroup(this, 'IamGroup', { groupName: `${id}-group` });
    const user: Record<string, iam.CfnUser> = {};
    const queue: Record<string, sqs.CfnQueue> = {};
    const topic: Record<string, sns.CfnTopic> = {};
    for (const x of LETTERS) {
      user[x] = new iam.CfnUser(this, `User${x}`, { userName: `${id}-${x}` });
      queue[x] = new sqs.CfnQueue(this, `Queue${x}`, { queueName: `${id}-${x}` });
      topic[x] = new sns.CfnTopic(this, `Topic${x}`, { topicName: `${id}-${x}` });
    }
    const policy = (action: string, arn: string, sid: string): object => ({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: sid,
          Effect: 'Allow',
          Principal: { Service: 'events.amazonaws.com' },
          Action: action,
          Resource: arn,
        },
      ],
    });
    list.forEach((x, i) => {
      const n = octet(x);
      const route = new ec2.CfnRoute(this, `${p}Route${i}`, {
        routeTableId: table.ref,
        destinationCidrBlock: `172.${15 + n}.0.0/16`,
        gatewayId: igw.ref,
      });
      route.addDependency(attach);
      moved.push(
        route,
        new ec2.CfnNetworkAclEntry(this, `${p}Entry${i}`, {
          networkAclId: acl.ref,
          ruleNumber: 100 * n,
          protocol: -1,
          ruleAction: 'allow',
          cidrBlock: `172.${15 + n}.0.0/16`,
        })
      );
      new ec2.CfnSecurityGroupIngress(this, `Rule${i}`, {
        groupId: sg.attrGroupId,
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        cidrIp: `172.${15 + n}.0.0/16`,
        description: `rule ${x}`,
      });
      new iam.CfnUserToGroupAddition(this, `Add${i}`, {
        groupName: iamGroup.ref,
        users: [user[x]!.ref],
      });
      new sqs.CfnQueuePolicy(this, `QueuePolicy${i}`, {
        queues: [queue[x]!.ref],
        policyDocument: policy('sqs:SendMessage', queue[x]!.attrArn, x),
      });
      new sns.CfnTopicPolicy(this, `TopicPolicy${i}`, {
        topics: [topic[x]!.ref],
        policyDocument: policy('sns:Publish', topic[x]!.ref, x),
      });
    });

    // The script makes this route by hand first, so no record of the stack names it.
    if (modes.includes('outside')) {
      const outside = new ec2.CfnRoute(this, 'Outside', {
        routeTableId: table.ref,
        destinationCidrBlock: '172.31.0.0/16',
        gatewayId: igw.ref,
      });
      outside.addDependency(attach);
    }
    // allow-mode-gated-drop: the queue always fails to create, so no later update has it to remove.
    if (modes.includes('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 1 });
      for (const dep of moved) failing.addDependency(dep);
    }
  }
}
