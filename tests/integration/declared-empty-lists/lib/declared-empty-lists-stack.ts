import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * Every `[]` below is one the AWS call refuses and CloudFormation deploys.
 *
 * covers: AWS::DynamoDB::Table
 * covers: AWS::DynamoDB::GlobalTable
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::CloudTrail::Trail
 * covers: AWS::S3::Bucket
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::DLM::LifecyclePolicy
 * covers: AWS::ElastiCache::CacheCluster
 * covers: AWS::EC2::NatGateway
 * covers: AWS::IAM::UserToGroupAddition
 * covers: AWS::ServiceDiscovery::Service
 * covers: AWS::Budgets::Budget
 */
export class DeclaredEmptyListsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const key = (attributeName: string, keyType: string) => ({ attributeName, keyType });
    const text = (attributeName: string) => ({ attributeName, attributeType: 'S' });
    const base = {
      keySchema: [key('pk', 'HASH'), key('sk', 'RANGE')],
      billingMode: 'PAY_PER_REQUEST',
    };
    const index = {
      indexName: 'by-owner',
      keySchema: [key('owner', 'HASH')],
      projection: { projectionType: 'ALL', nonKeyAttributes: [] },
    };
    const local = {
      indexName: 'by-date',
      keySchema: [key('pk', 'HASH'), key('owner', 'RANGE')],
      projection: { projectionType: 'KEYS_ONLY', nonKeyAttributes: [] },
    };
    const attributes = [text('pk'), text('sk'), ...(updating ? [text('owner')] : [])];

    new dynamodb.CfnTable(this, 'Table', {
      ...base,
      attributeDefinitions: attributes,
      globalSecondaryIndexes: updating ? [index] : [],
      localSecondaryIndexes: [],
    });
    const indexed = new dynamodb.CfnTable(this, 'IndexedTable', {
      ...base,
      attributeDefinitions: [text('pk'), text('sk'), text('owner')],
      globalSecondaryIndexes: [index],
      localSecondaryIndexes: [local],
    });
    const vectorIndex = (name: string) => ({
      IndexName: name,
      VectorAttribute: { AttributeName: 'embedding' },
      Dimensions: 8,
      DistanceFunction: 'COSINE',
      Projection: { ProjectionType: 'ALL', NonKeyAttributes: [] },
    });
    indexed.addPropertyOverride('VectorIndexes', [
      vectorIndex('by-vector'),
      ...(updating ? [vectorIndex('by-vector-two')] : []),
    ]);
    new dynamodb.CfnGlobalTable(this, 'GlobalTable', {
      ...base,
      replicas: [{ region: this.region }],
      attributeDefinitions: attributes,
      globalSecondaryIndexes: updating ? [index] : [],
      localSecondaryIndexes: [],
    });

    new secretsmanager.CfnSecret(this, 'Secret', {
      description: updating ? 'two' : 'one',
      generateSecretString: {},
      replicaRegions: [],
    });

    const trailBucket = new s3.CfnBucket(this, 'TrailBucket');
    const trailPolicy = new s3.CfnBucketPolicy(this, 'TrailBucketPolicy', {
      bucket: trailBucket.ref,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'cloudtrail.amazonaws.com' },
            Action: ['s3:GetBucketAcl', 's3:PutObject'],
            Resource: [trailBucket.attrArn, `${trailBucket.attrArn}/*`],
          },
        ],
      },
    });
    const trail = new cloudtrail.CfnTrail(this, 'Trail', {
      s3BucketName: trailBucket.ref,
      isLogging: false,
    });
    // The L1 drops an empty `tags`.
    trail.addPropertyOverride('Tags', []);
    trail.addPropertyOverride('InsightSelectors', [
      // Left out by the update, so the next deploy goes from omitted to empty.
      { InsightType: 'ApiCallRateInsight', ...(updating ? {} : { EventCategories: [] }) },
      ...(updating ? [{ InsightType: 'ApiErrorRateInsight', EventCategories: [] }] : []),
    ]);
    trail.addDependency(trailPolicy);

    const region = { Dimensions: { Key: 'REGION', Values: ['us-east-1'] } };
    const budget = new budgets.CfnBudget(this, 'Budget', {
      budget: {
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: updating ? 2000 : 1000, unit: 'USD' },
      },
    });
    budget.addPropertyOverride('Budget.Metrics', ['UnblendedCost']);
    budget.addPropertyOverride('Budget.FilterExpression', {
      Not: { ...region, And: [] },
      And: [],
      ...(updating ? {} : { Or: [] }),
    });

    const website = new s3.CfnBucket(this, 'WebsiteBucket');
    website.addPropertyOverride('WebsiteConfiguration', {
      IndexDocument: updating ? 'home.html' : 'index.html',
      RoutingRules: [],
    });

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.86.0.0/24' });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', { vpcId: vpc.ref, cidrBlock: '10.86.0.0/26' });
    const template = new ec2.CfnLaunchTemplate(this, 'LaunchTemplate', {
      launchTemplateData: {
        instanceType: 't3.micro',
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      },
    });
    new autoscaling.CfnAutoScalingGroup(this, 'Group', {
      minSize: '0',
      maxSize: '0',
      cooldown: updating ? '120' : '60',
      availabilityZones: [],
      vpcZoneIdentifier: [subnet.ref],
      launchTemplate: {
        launchTemplateId: template.ref,
        version: template.attrLatestVersionNumber,
      },
    });

    const cacheGroup = new ec2.CfnSecurityGroup(this, 'CacheGroup', {
      groupDescription: 'cdkd declared empty lists',
      vpcId: vpc.ref,
    });
    const cacheSubnets = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: 'cdkd declared empty lists',
      subnetIds: [subnet.ref],
    });
    new elasticache.CfnCacheCluster(this, 'Cache', {
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheNodes: 1,
      cacheSubnetGroupName: cacheSubnets.ref,
      vpcSecurityGroupIds: [cacheGroup.attrGroupId],
      ...(!updating && { snapshotArns: [] }),
    });

    new ec2.CfnNatGateway(this, 'Nat', {
      subnetId: subnet.ref,
      connectivityType: 'private',
      availabilityZoneAddresses: [],
      tags: [{ key: 'phase', value: updating ? 'two' : 'one' }],
    });
    const members = new iam.CfnGroup(this, 'Members');
    new iam.CfnUserToGroupAddition(this, 'Membership', { groupName: members.ref, users: [] });
    const namespace = new servicediscovery.CfnHttpNamespace(this, 'Namespace', {
      name: 'cdkd-declared-empty-lists',
    });
    new servicediscovery.CfnService(this, 'Service', {
      namespaceId: namespace.ref,
      dnsConfig: { dnsRecords: [] },
    });

    const role = new iam.Role(this, 'DlmRole', {
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
    });
    new dlm.CfnLifecyclePolicy(this, 'Policy', {
      description: 'cdkd declared empty lists',
      state: 'DISABLED',
      executionRoleArn: role.roleArn,
      policyDetails: {
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: 'cdkd-integ', value: 'declared-empty-lists' }],
        schedules: [
          {
            name: 'daily',
            createRule: { interval: 24, intervalUnit: 'HOURS', times: ['03:00'] },
            retainRule: { count: updating ? 2 : 1 },
            shareRules: [],
          },
        ],
      },
    });
  }
}
