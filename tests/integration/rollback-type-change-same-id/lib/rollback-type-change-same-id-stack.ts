import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Integ fixture for issue #8674: a replacement that changes the resource's
 * type and keeps its physical id. `Principal` is an IAM role, then (with
 * `CDKD_TEST_PHASE=fail`) a user of the same name under the same construct
 * id: the same logical id, a type change, a create-first replacement whose
 * old copy's delete is deferred. The managed policy moves from the role to
 * the user, and `Breaker`, an SSM parameter whose value does not match its
 * own `AllowedPattern`, fails the deploy after them.
 *
 * Before the fix the rollback told the two copies apart by physical id
 * alone: with the old role deleted out of band it reverted the policy onto a
 * role that did not exist yet, and once ordered it kept the user because the
 * restored role "held" its name.
 *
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
      // Created after the policy moved, so the deploy fails once it did.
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
