import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** Must match SWEEP_TAG_KEY in verify.sh. */
export const SWEEP_TAG_KEY = 'cdkd-integ-8920';

/**
 * Four objects a separate resource or a property of its parent can declare.
 *
 * `CDKD_TEST_PHASE`: `separate` (four child resources), `inline` (four parent properties) or
 * `other-values` (as `separate`, but the subnet declares another IPv6 block inline, and the topic
 * declares the subscription inline while the separate one moves to a second queue).
 * `CDKD_TEST_FAIL=true` adds a queue AWS refuses, created after everything else is written.
 *
 * covers: AWS::SNS::Subscription, AWS::EC2::EIPAssociation, AWS::EC2::SubnetCidrBlock,
 * AWS::EC2::VolumeAttachment
 */
export class InlineParentMoveStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'separate';
    const inline = phase === 'inline';
    const otherValues = phase === 'other-values';
    cdk.Tags.of(this).add(SWEEP_TAG_KEY, this.stackName);

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.89.0.0/24' });
    const ipv6 = new ec2.CfnVPCCidrBlock(this, 'VpcIpv6', {
      vpcId: vpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });
    const blocks = cdk.Fn.cidr(cdk.Fn.select(0, vpc.attrIpv6CidrBlocks), 2, '64');
    const block = cdk.Fn.select(0, blocks);
    const gateway = new ec2.CfnInternetGateway(this, 'Gateway');
    const attachment = new ec2.CfnVPCGatewayAttachment(this, 'GatewayAttachment', {
      vpcId: vpc.ref,
      internetGatewayId: gateway.ref,
    });
    const zone = cdk.Fn.select(0, cdk.Fn.getAzs());
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.89.0.0/26',
      availabilityZone: zone,
      ...(inline && { ipv6CidrBlock: block }),
      ...(otherValues && { ipv6CidrBlock: cdk.Fn.select(1, blocks) }),
    });
    subnet.addDependency(ipv6);

    const volume = new ec2.CfnVolume(this, 'Volume', { availabilityZone: zone, size: 1, volumeType: 'gp3' });
    volume.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const device = '/dev/sdf';
    const instance = new ec2.CfnInstance(this, 'Instance', {
      imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      instanceType: 't3.nano',
      subnetId: subnet.ref,
      ...(inline && { volumes: [{ device, volumeId: volume.ref }] }),
    });

    const eip = new ec2.CfnEIP(this, 'Eip', {
      domain: 'vpc',
      ...(inline && { instanceId: instance.ref }),
    });
    eip.addDependency(attachment);

    const queue = new sqs.CfnQueue(this, 'Queue');
    const topic = new sns.CfnTopic(this, 'Topic', {
      ...((inline || otherValues) && { subscription: [{ protocol: 'sqs', endpoint: queue.attrArn }] }),
    });

    const written: cdk.CfnResource[] = [subnet, instance, eip, topic];
    if (!inline) {
      if (!otherValues) {
        const subnetBlock = new ec2.CfnSubnetCidrBlock(this, 'SubnetBlock', {
          subnetId: subnet.ref,
          ipv6CidrBlock: block,
        });
        subnetBlock.addDependency(ipv6);
        written.push(subnetBlock);
      }
      written.push(
        new ec2.CfnVolumeAttachment(this, 'VolumeAttachment', {
          instanceId: instance.ref,
          volumeId: volume.ref,
          device,
        }),
        new ec2.CfnEIPAssociation(this, 'EipAssociation', {
          allocationId: eip.attrAllocationId,
          instanceId: instance.ref,
        }),
        new sns.CfnSubscription(this, 'Subscription', {
          topicArn: topic.ref,
          protocol: 'sqs',
          endpoint: otherValues ? new sqs.CfnQueue(this, 'OtherQueue').attrArn : queue.attrArn,
        })
      );
    }

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
      for (const resource of written) failing.addDependency(resource);
    }

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
    new cdk.CfnOutput(this, 'SubnetId', { value: subnet.ref });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.ref });
    new cdk.CfnOutput(this, 'VolumeId', { value: volume.ref });
    new cdk.CfnOutput(this, 'AllocationId', { value: eip.attrAllocationId });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.ref });
    new cdk.CfnOutput(this, 'QueueArn', { value: queue.attrArn });
  }
}
