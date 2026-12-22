import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cfn from 'aws-cdk-lib/aws-cloudformation';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * The Guard hook is ENABLED but filtered to a stack name that never exists, so it is never
 * invoked.
 * covers: AWS::CloudFormation::HookTypeConfig
 * covers: AWS::IAM::VirtualMFADevice
 * covers: AWS::IAM::User
 */
export const HOOK_ALIAS = 'Cdkd::Integ8172::GuardHook';

export class CcModelDependentDeletesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = process.env.CDKD_TEST_UPDATE === 'true';

    const user = new iam.CfnUser(this, 'MfaUser', { userName: `${this.stackName}-user` });

    if (removed) return;

    new cfn.CfnHookTypeConfig(this, 'HookConfig', {
      // Must match the hook alias verify.sh activates.
      typeArn: `arn:${this.partition}:cloudformation:${this.region}:${this.account}:type/hook/${HOOK_ALIAS.replace(/::/g, '-')}`,
      configuration: JSON.stringify({
        CloudFormationConfiguration: {
          HookConfiguration: {
            HookInvocationStatus: 'ENABLED',
            TargetOperations: ['RESOURCE'],
            StackFilters: {
              FilteringCriteria: 'ALL',
              StackNames: { Include: [`${this.stackName}-never-deployed`] },
            },
            Properties: { ruleLocation: { uri: `s3://${this.stackName.toLowerCase()}-none/rules.guard` } },
            FailureMode: 'WARN',
          },
        },
      }),
    });
    new iam.CfnVirtualMFADevice(this, 'Mfa', {
      virtualMfaDeviceName: `${this.stackName}-mfa`,
      users: [user.ref],
    });
  }
}
