import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * `CDKD_TEST_PLACE` is the stack that declares the eight objects: `parent`, or the nested stack
 * `One` or `Two`. `CDKD_TEST_UPDATE=fail` adds a resource that fails after them, `flat` drops both
 * nested stacks. `CDKD_TEST_INLINE` puts a role's inline policy in the nested stack `One` as an
 * `AWS::IAM::Policy` (`child`) or in the role's own `Policies` (`role`). With `role`, `One` also
 * declares the queue's topic subscription and the record `own`, and the parent's own ones name
 * another queue and another record.
 */
export class NestedStackMoveHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const place = process.env.CDKD_TEST_PLACE ?? 'parent';
    const inline = process.env.CDKD_TEST_INLINE;
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.79.0.0/16',
      tags: [{ key: 'Name', value: `${id}-vpc` }],
    });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.79.1.0/24',
    });
    const table = new ec2.CfnRouteTable(this, 'Table', {
      vpcId: vpc.ref,
      tags: [{ key: 'Name', value: `${id}-table` }],
    });
    const acl = new ec2.CfnNetworkAcl(this, 'Acl', {
      vpcId: vpc.ref,
      tags: [{ key: 'Name', value: `${id}-acl` }],
    });
    const options = new ec2.CfnDHCPOptions(this, 'Options', {
      domainName: 'moved.internal',
      domainNameServers: ['AmazonProvidedDNS'],
      tags: [{ key: 'Name', value: `${id}-options` }],
    });
    const group = new iam.CfnGroup(this, 'Group', { groupName: `${id}-group` });
    const user = new iam.CfnUser(this, 'User', { userName: `${id}-user` });
    const queue = new sqs.CfnQueue(this, 'Queue', { queueName: `${id}-queue` });

    const api = new apigateway.CfnRestApi(this, 'Api', { name: `${id}-api` });
    const securityGroup = new ec2.CfnSecurityGroup(this, 'SecurityGroup', {
      groupDescription: 'cdkd nested move',
      groupName: `${id}-sg`,
      vpcId: vpc.ref,
      securityGroupEgress: [{ ipProtocol: 'tcp', fromPort: 80, toPort: 80, cidrIp: '10.79.0.0/16' }],
    });
    const inlinePolicy = {
      policyName: 'moved',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'sqs:ListQueues', Resource: '*' }],
      },
    };
    const role = new iam.CfnRole(this, 'Role', {
      roleName: `${id}-role`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
      policies: inline === 'role' ? [inlinePolicy] : undefined,
    });

    const zoneName = 'cdkd-nested-move.internal';
    const cfnZone = new route53.CfnHostedZone(this, 'Zone', {
      name: zoneName,
      vpcs: [{ vpcId: vpc.ref, vpcRegion: this.region }],
    });

    const stacks: Record<string, cdk.Stack> = { parent: this };
    if (!modes.includes('flat')) {
      for (const name of ['One', 'Two']) {
        stacks[name] = new cdk.NestedStack(this, name);
        new sns.CfnTopic(stacks[name], 'Topic', { topicName: `${id}-${name}` });
      }
    }

    if (inline === 'child') {
      new iam.CfnPolicy(stacks['One']!, 'Inline', { ...inlinePolicy, roles: [role.ref] });
    }

    const topic = new sns.CfnTopic(this, 'Topic', { topicName: `${id}-topic` });
    const other = new sqs.CfnQueue(this, 'Other', { queueName: `${id}-other` });
    const subscribe = (scope: cdk.Stack, name: string, target: sqs.CfnQueue) =>
      new sns.CfnSubscription(scope, name, {
        topicArn: topic.ref,
        protocol: 'sqs',
        endpoint: target.attrArn,
      });
    const subscription = subscribe(this, 'Subscription', inline === 'role' ? other : queue);
    if (inline === 'role') {
      subscribe(stacks['One']!, 'Taken', queue);
      // The nested stack's create meets the subscription before the parent's update drops it.
      subscription.node.addDependency(stacks['One']!);
    }

    const home = stacks[place]!;
    const moved: cdk.CfnResource[] = [
      new ec2.CfnSubnetRouteTableAssociation(home, 'Association', {
        subnetId: subnet.ref,
        routeTableId: table.ref,
      }),
      new ec2.CfnNetworkAclEntry(home, 'Entry', {
        networkAclId: acl.ref,
        ruleNumber: 100,
        protocol: -1,
        ruleAction: 'allow',
        cidrBlock: '10.0.0.0/8',
      }),
      new ec2.CfnVPCDHCPOptionsAssociation(home, 'Dhcp', {
        vpcId: vpc.ref,
        dhcpOptionsId: options.ref,
      }),
      new iam.CfnUserToGroupAddition(home, 'Member', {
        groupName: group.ref,
        users: [user.ref],
      }),
      new sqs.CfnQueuePolicy(home, 'QueuePolicy', {
        queues: [queue.ref],
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'moved',
              Effect: 'Allow',
              Principal: { Service: 'events.amazonaws.com' },
              Action: 'sqs:SendMessage',
              Resource: queue.attrArn,
            },
          ],
        },
      }),
      new apigateway.CfnGatewayResponse(home, 'Response', {
        restApiId: api.ref,
        responseType: 'DEFAULT_4XX',
        statusCode: '418',
      }),
      new ec2.CfnSecurityGroupEgress(home, 'Egress', {
        groupId: securityGroup.attrGroupId,
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        cidrIp: '10.0.0.0/8',
      }),
    ];

    const txtRecord = (scope: cdk.Stack, name: string, recordName: string, deleteExisting: boolean) => {
      const record = new route53.TxtRecord(scope, name, {
        zone: route53.HostedZone.fromHostedZoneAttributes(scope, `${name}Zone`, {
          hostedZoneId: cfnZone.ref,
          zoneName,
        }),
        recordName,
        values: ['one'],
        ttl: cdk.Duration.seconds(60),
        deleteExisting,
      });
      const child = record.node.defaultChild as route53.CfnRecordSet;
      child.overrideLogicalId(name);
      return child;
    };
    // deleteExisting deletes the live record before this construct creates its own.
    moved.push(txtRecord(home, 'Record', 'moved', true));

    const own = txtRecord(this, 'Own', inline === 'role' ? 'renamed' : 'own', false);
    if (inline === 'role') {
      txtRecord(stacks['One']!, 'TakenRecord', 'own', true);
      // The rename deletes the old name after the nested stack has taken it.
      own.node.addDependency(stacks['One']!);
    }

    if (modes.includes('fail')) {
      // Out of range, so AWS refuses it.
      const failing = new sqs.CfnQueue(this, 'Failing', {
        queueName: `${id}-failing`,
        messageRetentionPeriod: 1,
      });
      failing.addDependency(role);
      failing.addDependency(subscription);
      failing.addDependency(own);
      if (home === this) moved.forEach((resource) => failing.addDependency(resource));
      for (const [name, stack] of Object.entries(stacks)) {
        if (name !== 'parent') failing.node.addDependency(stack);
      }
    }
  }
}
