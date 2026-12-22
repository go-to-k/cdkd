import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import { Construct } from 'constructs';

/**
 * No domainName: a named replacement is refused. no-n2n uses a deletion override because the L2
 * would emit `Enabled: false`.
 */
export class OpenSearchDomainRemovalReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const domain = new opensearch.Domain(this, 'Domain', {
      version: opensearch.EngineVersion.openSearch('2.19'),
      capacity: {
        dataNodes: 1,
        dataNodeInstanceType: 't3.small.search',
        multiAzWithStandbyEnabled: false,
      },
      ebs: { volumeSize: 10, volumeType: cdk.aws_ec2.EbsDeviceVolumeType.GP3 },
      nodeToNodeEncryption: true,
      encryptionAtRest: { enabled: true },
      enforceHttps: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if (process.env.CDKD_TEST_UPDATE === 'no-n2n') {
      (domain.node.defaultChild as opensearch.CfnDomain).addPropertyDeletionOverride(
        'NodeToNodeEncryptionOptions'
      );
    }
  }
}
