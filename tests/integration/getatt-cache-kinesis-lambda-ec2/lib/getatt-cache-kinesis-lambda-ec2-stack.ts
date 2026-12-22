import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * Objects cannot be stack outputs, so they pass through a custom resource whose echo handler
 * returns each as sorted JSON.
 * covers: AWS::ElastiCache::CacheCluster
 * covers: AWS::Kinesis::Stream
 * covers: AWS::Lambda::Function
 * covers: AWS::EC2::Instance
 */
export class GetattCacheKinesisLambdaEc2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const phase = isUpdate ? 'update' : 'create';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const sg = new ec2.SecurityGroup(this, 'Sg', { vpc, description: 'cdkd #6242 probe' });
    const subnetGroup = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: 'cdkd #6242 probe',
      subnetIds: vpc.publicSubnets.map((s) => s.subnetId),
    });

    const redis = new elasticache.CfnCacheCluster(this, 'Redis', {
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheNodes: 1,
      cacheSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [sg.securityGroupId],
      preferredMaintenanceWindow: isUpdate ? 'sun:05:00-sun:06:00' : 'sun:04:00-sun:05:00',
      // Keep the snapshot window clear of both maintenance windows: AWS refuses an update whose
      // windows overlap.
      snapshotWindow: '01:00-02:00',
    });
    const memcached = new elasticache.CfnCacheCluster(this, 'Memcached', {
      engine: 'memcached',
      cacheNodeType: 'cache.t3.micro',
      numCacheNodes: 1,
      cacheSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [sg.securityGroupId],
      preferredMaintenanceWindow: isUpdate ? 'sun:05:00-sun:06:00' : 'sun:04:00-sun:05:00',
    });

    const stream = new kinesis.CfnStream(this, 'Stream', {
      shardCount: 1,
      retentionPeriodHours: isUpdate ? 48 : 24,
    });

    const role = new iam.Role(this, 'EchoRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    const echo = new lambda.CfnFunction(this, 'Echo', {
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.roleArn,
      timeout: isUpdate ? 31 : 30,
      code: {
        zipFile: [
          'import json, urllib.request',
          'def handler(event, context):',
          '    props = event.get("ResourceProperties", {})',
          '    data = {}',
          '    if event["RequestType"] != "Delete":',
          '        data = {k: (v if isinstance(v, str) else json.dumps(v, sort_keys=True, separators=(",", ":"))) for k, v in props.items() if k not in ("ServiceToken", "ServiceTimeout")}',
          '    body = json.dumps({"Status": "SUCCESS", "Reason": "ok", "PhysicalResourceId": event.get("PhysicalResourceId", "echo"),',
          '        "StackId": event["StackId"], "RequestId": event["RequestId"], "LogicalResourceId": event["LogicalResourceId"], "Data": data}).encode()',
          '    req = urllib.request.Request(event["ResponseURL"], data=body, method="PUT", headers={"Content-Type": "", "Content-Length": str(len(body))})',
          '    urllib.request.urlopen(req)',
        ].join('\n'),
      },
    });

    const instance = new ec2.CfnInstance(this, 'Instance', {
      imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      instanceType: 't3.micro',
      subnetId: vpc.publicSubnets[0].subnetId,
      securityGroupIds: [sg.securityGroupId],
      tags: [{ key: 'cdkd-6242-phase', value: phase }],
    });

    const probe = new cdk.CfnCustomResource(this, 'Probe', { serviceToken: echo.attrArn });
    const probeProps: Record<string, unknown> = {
      ServiceTimeout: 60,
      Phase: phase,
      RedisEndpoint: redis.getAtt('RedisEndpoint'),
      RedisEndpointPort: redis.getAtt('RedisEndpoint.Port'),
      ConfigurationEndpoint: memcached.getAtt('ConfigurationEndpoint'),
      WarmThroughputObject: stream.getAtt('WarmThroughputObject'),
      SnapStartResponse: echo.getAtt('SnapStartResponse'),
      SnapStartApplyOn: echo.getAtt('SnapStartResponse.ApplyOn'),
      InstanceState: instance.getAtt('State'),
      InstanceImageId: instance.getAtt('ImageId'),
      InstanceTenancy: instance.getAtt('Tenancy'),
      InstanceHttpEndpoint: instance.getAtt('MetadataOptions.HttpEndpoint'),
    };
    for (const [k, v] of Object.entries(probeProps)) probe.addPropertyOverride(k, v);

    new cdk.CfnOutput(this, 'RedisId', { value: redis.ref });
    new cdk.CfnOutput(this, 'MemcachedId', { value: memcached.ref });
    new cdk.CfnOutput(this, 'StreamName', { value: stream.ref });
    new cdk.CfnOutput(this, 'FunctionName', { value: echo.ref });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.ref });
    new cdk.CfnOutput(this, 'SubnetGroupName', { value: subnetGroup.ref });
    new cdk.CfnOutput(this, 'RoleName', { value: role.roleName });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'VpcIgwId', { value: vpc.internetGatewayId! });
    new cdk.CfnOutput(this, 'SecurityGroupId', { value: sg.securityGroupId });
    if (process.env.CDKD_TEST_LIVE_READ === 'true') {
      new cdk.CfnOutput(this, 'LiveTenancy', { value: instance.getAtt('Tenancy').toString() });
      new cdk.CfnOutput(this, 'LiveHttpEndpoint', {
        value: instance.getAtt('MetadataOptions.HttpEndpoint').toString(),
      });
    }
    for (const k of Object.keys(probeProps)) {
      if (k === 'ServiceTimeout') continue;
      new cdk.CfnOutput(this, `Probe${k}`, { value: probe.getAtt(k).toString() });
    }
  }
}
