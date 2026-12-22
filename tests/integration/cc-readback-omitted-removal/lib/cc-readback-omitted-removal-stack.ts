import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/** covers: AWS::IAM::VirtualMFADevice */
export class CcReadbackOmittedRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.ROM_PHASE ?? '1';
    const suffix = process.env.ROM_SUFFIX ?? 'local';

    const user = new iam.CfnUser(this, 'MfaUser', { userName: `cdkd-rom-user-${suffix}` });
    new iam.CfnVirtualMFADevice(this, 'Mfa', {
      virtualMfaDeviceName: `cdkd-rom-mfa-${suffix}`,
      users: [user.ref],
      tags:
        phase === '1'
          ? [{ key: 'cdkd-integ', value: 'issue-8171' }]
          : phase === '3'
            ? [{ key: 'cdkd-integ', value: 'issue-8181' }]
            : undefined,
    });
  }
}
