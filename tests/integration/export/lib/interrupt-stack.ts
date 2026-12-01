import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7451: a role and one standalone inline policy, the type the
 * export pre-deletes before phase 2. verify.sh's default variant sends the
 * export a Ctrl-C right after that delete and asserts the role holds the
 * policy once cdkd exits. Fixed names, so verify.sh can read the policy back.
 */
export const INTERRUPT_ROLE_NAME = 'cdkd-integ-export-interrupt-role';
export const INTERRUPT_POLICY_NAME = 'cdkd-integ-export-interrupt-policy';

export class InterruptStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.Role(this, 'Role', {
      roleName: INTERRUPT_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    new iam.Policy(this, 'Policy', {
      policyName: INTERRUPT_POLICY_NAME,
      roles: [role],
      statements: [
        new iam.PolicyStatement({ actions: ['sqs:GetQueueUrl'], resources: ['*'] }),
      ],
    });
  }
}
