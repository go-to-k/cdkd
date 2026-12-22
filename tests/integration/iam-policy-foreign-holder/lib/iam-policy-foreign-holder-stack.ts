import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export class IamPolicyForeignHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const extRoleName = process.env.CDKD_INTEG_EXT_ROLE;
    if (!extRoleName) throw new Error('CDKD_INTEG_EXT_ROLE is required');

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
