import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 * covers: AWS::IAM::InstanceProfile
 * covers: AWS::Lambda::Function
 * covers: AWS::SSM::Parameter
 * covers: AWS::S3::Bucket
 */
export class RollbackDeferredOldGoneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const listedPhase = process.env.LISTED_PHASE;
    if (listedPhase !== undefined) {
      this.listedArm(listedPhase);
      return;
    }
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

  /**
   * #9390: the failed deploy renames Listed and creates Reader, which the new bucket's tag names.
   * Listed's new copy is kept listed when its delete fails (verify.sh fills it), so the rollback
   * must keep Reader. `older` (#9400) is an earlier failed deploy that only replaces ReadRole, so
   * the ReadRole reversal and Reader land in different journal segments.
   */
  private listedArm(phase: string): void {
    const fail = phase === 'fail';
    const suffix = fail ? 'b' : 'a';
    // A custom-named role whose create-only Path changes, so `--replace` deletes it first; Reader
    // names its ARN, so the rollback must not reverse it while it keeps Reader.
    const readRole = new iam.CfnRole(this, 'ReadRole', {
      roleName: `${this.stackName}-read-role`,
      path: phase === 'base' ? '/' : '/cdkd-9393/',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    readRole.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const reader = fail
      ? new ssm.CfnParameter(this, 'Reader', {
          name: `${this.stackName}-reader`,
          type: 'String',
          value: readRole.attrArn,
        })
      : undefined;
    const listed = new s3.CfnBucket(this, 'Listed', {
      bucketName: `cdkd-rdog-listed-${suffix}-${this.account}-${this.region}`,
      ...(reader !== undefined && { tags: [{ key: 'reader', value: reader.ref }] }),
    });
    listed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (phase !== 'base') {
      const breaker = new ssm.CfnParameter(this, 'ListedBreaker', {
        name: `${this.stackName}-listed-breaker`,
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      breaker.node.addDependency(listed, readRole);
    }
  }
}
