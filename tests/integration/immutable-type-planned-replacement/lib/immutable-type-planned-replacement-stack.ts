import * as cdk from 'aws-cdk-lib';
import * as mediapackage from 'aws-cdk-lib/aws-mediapackage';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * verify.sh reads the packaging configuration by its fixed `Id`; keep the two in sync.
 *   covers: AWS::MediaPackage::PackagingConfiguration
 */
export class ImmutableTypePlannedReplacementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const group = new mediapackage.CfnPackagingGroup(this, 'Group', { id: 'cdkd-integ-immutable-pg' });
    const config = new mediapackage.CfnPackagingConfiguration(this, 'Config', {
      id: 'cdkd-integ-immutable-pc',
      packagingGroupId: group.ref,
      hlsPackage: {
        hlsManifests: [{ manifestName: 'index' }],
        segmentDurationSeconds: process.env.CDKD_TEST_UPDATE === 'true' ? 4 : 6,
      },
    });
    // Reads the replaced resource, so the deploy has to run it after the replacement.
    new ssm.CfnParameter(this, 'Reader', { type: 'String', value: config.attrArn });
  }
}
