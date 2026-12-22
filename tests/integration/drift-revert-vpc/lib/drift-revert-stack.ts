import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

export class DriftRevertVpcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The ALB needs subnets in two AZs.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg1 = new ec2.SecurityGroup(this, 'Sg1', {
      vpc,
      description: 'drift-revert-vpc primary SG (templated initial value)',
      allowAllOutbound: true,
    });

    const sg2 = new ec2.SecurityGroup(this, 'Sg2', {
      vpc,
      description: 'drift-revert-vpc secondary SG (swap target for inject-drift.ts)',
      allowAllOutbound: true,
    });

    // No other Sg2 rule may use this port: verify.sh finds the live rule by it.
    new ec2.CfnSecurityGroupIngress(this, 'DriftSgIngress', {
      groupId: sg2.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 8443,
      toPort: 8443,
      cidrIp: '10.99.0.0/16',
      description: 'drift-revert-vpc standalone ingress (templated)',
    });

    // L1 on purpose: the L2 creates one MountTarget per AZ, and inject-drift.ts needs exactly one.
    const fileSystem = new efs.CfnFileSystem(this, 'DriftFileSystem', {
      throughputMode: 'elastic',
      encrypted: true,
    });
    fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const mountTarget = new efs.CfnMountTarget(this, 'DriftMountTarget', {
      fileSystemId: fileSystem.ref,
      subnetId: vpc.publicSubnets[0].subnetId,
      securityGroups: [sg1.securityGroupId],
    });
    mountTarget.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const namespace = new servicediscovery.PrivateDnsNamespace(this, 'DriftNamespace', {
      vpc,
      name: 'cdkd-drift-revert-vpc.local',
      description: 'integ-original',
    });
    const cfnNamespace = namespace.node.defaultChild as servicediscovery.CfnPrivateDnsNamespace;
    cfnNamespace.addPropertyOverride('Properties.DnsProperties.SOA.TTL', 60);
    cfnNamespace.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const lb = new elbv2.ApplicationLoadBalancer(this, 'DriftLoadBalancer', {
      vpc,
      internetFacing: true,
      ipAddressType: elbv2.IpAddressType.IPV4,
      securityGroup: sg1,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });
    lb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const tg1 = new elbv2.ApplicationTargetGroup(this, 'DriftAsgTg1', {
      vpc,
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.INSTANCE,
    });
    (tg1.node.defaultChild as elbv2.CfnTargetGroup).applyRemovalPolicy(
      cdk.RemovalPolicy.DESTROY
    );

    const tg2 = new elbv2.ApplicationTargetGroup(this, 'DriftAsgTg2', {
      vpc,
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.INSTANCE,
    });
    (tg2.node.defaultChild as elbv2.CfnTargetGroup).applyRemovalPolicy(
      cdk.RemovalPolicy.DESTROY
    );

    const asgLt = new ec2.LaunchTemplate(this, 'DriftAsgLt', {
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.NANO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg1,
    });

    const asg = new autoscaling.CfnAutoScalingGroup(this, 'DriftAsg', {
      launchTemplate: {
        launchTemplateId: asgLt.launchTemplateId,
        version: asgLt.latestVersionNumber,
      },
      minSize: '0',
      maxSize: '0',
      desiredCapacity: '0',
      vpcZoneIdentifier: vpc.publicSubnets.map((s) => s.subnetId),
      targetGroupArns: [tg1.targetGroupArn],
      tags: [{ key: 'Owner', value: 'cdkd-integ', propagateAtLaunch: false }],
      // Omitting `metrics` enables ALL group metrics, which verify.sh asserts on.
      metricsCollection: [{ granularity: '1Minute' }],
    });
    asg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'FileSystemId', {
      value: fileSystem.ref,
      description: 'EFS FileSystem ID targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'MountTargetId', {
      value: mountTarget.ref,
      description: 'EFS MountTarget ID targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'NamespaceId', {
      value: namespace.namespaceId,
      description: 'ServiceDiscovery PrivateDnsNamespace ID targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'LoadBalancerArn', {
      value: lb.loadBalancerArn,
      description: 'ALB ARN targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'Sg1Id', {
      value: sg1.securityGroupId,
      description: 'Primary SG ID (templated value)',
    });

    new cdk.CfnOutput(this, 'Sg2Id', {
      value: sg2.securityGroupId,
      description: 'Secondary SG ID (drift swap target)',
    });

    new cdk.CfnOutput(this, 'AsgName', {
      value: asg.ref,
      description: 'ASG name targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'AsgTg1Arn', {
      value: tg1.targetGroupArn,
      description: 'Primary target group ARN (templated initial value)',
    });

    new cdk.CfnOutput(this, 'AsgTg2Arn', {
      value: tg2.targetGroupArn,
      description: 'Secondary target group ARN (drift swap target)',
    });

    new cdk.CfnOutput(this, 'PublicSubnet1Id', {
      value: vpc.publicSubnets[0]!.subnetId,
      description:
        'First public subnet id (MapPublicIpOnLaunch drift target — issues #1299/#1300)',
    });
  }
}
