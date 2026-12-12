import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cfn from 'aws-cdk-lib/aws-cloudformation';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * go-to-k/cdkd#8172: Cloud Control types whose DELETE handler reads the
 * previous resource model, which `DeleteResource` never sends.
 *
 * - A hook type configuration: its handler builds the disabling
 *   `SetTypeConfiguration` from the model's `Configuration` and failed
 *   `Cannot invoke "String.length()" ... is null` through Cloud Control.
 *   CloudFormation's delete keeps the configuration with the hook switched
 *   off (`HookInvocationStatus: DISABLED`).
 * - A virtual MFA device assigned to a user: its handler deactivates the
 *   device for the model's `Users` before deleting it and failed `MFA
 *   VirtualDevice in use. Must deactivate first (409)` through Cloud Control.
 *
 * The hook is the AWS-published Guard hook, activated under a fixture alias by
 * verify.sh before the first deploy (the stack's own TypeActivation create was
 * flaky, go-to-k/cdkd#8179, and is not under test here), ENABLED but filtered
 * to a stack name that never exists, so it is never invoked.
 * `CDKD_TEST_UPDATE=true` removes the configuration and the device while
 * keeping the user (the delete through a deploy).
 *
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
      // The alias verify.sh activates, as its type ARN.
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
