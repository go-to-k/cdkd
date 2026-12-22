import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class RollbackReplayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // AWS never lets `aws:cdk:path` be set on real resources, so cleanup needs this non-reserved
    // tag.
    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-replay-effective-props');

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.90.0.0/16',
      enableDnsSupport: true,
      enableDnsHostnames: false,
    });

    const igw = new ec2.CfnInternetGateway(this, 'Igw', {});

    const attachment = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttachment', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });

    const routeTable = new ec2.CfnRouteTable(this, 'RouteTable', {
      vpcId: vpc.ref,
    });

    const destination = process.env['ROUTE_DEST'] ?? '0.0.0.0/0';

    const route = new ec2.CfnRoute(this, 'Route', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: destination,
      gatewayId: igw.ref,
    });
    route.addDependency(attachment);

    // verify.sh must leave this route's old copy in place, so the rollback re-adopts it instead of
    // re-creating it.
    const readoptRoute = new ec2.CfnRoute(this, 'ReadoptRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: destination === '0.0.0.0/0' ? '10.201.0.0/16' : '10.202.0.0/16',
      gatewayId: igw.ref,
    });
    readoptRoute.addDependency(attachment);

    const ingressSg = new ec2.CfnSecurityGroup(this, 'RevertSg', {
      vpcId: vpc.ref,
      groupDescription: 'cdkd rollback-replay revert-arm subject',
    });
    const ingress = new ec2.CfnSecurityGroupIngress(this, 'RevertIngress', {
      groupId: ingressSg.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '10.90.0.0/16',
      description: `cdkd revert-arm subject for ${destination}`,
    });

    // Replicas need tags, contributor insights and PITR: drift compares the whole array to a
    // readback that always has them.
    const replicaIn = (region: string, extra: Record<string, unknown> = {}) => ({
      region,
      tags: [],
      contributorInsightsSpecification: { enabled: false },
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      ...extra,
    });
    const localReplica = (extra: Record<string, unknown> = {}) => replicaIn(cdk.Aws.REGION, extra);

    // verify.sh injects the PROVISIONED capacity blocks; declaring them here would pull in
    // Application Auto Scaling.
    const capacityTable = new dynamodb.CfnGlobalTable(this, 'GlobalTable', {
      tableName: process.env['GT_TABLE_NAME'] || 'cdkd-rollback-replay-gt-v1',
      billingMode: 'PAY_PER_REQUEST',
      // No GSI here: AWS reports a GSI `WarmThroughput` the template cannot carry, so phase 5
      // drift would fail.
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      replicas: [localReplica()],
    });

    const gsiOmitTable = new dynamodb.CfnGlobalTable(this, 'GsiOmitTable', {
      tableName: process.env['GT_OMIT_TABLE_NAME'] || 'cdkd-rollback-replay-gto-v1',
      billingMode: 'PAY_PER_REQUEST',
      // Key the GSI on its own `gsipk`, not `pk`: omitting the index must orphan an attribute
      // definition.
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'gsipk', attributeType: 'S' },
      ],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      globalSecondaryIndexes: [
        {
          indexName: 'gsi1',
          keySchema: [{ attributeName: 'gsipk', keyType: 'HASH' }],
          projection: { projectionType: 'KEYS_ONLY' },
        },
      ],
      replicas: [localReplica()],
    });

    // KEYS_ONLY must differ from the NEW_AND_OLD_IMAGES fallback, so the live view type shows the
    // substitution was sent.
    const streamTable = new dynamodb.CfnGlobalTable(this, 'StreamTable', {
      tableName: process.env['GT_STREAM_TABLE_NAME'] || 'cdkd-rollback-replay-gts-v1',
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      streamSpecification: { streamViewType: process.env['GT_STREAM_VIEW'] || 'KEYS_ONLY' },
      replicas: [localReplica()],
    });

    const bucket = new s3.CfnBucket(this, 'ReplayBucket', {
      bucketName: process.env['BUCKET_NAME'] || 'cdkd-rollback-replay-b-v1',
      ...(process.env['BUCKET_VERSIONING'] === 'off'
        ? {}
        : { versioningConfiguration: { status: 'Enabled' } }),
    });

    // CDKD_INTEG_MULTI_REGION must stay the same across a run's phases, or a later deploy deletes
    // this table.
    let crossRegionTable: dynamodb.CfnGlobalTable | undefined;
    if (process.env['CDKD_INTEG_MULTI_REGION'] === '1') {
      crossRegionTable = new dynamodb.CfnGlobalTable(this, 'GsiOmitXrTable', {
        tableName: process.env['GT_XR_TABLE_NAME'] || 'cdkd-rollback-replay-gtx-v1',
        billingMode: 'PAY_PER_REQUEST',
        attributeDefinitions: [
          { attributeName: 'pk', attributeType: 'S' },
          { attributeName: 'gsipk', attributeType: 'S' },
        ],
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        globalSecondaryIndexes: [
          {
            indexName: 'gsi1',
            keySchema: [{ attributeName: 'gsipk', keyType: 'HASH' }],
            projection: { projectionType: 'KEYS_ONLY' },
          },
        ],
        replicas: [
          localReplica(),
          replicaIn(process.env['GT_XR_REPLICA_REGION'] || 'eu-west-1', {
            globalSecondaryIndexes: [
              { indexName: 'gsi1', readOnDemandThroughputSettings: { maxReadRequestUnits: 13 } },
            ],
          }),
        ],
      });
    }

    if (process.env['ROLLBACK_INTEG_FAIL'] === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailQueue', {
        messageRetentionPeriod: 999999999,
      });
      failing.addDependency(route);
      failing.addDependency(readoptRoute);
      failing.addDependency(capacityTable);
      failing.addDependency(gsiOmitTable);
      failing.addDependency(streamTable);
      failing.addDependency(bucket);
      // The ingress UPDATE must complete before the failure, or there is nothing to revert.
      failing.addDependency(ingress);
      if (crossRegionTable) failing.addDependency(crossRegionTable);
    }
  }
}
