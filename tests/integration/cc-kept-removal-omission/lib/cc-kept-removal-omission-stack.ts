import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Removing a property CloudFormation keeps but Cloud Control cannot remove
 * (go-to-k/cdkd#8169). An `AWS::SSM::Association`'s `Name` is schema-required:
 * Cloud Control's model validation rejected `remove /Name`, so the deploy
 * failed, while CloudFormation's handler updates the association without
 * `name` and SSM keeps the document. cdkd now leaves the key out of the patch.
 * The association targets a tag no instance carries, so it never runs.
 *
 * covers: AWS::SSM::Association
 *
 * Environment (verify.sh sets each phase inline):
 *   KRM_PHASE   1: Name declared, MaxErrors 1. 2: Name removed, MaxErrors 2.
 *   KRM_SUFFIX  a per-run name suffix.
 */
export class CcKeptRemovalOmissionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.KRM_PHASE ?? '1';
    const suffix = process.env.KRM_SUFFIX ?? 'local';

    const association = new ssm.CfnAssociation(this, 'Assoc', {
      name: 'AWS-UpdateSSMAgent',
      associationName: `cdkd-krm-assoc-${suffix}`,
      targets: [{ key: 'tag:cdkd-krm-none', values: ['none'] }],
      maxErrors: phase === '1' ? '1' : '2',
    });
    if (phase !== '1') association.addPropertyDeletionOverride('Name');
  }
}
