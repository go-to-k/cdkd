import * as cdk from 'aws-cdk-lib';
import { aws_codecommit as codecommit, aws_ec2 as ec2, aws_elasticloadbalancingv2 as elbv2, aws_route53 as route53 } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * A private DNS record and seeded commit stay put. An unpinned trust store
 * must pick up the newer CA bundle at the same key.
 *
 * covers: AWS::Route53::RecordSet
 * covers: AWS::CodeCommit::Repository
 * covers: AWS::ElasticLoadBalancingV2::TrustStore
 */
export class ReappliedInputsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const omit = process.env.CDKD_TEST_REMOVAL === 'true';
    const name = process.env.CDKD_TEST_INPUT_NAME ?? 'cdkd-in-standalone';
    const bucket = process.env.CDKD_TEST_INPUT_BUCKET ?? 'cdkd-input-placeholder';
    const prefix = process.env.CDKD_TEST_INPUT_PREFIX ?? 'inputs/';
    const vpc = new ec2.CfnVPC(this, 'Network', {
      cidrBlock: '10.0.0.0/24', enableDnsHostnames: true, enableDnsSupport: true,
    });
    const zone = new route53.CfnHostedZone(this, 'Zone', {
      name: name + '.invalid.', vpcs: [{vpcId: vpc.ref, vpcRegion: this.region}],
    });
    new route53.CfnRecordSet(this, 'Record', {
      hostedZoneId: zone.ref, name: 'test.' + name + '.invalid.', type: 'A',
      resourceRecords: ['192.0.2.1'], ttl: '60', comment: omit ? undefined : 'Creation comment',
    });
    new codecommit.CfnRepository(this, 'Repository', {
      repositoryName: name, code: omit ? undefined : {
        branchName: 'main', s3: {bucket, key: prefix + 'seed.zip'},
      },
    });
    new elbv2.CfnTrustStore(this, 'Store', {
      name, caCertificatesBundleS3Bucket: bucket, caCertificatesBundleS3Key: prefix + 'ca.pem',
      caCertificatesBundleS3ObjectVersion: omit ? undefined : (process.env.CDKD_TEST_CA_VERSION ?? 'version'),
    });
  }
}
