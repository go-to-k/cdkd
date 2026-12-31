import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 * covers: AWS::IAM::InstanceProfile
 * covers: AWS::Lambda::Function
 * covers: AWS::SSM::Parameter
 * covers: AWS::S3::Bucket
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 * covers: AWS::SQS::Queue
 */
export class RollbackDeferredOldGoneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const holdPhase = process.env.HOLD_PHASE;
    if (holdPhase !== undefined) {
      this.holdArm(holdPhase === 'fail');
      return;
    }
    const stalePhase = process.env.STALE_PHASE;
    if (stalePhase !== undefined) {
      this.staleArm(stalePhase);
      return;
    }
    const livePhase = process.env.LIVE_PHASE;
    if (livePhase !== undefined) {
      this.liveArm(livePhase);
      return;
    }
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
   * #9741: LiveRole (no name: cdkd generates it) is created in one failed deploy, then replaced
   * create-first in a second; verify.sh deletes the first copy, so the rollback's reversal
   * re-creates it and journals the RoleId its create returned.
   */
  private liveArm(phase: string): void {
    new ssm.CfnParameter(this, 'LiveAnchor', {
      name: `${this.stackName}-live-anchor`,
      type: 'String',
      value: 'anchor',
    });
    if (phase === 'none') return;
    const role = new iam.CfnRole(this, 'LiveRole', {
      path: phase === 'replace' ? '/cdkd-9741/' : '/',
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
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const breaker = new ssm.CfnParameter(this, 'LiveBreaker', {
      name: `${this.stackName}-live-breaker`,
      type: 'String',
      value: 'not-a-number',
      allowedPattern: '^[0-9]+$',
    });
    breaker.node.addDependency(role);
  }

  /**
   * #9401: the failed deploy replaces HoldRole deleting it first, moves HoldReader onto the new
   * role, and creates HoldBucket, which names it too. verify.sh fills the bucket, so the rollback
   * cannot delete it and refuses HoldRole's reversal; HoldReader's previous value names the old
   * role, which is gone, so it must stay.
   */
  private holdArm(fail: boolean): void {
    const holdRole = new iam.CfnRole(this, 'HoldRole', {
      roleName: `${this.stackName}-hold-role`,
      path: fail ? '/cdkd-9401/' : '/',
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
    holdRole.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const holdReader = new ssm.CfnParameter(this, 'HoldReader', {
      name: `${this.stackName}-hold-reader`,
      type: 'String',
      value: holdRole.attrArn,
    });
    if (fail) {
      const bucket = new s3.CfnBucket(this, 'HoldBucket', {
        bucketName: `cdkd-rdog-hold-${this.account}-${this.region}`,
        tags: [{ key: 'role', value: holdRole.attrArn }],
      });
      bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      const breaker = new ssm.CfnParameter(this, 'HoldBreaker', {
        name: `${this.stackName}-hold-breaker`,
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      breaker.node.addDependency(holdReader, bucket);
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

  /**
   * #9435: `inplace` sets StaleSub's RawMessageDelivery in place and fails; `replace` adds a
   * FilterPolicy with its scope, which the provider applies by re-creating the subscription
   * delete-first under a new ARN, creates StaleReader naming that ARN and renames StaleListed to name StaleReader, and
   * fails. The rollback keeps StaleReader for the listed copy and so holds StaleSub's new copy; the
   * older segment's in-place op must then leave that copy recorded.
   */
  /**
   * #9446 adds `nosub` (no StaleSub), `create` (StaleSub created with one policy), `filter` (another
   * policy and scope: re-created delete-first) and `back` (the first policy and scope again,
   * re-created delete-first, with `replace`'s reader and rename): the newest copy then holds the
   * very properties the oldest segment's CREATE recorded. `tcreate` creates HeldTable under a fixed
   * name; `tupdate` tags it (an in-place UPDATE); `tsame` changes its key, which `--replace`
   * re-creates delete-first under the same name, with a reader and rename as in `replace`: the held
   * copy then has the older CREATE's and in-place UPDATE's id.
   */
  private staleArm(phase: string): void {
    const back = phase === 'back';
    const tsame = phase === 'tsame';
    const tupdate = phase === 'tupdate';
    const replace = phase === 'replace' || back || tsame;
    const topic = new sns.CfnTopic(this, 'StaleTopic', { topicName: `${this.stackName}-stale` });
    const queue = new sqs.CfnQueue(this, 'StaleQueue', { queueName: `${this.stackName}-stale` });
    const created = phase === 'create' || back;
    const sub =
      phase === 'nosub' || phase === 'tcreate' || tupdate || tsame
        ? undefined
        : new sns.CfnSubscription(this, 'StaleSub', {
            topicArn: topic.ref,
            protocol: 'sqs',
            endpoint: queue.attrArn,
            rawMessageDelivery: phase === 'inplace' || phase === 'replace',
            // A policy and its scope changed together: the provider re-creates (attribute-plan.ts).
            ...(phase === 'replace' && {
              filterPolicy: { kind: ['9435'] },
              filterPolicyScope: 'MessageBody',
            }),
            ...(created && { filterPolicy: { kind: ['9446'] }, filterPolicyScope: 'MessageAttributes' }),
            ...(phase === 'filter' && {
              filterPolicy: { kind: ['9446-body'] },
              filterPolicyScope: 'MessageBody',
            }),
          });
    const table =
      phase === 'tcreate' || tupdate || tsame
        ? new dynamodb.CfnTable(this, 'HeldTable', {
            tableName: `${this.stackName}-held`,
            billingMode: 'PAY_PER_REQUEST',
            ...(tupdate && { tags: [{ key: 'phase', value: 'tupdate' }] }),
            keySchema: [{ attributeName: tsame ? 'b' : 'a', keyType: 'HASH' }],
            attributeDefinitions: [{ attributeName: tsame ? 'b' : 'a', attributeType: 'S' }],
          })
        : undefined;
    table?.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const reader = replace
      ? new ssm.CfnParameter(this, 'StaleReader', {
          name: `${this.stackName}-stale-reader`,
          type: 'String',
          value: tsame ? table!.ref : sub!.ref,
        })
      : undefined;
    const listed = new s3.CfnBucket(this, 'StaleListed', {
      bucketName: `cdkd-rdog-stale-${replace ? 'b' : 'a'}-${this.account}-${this.region}`,
      ...(reader !== undefined && { tags: [{ key: 'reader', value: reader.ref }] }),
    });
    listed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (phase !== 'base' && phase !== 'nosub') {
      const breaker = new ssm.CfnParameter(this, 'StaleBreaker', {
        name: `${this.stackName}-stale-breaker`,
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      breaker.node.addDependency(replace ? listed : (table ?? sub!));
    }
  }
}
