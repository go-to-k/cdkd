import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';

export class CacheStreamingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const tags = {
      Project: 'cdkd',
      Example: 'cache-streaming',
    };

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
    cdk.Tags.of(vpc).add('Project', tags.Project);
    cdk.Tags.of(vpc).add('Example', tags.Example);

    const redisSg = new ec2.SecurityGroup(this, 'RedisSecurityGroup', {
      vpc,
      description: 'Security group for ElastiCache Redis cluster',
      allowAllOutbound: true,
    });
    redisSg.addIngressRule(
      ec2.Peer.ipv4(vpc.vpcCidrBlock),
      ec2.Port.tcp(6379),
      'Allow Redis access from VPC',
    );
    cdk.Tags.of(redisSg).add('Project', tags.Project);
    cdk.Tags.of(redisSg).add('Example', tags.Example);

    const subnetGroup = new elasticache.CfnSubnetGroup(this, 'RedisSubnetGroup', {
      description: 'Subnet group for Redis cluster',
      subnetIds: vpc.publicSubnets.map((s) => s.subnetId),
      cacheSubnetGroupName: `${this.stackName}-redis-subnet-group`,
    });

    // Removal also changes PreferredMaintenanceWindow so ModifyCacheCluster fires; topic and log
    // group stay ungated so no resource is deleted.
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const sgRemove = process.env.CDKD_TEST_SGREMOVE === 'true';
    const nodeTypeChange = process.env.CDKD_TEST_NODETYPE === 'true';
    const topic = new sns.Topic(this, 'CacheNotifications');
    topic.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // Not mode-gated, so no later deploy deletes the group while the cluster may still be moving
    // off it.
    const redisParams = new elasticache.CfnParameterGroup(this, 'RedisParams', {
      cacheParameterGroupFamily: 'redis7',
      description: 'cdkd cache-streaming custom parameter group (issue #5545)',
      properties: { 'maxmemory-policy': 'allkeys-lru' },
    });
    redisParams.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const slowLogGroup = new logs.LogGroup(this, 'RedisSlowLog', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const redis = new elasticache.CfnCacheCluster(this, 'RedisCluster', {
      cacheNodeType: nodeTypeChange ? 'cache.t3.small' : 'cache.t3.micro',
      engine: 'redis',
      numCacheNodes: 1,
      ...(sgRemove ? {} : { vpcSecurityGroupIds: [redisSg.securityGroupId] }),
      cacheSubnetGroupName: subnetGroup.ref,
      // The maintenance window must not overlap SnapshotWindow.
      preferredMaintenanceWindow: sgRemove
        ? 'thu:05:00-thu:06:00'
        : removal
          ? 'wed:05:00-wed:06:00'
          : 'tue:05:00-tue:06:00',
      ...(removal
        ? {}
        : {
            engineVersion: '7.1',
            cacheParameterGroupName: redisParams.ref,
            snapshotWindow: '02:00-03:00',
            snapshotRetentionLimit: 3,
            autoMinorVersionUpgrade: false,
            notificationTopicArn: topic.topicArn,
            logDeliveryConfigurations: [
              {
                logType: 'slow-log',
                destinationType: 'cloudwatch-logs',
                logFormat: 'json',
                destinationDetails: {
                  cloudWatchLogsDetails: { logGroup: slowLogGroup.logGroupName },
                },
              },
            ],
          }),
    });
    redis.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // The cluster still uses the group after the Ref is dropped, and AWS refuses to delete an
    // in-use group: keep the dependency.
    redis.addDependency(redisParams);

    const nodeRemoval = process.env.CDKD_TEST_NODEREMOVE === 'true';
    const pazMove = process.env.CDKD_TEST_PAZMOVE === 'true';
    const pazRemove = process.env.CDKD_TEST_PAZREMOVE === 'true';
    const azModeRemove = process.env.CDKD_TEST_AZMODEREMOVE === 'true';
    const mcScale = process.env.CDKD_TEST_MCSCALE === 'true';
    const crossAz = process.env.CDKD_TEST_CROSSAZ === 'true';
    const [az0, az1] = vpc.availabilityZones;
    // Memcached needs its own subnet group: Redis assertions find their cluster by subnet group
    // and expect exactly one.
    const memcachedSubnetGroup = new elasticache.CfnSubnetGroup(this, 'MemcachedSubnetGroup', {
      description: 'Subnet group for the Memcached cluster',
      subnetIds: vpc.publicSubnets.map((s) => s.subnetId),
      cacheSubnetGroupName: `${this.stackName}-memcached-subnet-group`,
    });
    const memcached = new elasticache.CfnCacheCluster(this, 'MemcachedCluster', {
      cacheNodeType: 'cache.t3.micro',
      engine: 'memcached',
      numCacheNodes: crossAz || mcScale ? 2 : nodeRemoval || pazMove ? 1 : 2,
      azMode: crossAz ? 'cross-az' : mcScale ? 'single-az' : azModeRemove ? undefined : 'single-az',
      preferredAvailabilityZones: crossAz
        ? [az0, az1]
        : mcScale || pazRemove || azModeRemove
          ? undefined
          : pazMove
            ? [az1]
            : nodeRemoval
              ? [az0]
              : [az0, az0],
      vpcSecurityGroupIds: [redisSg.securityGroupId],
      cacheSubnetGroupName: memcachedSubnetGroup.ref,
    });
    memcached.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const stream = new kinesis.Stream(this, 'DataStream', {
      streamName: `${this.stackName}-data-stream`,
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(stream).add('Project', tags.Project);
    cdk.Tags.of(stream).add('Example', tags.Example);

    const processor = new lambda.Function(this, 'StreamProcessor', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
import json
import base64

def handler(event, context):
    print(f"Received {len(event['Records'])} records")
    for record in event['Records']:
        payload = base64.b64decode(record['kinesis']['data']).decode('utf-8')
        print(f"Record: {payload}")
    return {'statusCode': 200, 'body': json.dumps({'processed': len(event['Records'])})}
`),
      timeout: cdk.Duration.seconds(30),
      memorySize: 128,
      logRetention: logs.RetentionDays.ONE_WEEK,
      environment: {
        REDIS_ENDPOINT: redis.attrRedisEndpointAddress,
        REDIS_PORT: redis.attrRedisEndpointPort,
        STREAM_NAME: stream.streamName,
      },
    });
    cdk.Tags.of(processor).add('Project', tags.Project);
    cdk.Tags.of(processor).add('Example', tags.Example);

    processor.addEventSource(
      new lambdaEventSources.KinesisEventSource(stream, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 10,
      }),
    );

    new cdk.CfnOutput(this, 'RedisEndpoint', {
      value: redis.attrRedisEndpointAddress,
      description: 'ElastiCache Redis endpoint address',
    });

    new cdk.CfnOutput(this, 'NotificationTopicArn', {
      value: topic.topicArn,
      description: 'SNS topic the cache cluster notifies (issue #5004 removal arm)',
    });

    new cdk.CfnOutput(this, 'MemcachedMoveAz', {
      value: az1,
      description: 'Zone the Memcached cluster moves to under CDKD_TEST_PAZMOVE (issue #5458)',
    });

    new cdk.CfnOutput(this, 'StreamName', {
      value: stream.streamName,
      description: 'Kinesis Data Stream name',
    });

    new cdk.CfnOutput(this, 'ProcessorFunctionName', {
      value: processor.functionName,
      description: 'Lambda processor function name',
    });
  }
}
