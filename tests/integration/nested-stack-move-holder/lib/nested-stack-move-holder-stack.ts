import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * `CDKD_TEST_PLACE` is the stack that declares the six objects: `parent`, or the nested stack
 * `One` or `Two`. `CDKD_TEST_UPDATE=fail` adds a resource that fails after them, `flat` drops both
 * nested stacks.
 */
export class NestedStackMoveHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const place = process.env.CDKD_TEST_PLACE ?? 'parent';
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
    ];

    // deleteExisting deletes the live record before this construct creates its own.
    const record = new route53.TxtRecord(home, 'Record', {
      zone: route53.HostedZone.fromHostedZoneAttributes(home, 'ZoneRef', {
        hostedZoneId: cfnZone.ref,
        zoneName,
      }),
      recordName: 'moved',
      values: ['one'],
      ttl: cdk.Duration.seconds(60),
      deleteExisting: true,
    });
    moved.push(record.node.defaultChild as route53.CfnRecordSet);
    (record.node.defaultChild as route53.CfnRecordSet).overrideLogicalId('Record');

    if (modes.includes('fail')) {
      // Out of range, so AWS refuses it.
      const failing = new sqs.CfnQueue(this, 'Failing', {
        queueName: `${id}-failing`,
        messageRetentionPeriod: 1,
      });
      if (home === this) moved.forEach((resource) => failing.addDependency(resource));
      for (const [name, stack] of Object.entries(stacks)) {
        if (name !== 'parent') failing.node.addDependency(stack);
      }
    }
  }
}
