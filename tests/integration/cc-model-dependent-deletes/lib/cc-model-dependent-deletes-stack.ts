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
 * The hook is the AWS-published Guard hook, activated under a fixture alias,
 * ENABLED but filtered to a stack name that never exists, so it is never
 * invoked. `CDKD_TEST_UPDATE=true` removes the configuration and the device
 * while keeping the activation and the user (the delete through a deploy).
 *
 * covers: AWS::CloudFormation::TypeActivation
 * covers: AWS::CloudFormation::HookTypeConfig
 * covers: AWS::IAM::VirtualMFADevice
 * covers: AWS::IAM::User
 * covers: AWS::IAM::Role
 */
export const HOOK_ALIAS = 'Cdkd::Integ8172::GuardHook';

export class CcModelDependentDeletesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = process.env.CDKD_TEST_UPDATE === 'true';

    const role = new iam.CfnRole(this, 'HookRole', {
      roleName: `${this.stackName}-hookrole`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: {
              Service: ['hooks.cloudformation.amazonaws.com', 'resources.cloudformation.amazonaws.com'],
            },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    const activation = new cfn.CfnTypeActivation(this, 'HookActivation', {
      publicTypeArn: `arn:${this.partition}:cloudformation:${this.region}::type/hook/aws-hooks/AWS-Hooks-GuardHook`,
      typeNameAlias: HOOK_ALIAS,
      autoUpdate: false,
      executionRoleArn: role.attrArn,
    });
    const user = new iam.CfnUser(this, 'MfaUser', { userName: `${this.stackName}-user` });

    if (removed) return;

    new cfn.CfnHookTypeConfig(this, 'HookConfig', {
      typeArn: activation.attrArn,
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
