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
        TABLE_NAME: table.tableName,
        TABLE_ARN: table.tableArn,
        STATIC_VALUE: 'always-the-same',
      },
      timeout: cdk.Duration.seconds(10),
      // HOST architecture: the local container's `--platform` is pinned to it.
      architecture:
        process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64,
    });

    // No CloudWatch role: it is an account-wide setting the teardown would have to undo.
    const api = new apigw.RestApi(this, 'EchoApi', { cloudWatchRole: false });
    api.root.addResource('echo').addMethod('GET', new apigw.LambdaIntegration(handler));

    // Must stay permissionless: passed as --role-arn to prove --from-cfn-stack reads the stack as
    // the caller.
    const noPermissionRole = new iam.Role(this, 'NoPermissionRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'cdkd integ local-invoke-from-cfn-stack: a --role-arn with no permissions',
    });
    new cdk.CfnOutput(this, 'NoPermissionRoleArn', { value: noPermissionRole.roleArn });

    // AgentCore Runtime accepts only ARM64 images, so this stays ARM64 on any host.
    const agent = new Runtime(this, 'EchoAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '..', 'agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      environmentVariables: { TABLE_ARN: table.tableArn },
    });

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

    // Nothing is pushed to this repository: the test asserts on the URI cdkd tries to run, not on
    // the run.
    const repo = new ecr.Repository(this, 'EcrRepo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    const repoUri = (repo.node.defaultChild as ecr.CfnRepository).attrRepositoryUri;
    // Fargate refuses an ECR image without an execution role, and `fromRegistry` over a GetAtt URI
    // adds none.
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
