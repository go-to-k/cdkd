import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { Runtime, AgentRuntimeArtifact } from 'aws-cdk-lib/aws-bedrockagentcore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Fixture stack for `cdkd local invoke --from-cfn-stack` (issue #606).
 *
 * One Lambda + one DynamoDB table. The Lambda's env has `TABLE_NAME`
 * set to `Ref: MyTable` (an intrinsic). Without `--from-cfn-stack` the
 * local invoke would drop it (same warn-and-drop semantics as the
 * `local-invoke-from-state` fixture). With `--from-cfn-stack`, after
 * the CDK app is deployed via the upstream `cdk deploy` (NOT cdkd),
 * the deployed table name is read from CloudFormation via
 * `DescribeStackResources` and substituted, so the Lambda echoes the
 * literal physical table name back.
 *
 * Issue #8377: `TABLE_ARN` is an `Fn::GetAtt`, which a CloudFormation
 * resource listing does not carry. `local invoke` and `local start-api`
 * (through `EchoApi`) read it back from the deployed function's own
 * `Environment.Variables`.
 *
 * Issue #8382: `EchoAgent` is an AgentCore Runtime whose `RoleArn` is an
 * `Fn::GetAtt` on its auto-created role; a bare `--assume-role` reads it back
 * from the deployed runtime (`GetAgentRuntime`), and the Lambda's from the
 * deployed function (`GetFunctionConfiguration`).
 *
 * Issue #8431: `EchoAgent`'s `TABLE_ARN` and `EchoTask`'s container
 * `TABLE_ARN` are the same `Fn::GetAtt`, which neither command can take from a
 * deployed function's configuration: `local invoke-agentcore` and
 * `local run-task` read it back from the deployed table through Cloud Control.
 *
 * Table carries `removalPolicy: DESTROY` so the integ teardown is
 * fully self-contained on `cdk destroy`.
 */
export class LocalInvokeFromCfnStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'MyTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const handler = new lambda.Function(this, 'EchoTableHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: {
        // The whole point of the integ: this is an intrinsic-valued env
        // var. Without --from-cfn-stack it would be dropped (warn-and-drop).
        // With --from-cfn-stack, the deployed table name flows through.
        TABLE_NAME: table.tableName,
        // Issue #8377: an `Fn::GetAtt`, filled from the deployed function's
        // configuration rather than the stack's resource listing.
        TABLE_ARN: table.tableArn,
        // A literal env var to confirm --from-cfn-stack doesn't break
        // normal-case behavior on its way through.
        STATIC_VALUE: 'always-the-same',
      },
      timeout: cdk.Duration.seconds(10),
      // The HOST architecture: the local container runs under `--platform`
      // pinned to it (.claude/rules/testing.md).
      architecture:
        process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64,
    });

    // Issue #8377: the same handler behind GET /echo, for the
    // `local start-api --from-cfn-stack` arm. No CloudWatch role: it is an
    // account-wide setting the teardown would have to undo.
    const api = new apigw.RestApi(this, 'EchoApi', { cloudWatchRole: false });
    api.root.addResource('echo').addMethod('GET', new apigw.LambdaIntegration(handler));

    // Issue #3240: a role with NO permissions, assumable from this account,
    // passed as `--role-arn`. `--from-cfn-stack` must read the stack with the
    // CALLER's credentials, so the deployed table name still resolves; before
    // the fix the read ran as this role and failed with AccessDenied. The name
    // is CloudFormation-generated (unique per stack) and the role is deleted
    // with the stack (IAM roles default to DESTROY).
    const noPermissionRole = new iam.Role(this, 'NoPermissionRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'cdkd integ local-invoke-from-cfn-stack: a --role-arn with no permissions',
    });
    new cdk.CfnOutput(this, 'NoPermissionRoleArn', { value: noPermissionRole.roleArn });

    // Issue #8382: AgentCore Runtime accepts only ARM64 images, so this one
    // stays ARM64 on any host (an x86 host builds it through buildx / QEMU).
    const agent = new Runtime(this, 'EchoAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '..', 'agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      // Issue #8431: read back from the deployed table (Cloud Control).
      environmentVariables: { TABLE_ARN: table.tableArn },
    });

    // Issue #8431: a task definition only (no cluster or service), for the
    // `local run-task --from-cfn-stack` arm; its container prints the
    // `Fn::GetAtt` it was given.
    const task = new ecs.FargateTaskDefinition(this, 'EchoTask', {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture:
          process.arch === 'arm64' ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    task.addContainer('Main', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:1.36'),
      command: ['sh', '-c', 'echo ECHO_TASK TABLE_ARN=$TABLE_ARN'],
      environment: { TABLE_ARN: table.tableArn },
    });
    new cdk.CfnOutput(this, 'EchoTaskRoleArn', { value: task.taskRole.roleArn });

    // PR #8440: a same-stack ECR repository whose image URI the task names
    // through `Fn::GetAtt [Repo, RepositoryUri]`. A `--from-cfn-stack` state
    // record carries no attributes, so `local run-task` builds the URI from
    // the repository's physical id, the account and the region. Nothing is
    // pushed: the arm asserts on the URI cdkd tries to run, not on the run.
    const repo = new ecr.Repository(this, 'EcrRepo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    const repoUri = (repo.node.defaultChild as ecr.CfnRepository).attrRepositoryUri;
    // Fargate refuses an ECR image without an execution role. `fromRegistry`
    // over a GetAtt URI adds none, so the role is explicit; the image stays
    // the `Fn::GetAtt RepositoryUri` shape this arm exercises.
    const ecrExecutionRole = new iam.Role(this, 'EcrTaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    repo.grantPull(ecrExecutionRole);
    const ecrTask = new ecs.FargateTaskDefinition(this, 'EcrTask', {
      cpu: 256,
      memoryLimitMiB: 512,
      executionRole: ecrExecutionRole,
    });
    ecrTask.addContainer('Main', {
      image: ecs.ContainerImage.fromRegistry(repoUri),
      command: ['sh', '-c', 'echo ECR_TASK'],
    });
    new cdk.CfnOutput(this, 'EcrTaskRoleArn', { value: ecrTask.taskRole.roleArn });
    new cdk.CfnOutput(this, 'EcrTaskExecutionRoleArn', { value: ecrExecutionRole.roleArn });
    new cdk.CfnOutput(this, 'AgentRoleArn', { value: agent.role.roleArn });
    new cdk.CfnOutput(this, 'HandlerRoleArn', { value: handler.role!.roleArn });
  }
}
