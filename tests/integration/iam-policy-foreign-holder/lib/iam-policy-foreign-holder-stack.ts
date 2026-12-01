import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7432. verify.sh creates the "other owner's" role
 * (CDKD_INTEG_EXT_ROLE) out of band, holding an inline policy named
 * `Shared`. Modes (CDKD_TEST_UPDATE, comma-separated):
 * - `policy`: an `iam.Policy` named `Shared` on that imported role;
 * - `renamed`: the same policy under another construct id, so its new logical
 *   id is created while the old record still writes the name.
 */
export class IamPolicyForeignHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const extRoleName = process.env.CDKD_INTEG_EXT_ROLE;
    if (!extRoleName) throw new Error('CDKD_INTEG_EXT_ROLE is required');

    // Keeps the stack non-empty before the policy joins it.
    new iam.Role(this, 'Own', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });

    if (modes.includes('policy')) {
      new iam.Policy(this, modes.includes('renamed') ? 'SharedRenamed' : 'Shared', {
        policyName: 'Shared',
        roles: [iam.Role.fromRoleName(this, 'Ext', extRoleName)],
        statements: [
          new iam.PolicyStatement({
            sid: 'CdkdIntegTemplateStatement',
            actions: ['sqs:ListQueues'],
            resources: ['*'],
          }),
        ],
      });
    }
  }
}
