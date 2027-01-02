import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as targets from 'aws-cdk-lib/aws-elasticloadbalancingv2-targets';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

const ISOLATED = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

function isolatedVpc(scope: Construct, cidr: string): ec2.Vpc {
  return new ec2.Vpc(scope, 'Vpc', {
    ipAddresses: ec2.IpAddresses.cidr(cidr),
    maxAzs: 2,
    natGateways: 0,
    subnetConfiguration: [{ name: 'iso', ...ISOLATED }],
  });
}

/**
 * Each dependent is one AWS refuses while its upstream is pending, provisioning or creating.
 * covers: AWS::SecretsManager::SecretTargetAttachment
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup
 * covers: AWS::EC2::Route
 * covers: AWS::EC2::VPCEndpointService
 * covers: AWS::ApiGateway::VpcLink
 */
export class RefusedDependentsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = isolatedVpc(this, '10.44.0.0/16');

    // One upstream for each dependent, as cdkd logs one wait for each upstream.
    const instance = (name: string): ec2.Instance =>
      new ec2.Instance(this, name, {
        vpc,
        vpcSubnets: ISOLATED,
        instanceType: new ec2.InstanceType('t4g.nano'),
        machineImage: ec2.MachineImage.latestAmazonLinux2023({
          cpuType: ec2.AmazonLinuxCpuType.ARM_64,
        }),
        sourceDestCheck: false,
      });
    const box = instance('Box');
    const hop = instance('Hop');
    const group = new elbv2.NetworkTargetGroup(this, 'Group', {
      vpc,
      port: 80,
      targets: [new targets.InstanceTarget(box)],
    });
    new ec2.CfnRoute(this, 'BoxRoute', {
      routeTableId: vpc.isolatedSubnets[0]!.routeTable.routeTableId,
      destinationCidrBlock: '192.0.2.0/24',
      instanceId: hop.instanceId,
    });

    const nlb = new elbv2.NetworkLoadBalancer(this, 'Nlb', { vpc, vpcSubnets: ISOLATED });
    // AWS refuses a load balancer that an endpoint service and a VPC link share.
    const linkNlb = new elbv2.NetworkLoadBalancer(this, 'LinkNlb', { vpc, vpcSubnets: ISOLATED });
    const service = new ec2.VpcEndpointService(this, 'Service', {
      vpcEndpointServiceLoadBalancers: [nlb],
    });
    const link = new apigateway.VpcLink(this, 'Link', { targets: [linkNlb] });

    const db = new rds.DatabaseInstance(this, 'Db', {
      vpc,
      vpcSubnets: ISOLATED,
      engine: rds.DatabaseInstanceEngine.mysql({ version: rds.MysqlEngineVersion.VER_8_0 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      allocatedStorage: 20,
      credentials: rds.Credentials.fromGeneratedSecret('cdkd'),
      backupRetention: cdk.Duration.days(0),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'BoxId', { value: box.instanceId });
    new cdk.CfnOutput(this, 'HopId', { value: hop.instanceId });
    new cdk.CfnOutput(this, 'GroupArn', { value: group.targetGroupArn });
    new cdk.CfnOutput(this, 'RouteTableId', {
      value: vpc.isolatedSubnets[0]!.routeTable.routeTableId,
    });
    new cdk.CfnOutput(this, 'ServiceId', { value: service.vpcEndpointServiceId });
    new cdk.CfnOutput(this, 'LinkId', { value: link.vpcLinkId });
    new cdk.CfnOutput(this, 'NlbArn', { value: nlb.loadBalancerArn });
    new cdk.CfnOutput(this, 'DbId', { value: db.instanceIdentifier });
    new cdk.CfnOutput(this, 'SecretArn', { value: db.secret!.secretArn });
  }
}

/**
 * The update changes the first cluster while it is creating. A later deploy adds a second one, which
 * is still creating when the destroy starts.
 * covers: AWS::ElastiCache::CacheCluster
 */
export class BusyCacheStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { update: boolean; second: boolean }) {
    super(scope, id, props);
    const vpc = isolatedVpc(this, '10.45.0.0/16');
    const subnets = new elasticache.CfnSubnetGroup(this, 'Subnets', {
      description: 'cdkd #10035 integ',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    const cluster = (name: string, snapshotRetentionLimit: number): elasticache.CfnCacheCluster =>
      new elasticache.CfnCacheCluster(this, name, {
        engine: 'redis',
        cacheNodeType: 'cache.t4g.micro',
        numCacheNodes: 1,
        cacheSubnetGroupName: subnets.ref,
        snapshotRetentionLimit,
      });
    new cdk.CfnOutput(this, 'FirstId', { value: cluster('First', props.update ? 1 : 0).ref });
    if (props.second) new cdk.CfnOutput(this, 'SecondId', { value: cluster('Second', 0).ref });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
