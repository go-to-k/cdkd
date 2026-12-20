import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8709: removing `NodeToNodeEncryptionOptions` (or
 * `EncryptionAtRestOptions`, `VPCOptions`) from an OpenSearch domain replaces
 * it under CloudFormation, while Cloud Control refuses the in-place update
 * (NotUpdatable). cdkd planned the removal in place, so the deploy failed.
 *
 * No `domainName`: a named domain's replacement is refused by name, as
 * CloudFormation refuses it, so the replacement path needs a generated name.
 *
 * `CDKD_TEST_UPDATE=no-n2n` removes `NodeToNodeEncryptionOptions` from the
 * template (a deletion override: the L2 would emit `Enabled: false`).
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
