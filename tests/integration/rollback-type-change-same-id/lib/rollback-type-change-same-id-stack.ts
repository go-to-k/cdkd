import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::User
 * covers: AWS::IAM::ManagedPolicy
 * covers: AWS::SSM::Parameter
 */
export class RollbackTypeChangeSameIdStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const fail = process.env.CDKD_TEST_PHASE === 'fail';
    const name = `${this.stackName}-principal`;

    const policy = new iam.ManagedPolicy(this, 'Pol', {
      statements: [new iam.PolicyStatement({ actions: ['sqs:ListQueues'], resources: ['*'] })],
    });
    if (fail) {
      const user = new iam.User(this, 'Principal', { userName: name });
      policy.attachToUser(user);
      // The breaker must be created after the policy moves, so the deploy fails only once it has.
      const breaker = new ssm.CfnParameter(this, 'Breaker', {
        name: `${this.stackName}-breaker`,
        type: 'String',
        value: user.userName,
        allowedPattern: '^[0-9]+$',
      });
      breaker.node.addDependency(policy);
    } else {
      const role = new iam.Role(this, 'Principal', {
        roleName: name,
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      });
      policy.attachToRole(role);
    }
  }
}
