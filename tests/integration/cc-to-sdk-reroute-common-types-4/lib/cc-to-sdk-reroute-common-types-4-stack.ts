import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/**
 * Consecutive deploys must declare different values: a NO_CHANGE resource is never provisioned, so
 * cannot flip.
 */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  pinned: 'a',
  flip: 'b',
};

/**
 * Resources under test must stay unreferenced, so --recreate-via-cc-api replaces only them.
 * covers: AWS::Events::EventBus, AWS::ServiceDiscovery::PrivateDnsNamespace,
 * AWS::Glue::Workflow, AWS::Glue::Crawler,
 * AWS::ElasticLoadBalancingV2::LoadBalancer
 */
export class CcToSdkRerouteCommonTypes4Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const value = VALUE_BY_PHASE[process.env.CDKD_TEST_PHASE ?? 'base'] ?? 'a';
    const phase = `phase-${value}`;
    const fixed = (resource: cdk.CfnResource, logicalId: string): void => {
      resource.overrideLogicalId(logicalId);
    };

    fixed(
      new events.CfnEventBus(this, 'EventBus', { name: `${this.stackName}-bus`, description: phase }),
      'RerouteEventBus'
    );

    const hostVpc = new ec2.CfnVPC(this, 'HostVpc', {
      cidrBlock: '10.45.0.0/24',
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });
    const subnets = [0, 1].map(
      (i) =>
        new ec2.CfnSubnet(this, `HostSubnet${i}`, {
          vpcId: hostVpc.ref,
          cidrBlock: `10.45.0.${i * 128}/25`,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
        })
    );

    fixed(
      new servicediscovery.CfnPrivateDnsNamespace(this, 'PrivateNamespace', {
        name: 'cdkd-reroute-common-types-4.internal',
        vpc: hostVpc.ref,
        description: phase,
      }),
      'ReroutePrivateNamespace'
    );

    fixed(
      new glue.CfnWorkflow(this, 'GlueWorkflow', { name: `${this.stackName}-workflow`, description: phase }),
      'RerouteGlueWorkflow'
    );

    const crawlerBucket = new s3.CfnBucket(this, 'CrawlerBucket');
    crawlerBucket.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    const crawlerRole = new iam.CfnRole(this, 'CrawlerRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: { Service: 'glue.amazonaws.com' }, Action: 'sts:AssumeRole' }],
      },
    });
    const crawlerDatabase = new glue.CfnDatabase(this, 'CrawlerDatabase', {
      catalogId: this.account,
      databaseInput: { name: 'cdkd_reroute_common_types_4' },
    });
    fixed(
      new glue.CfnCrawler(this, 'GlueCrawler', {
        role: crawlerRole.attrArn,
        databaseName: crawlerDatabase.ref,
        description: phase,
        targets: { s3Targets: [{ path: `s3://${crawlerBucket.ref}/prefix/` }] },
      }),
      'RerouteGlueCrawler'
    );

    fixed(
      new elbv2.CfnLoadBalancer(this, 'LoadBalancer', {
        scheme: 'internal',
        type: 'application',
        subnets: subnets.map((s) => s.ref),
        loadBalancerAttributes: [{ key: 'idle_timeout.timeout_seconds', value: value === 'a' ? '60' : '61' }],
      }),
      'RerouteLoadBalancer'
    );

    new cdk.CfnOutput(this, 'HostVpcId', { value: hostVpc.ref });
    new cdk.CfnOutput(this, 'CrawlerRoleName', { value: crawlerRole.ref });
    new cdk.CfnOutput(this, 'CrawlerDatabaseName', { value: crawlerDatabase.ref });
    new cdk.CfnOutput(this, 'CrawlerBucketName', { value: crawlerBucket.ref });
  }
}
