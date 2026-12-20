import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8710: a `t3` OpenSearch 3.1 domain with serverless vector
 * acceleration on reads back `AIMLOptions.S3VectorsEngine.Enabled: false`
 * beside it. Cloud Control applies every update patch on top of that model, so
 * `UpdateDomainConfig` received the engine setting and refused it ("S3 Vectors
 * Engine features are only supported with Opensearch Optimized instance
 * types") on every later update, even after the template dropped
 * `AIMLOptions`. CloudFormation's same updates complete.
 *
 * `CDKD_TEST_UPDATE`:
 * - unset: the domain with `AIMLOptions.ServerlessVectorAcceleration` on.
 * - `policy`: adds an access policy, an update that never mentions AIMLOptions.
 * - `no-aiml`: drops `AIMLOptions` (policy unchanged). The patch's own
 *   `remove /AIMLOptions` keeps the engine out, so this passed before the fix
 *   too; AWS keeps the acceleration, as after CloudFormation's update.
 * - `no-aiml-policy`: with `AIMLOptions` still absent, changes the policy:
 *   the record no longer holds AIMLOptions while AWS still reads back the
 *   disabled engine, which every update re-sent before the fix.
 */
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
