import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export class OpenSearchDomainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updates = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const domain = new opensearch.Domain(this, 'Domain', {
      // Explicit name so verify.sh's orphan sweep can match it.
      domainName: 'cdkd-opensearch-getatt',
      version: opensearch.EngineVersion.openSearch('2.19'),
      capacity: {
        dataNodes: 1,
        dataNodeInstanceType: 't3.small.search',
        multiAzWithStandbyEnabled: false,
      },
      ebs: {
        volumeSize: 10,
        volumeType: cdk.aws_ec2.EbsDeviceVolumeType.GP3,
      },
      // OpenSearch refuses to disable encryption at rest on a live domain; Step 2c relies on that
      // failure.
      encryptionAtRest: { enabled: !updates.includes('encryption-off') },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Use L1 attributes: L2 getters may synthesize the ARN client-side instead of via Fn::GetAtt.
    const cfnDomain = domain.node.defaultChild as opensearch.CfnDomain;

    if (updates.includes('advanced-two') || updates.includes('advanced-one')) {
      cfnDomain.advancedOptions = {
        'indices.query.bool.max_clause_count': '1024',
        ...(updates.includes('advanced-two') && { 'indices.fielddata.cache.size': '20' }),
      };
    }

    if (updates.includes('policy')) {
      // Set access policies on the L1: the L2 `accessPolicies` prop writes them through a custom
      // resource.
      cfnDomain.accessPolicies = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'es:ESHttpGet',
            Resource: `arn:aws:es:${this.region}:${this.account}:domain/cdkd-opensearch-getatt/*`,
          },
        ],
      };
    }

    new ssm.CfnParameter(this, 'DomainEndpointParam', {
      name: '/cdkd-integ/opensearch-domain/endpoint',
      type: 'String',
      value: cfnDomain.attrDomainEndpoint,
    });
    new ssm.CfnParameter(this, 'DomainArnParam', {
      name: '/cdkd-integ/opensearch-domain/arn',
      type: 'String',
      value: cfnDomain.attrArn,
    });

    new cdk.CfnOutput(this, 'DomainName', { value: domain.domainName });
  }
}
