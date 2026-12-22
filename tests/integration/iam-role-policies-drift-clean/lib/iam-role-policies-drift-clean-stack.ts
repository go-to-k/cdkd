import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';

export class IamRolePoliciesDriftCleanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: 'cdkd-iam-drift-clean-test-queue',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: 'cdkd-iam-drift-clean-test-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200, body: "ok" });'
      ),
    });
    queue.grantSendMessages(fn);

    const handoff = process.env.CDKD_TEST_HANDOFF === 'true';
    const handoffFail = handoff && process.env.CDKD_TEST_HANDOFF_FAIL === 'true';
    const doc = (action: string): iam.PolicyDocument =>
      new iam.PolicyDocument({
        statements: [new iam.PolicyStatement({ actions: [action], resources: [queue.queueArn] })],
      });
    const caseRenamed = process.env.CDKD_TEST_CASE_RENAME === 'true';
    const role = new iam.Role(this, 'WorkerRole', {
      roleName: 'cdkd-iam-drift-clean-test-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        [caseRenamed ? 'declaredinline' : 'DeclaredInline']: doc(
          caseRenamed ? 'sqs:ChangeMessageVisibility' : 'sqs:GetQueueAttributes'
        ),
        // ToRolePolicy names the role by Ref, so the role puts this name before that policy's
        // rename removes it.
        ...(handoff ? { 'cdkd-iam-drift-clean-to-role': doc('sqs:ReceiveMessage') } : {}),
      },
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [queue.queueArn],
      })
    );

    const renamed = process.env.CDKD_TEST_RENAME === 'true';
    new iam.CfnPolicy(this, 'RenamedPolicy', {
      policyName: renamed
        ? caseRenamed
          ? 'cdkd-iam-drift-clean-RENAMED-new'
          : 'cdkd-iam-drift-clean-renamed-new'
        : 'cdkd-iam-drift-clean-renamed-old',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: caseRenamed ? 'sqs:ListQueueTags' : 'sqs:GetQueueUrl',
            Resource: queue.queueArn,
          },
        ],
      },
      roles: [role.roleName],
    });

    const inlinePolicy = (id: string, policyName: string, action: string): iam.CfnPolicy =>
      new iam.CfnPolicy(this, id, {
        policyName,
        policyDocument: doc(action),
        roles: [role.roleName],
      });
    const swapA = inlinePolicy(
      'SwapA',
      handoff ? 'cdkd-iam-drift-clean-swap-y' : 'cdkd-iam-drift-clean-swap-x',
      'sqs:ListQueueTags'
    );
    const swapB = inlinePolicy(
      'SwapB',
      handoff ? 'cdkd-iam-drift-clean-swap-x' : 'cdkd-iam-drift-clean-swap-y',
      'sqs:ListDeadLetterSourceQueues'
    );
    swapB.addDependency(swapA);
    const handoffPolicy = handoff
      ? inlinePolicy('HandoffNew', 'cdkd-iam-drift-clean-handoff', 'sqs:DeleteMessage')
      : inlinePolicy('HandoffOld', 'cdkd-iam-drift-clean-handoff', 'sqs:ChangeMessageVisibility');
    // No dependency between these on purpose: cdkd must order them itself.
    const unorderedSwapA = inlinePolicy(
      'UnorderedSwapA',
      handoff ? 'cdkd-iam-drift-clean-unordered-y' : 'cdkd-iam-drift-clean-unordered-x',
      'sqs:TagQueue'
    );
    const unorderedSwapB = inlinePolicy(
      'UnorderedSwapB',
      handoff ? 'cdkd-iam-drift-clean-unordered-x' : 'cdkd-iam-drift-clean-unordered-y',
      'sqs:UntagQueue'
    );
    const unorderedRenamed = inlinePolicy(
      'UnorderedRenamed',
      handoff ? 'cdkd-iam-drift-clean-unordered-moved' : 'cdkd-iam-drift-clean-unordered-handoff',
      'sqs:SetQueueAttributes'
    );
    const unorderedNew = handoff
      ? inlinePolicy('UnorderedNew', 'cdkd-iam-drift-clean-unordered-handoff', 'sqs:StartMessageMoveTask')
      : undefined;
    const toRole = inlinePolicy(
      'ToRolePolicy',
      handoff ? 'cdkd-iam-drift-clean-to-role-moved' : 'cdkd-iam-drift-clean-to-role',
      'sqs:PurgeQueue'
    );
    // MixedRole declares its own inline policy so that `cdkd drift` compares its `Policies`.
    const mixedSwap = handoff;
    const mixedRole = new iam.Role(this, 'MixedRole', {
      roleName: 'cdkd-iam-drift-clean-mixed-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: { MixedDeclared: doc('sqs:GetQueueUrl') },
    });
    const mixedPolicy = new iam.CfnPolicy(this, 'MixedPolicy', {
      policyName: mixedSwap ? 'cdkd-iam-drift-clean-mixed-y' : 'cdkd-iam-drift-clean-mixed-x',
      policyDocument: doc('sqs:ListMessageMoveTasks'),
      roles: [mixedRole.roleName],
    });
    const mixedRolePolicy = new iam.CfnRolePolicy(this, 'MixedRolePolicy', {
      policyName: mixedSwap ? 'cdkd-iam-drift-clean-mixed-x' : 'cdkd-iam-drift-clean-mixed-y',
      policyDocument: doc('sqs:CancelMessageMoveTask'),
      roleName: mixedRole.roleName,
    });

    new iam.CfnPolicy(this, 'SharedPolicy', {
      policyName: 'cdkd-iam-drift-clean-shared',
      policyDocument: doc('sqs:ListQueues'),
      roles: [role.roleName, mixedRole.roleName],
    });

    new iam.CfnManagedPolicy(this, 'SharedManaged', {
      managedPolicyName: 'cdkd-iam-drift-clean-shared-managed',
      policyDocument: doc('sqs:GetQueueAttributes'),
      roles: [mixedRole.roleName],
    });

    // MessageRetentionPeriod is out of range on purpose: it fails the deploy after the hand-off
    // resources complete.
    if (handoffFail) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'cdkd-iam-drift-clean-test-failing-queue',
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(swapB);
      failing.addDependency(toRole);
      failing.addDependency(handoffPolicy);
      failing.addDependency(unorderedSwapA);
      failing.addDependency(unorderedSwapB);
      failing.addDependency(unorderedRenamed);
      if (unorderedNew) failing.addDependency(unorderedNew);
      failing.addDependency(mixedPolicy);
      failing.addDependency(mixedRolePolicy);
      failing.addDependency(role.node.defaultChild as cdk.CfnResource);
    }

    new cdk.CfnOutput(this, 'FnName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'WorkerRoleName', { value: role.roleName });
  }
}
