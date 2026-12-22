import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 * covers: AWS::IAM::InstanceProfile
 * covers: AWS::Lambda::Function
 * covers: AWS::SSM::Parameter
 */
export class RollbackDeferredOldGoneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const fail = process.env.CDKD_TEST_PHASE === 'fail';
    const suffix = fail ? 'b' : 'a';

    const role = new iam.Role(this, 'Role', {
      roleName: `${this.stackName}-role-${suffix}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    const policy = new iam.Policy(this, 'Inline', {
      statements: [
        new iam.PolicyStatement({
          actions: fail ? ['sqs:ListQueues', 'sqs:GetQueueUrl'] : ['sqs:ListQueues'],
          resources: ['*'],
        }),
      ],
    });
    policy.attachToRole(role);
    const profile = new iam.CfnInstanceProfile(this, 'Profile', { roles: [role.roleName] });
    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ ok: true });'),
      role,
      memorySize: fail ? 256 : 128,
    });
    fn.node.addDependency(policy);

    if (fail) {
      const breaker = new ssm.CfnParameter(this, 'Breaker', {
        name: `${this.stackName}-breaker`,
        type: 'String',
        value: role.roleName,
        allowedPattern: '^[0-9]+$',
      });
      breaker.node.addDependency(fn, profile);
    }
  }
}
