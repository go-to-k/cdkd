import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import { Construct } from 'constructs';

export class OpenSearchDomainAimlStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_UPDATE ?? '';

    const domain = new opensearch.Domain(this, 'Domain', {
      // Explicit name so verify.sh's orphan sweep can match it.
      domainName: 'cdkd-os-aiml',
      version: opensearch.EngineVersion.openSearch('3.1'),
      capacity: {
        dataNodes: 1,
        dataNodeInstanceType: 't3.small.search',
        multiAzWithStandbyEnabled: false,
      },
      ebs: { volumeSize: 10, volumeType: cdk.aws_ec2.EbsDeviceVolumeType.GP3 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const cfnDomain = domain.node.defaultChild as opensearch.CfnDomain;

    if (phase !== 'no-aiml' && phase !== 'no-aiml-policy') {
      cfnDomain.addPropertyOverride('AIMLOptions', {
        ServerlessVectorAcceleration: { Enabled: true },
      });
    }
    if (phase !== '') {
      cfnDomain.accessPolicies = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: phase === 'no-aiml-policy' ? 'es:ESHttpHead' : 'es:ESHttpGet',
            Resource: `arn:aws:es:${this.region}:${this.account}:domain/cdkd-os-aiml/*`,
          },
        ],
      };
    }
  }
}
