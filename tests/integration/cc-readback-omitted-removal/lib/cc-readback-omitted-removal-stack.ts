import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Removing a property Cloud Control's read model never returns
 * (go-to-k/cdkd#8171). An `AWS::IAM::VirtualMFADevice`'s read model holds only
 * Path, SerialNumber and VirtualMfaDeviceName, so a `remove /Tags` patch
 * changed nothing: the deploy exited 0 and IAM kept the tag. CloudFormation
 * fails every Tags change of the type, so cdkd's refusal is parity.
 *
 * covers: AWS::IAM::VirtualMFADevice
 *
 * Environment (verify.sh sets each phase inline):
 *   ROM_PHASE   1: the device tagged. 2: Tags removed (refused).
 *   ROM_SUFFIX  a per-run name suffix (IAM names are account-wide).
 */
export class CcReadbackOmittedRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.ROM_PHASE ?? '1';
    const suffix = process.env.ROM_SUFFIX ?? 'local';

    const user = new iam.CfnUser(this, 'MfaUser', { userName: `cdkd-rom-user-${suffix}` });
    new iam.CfnVirtualMFADevice(this, 'Mfa', {
      virtualMfaDeviceName: `cdkd-rom-mfa-${suffix}`,
      users: [user.ref],
      tags: phase === '1' ? [{ key: 'cdkd-integ', value: 'issue-8171' }] : undefined,
    });
  }
}
