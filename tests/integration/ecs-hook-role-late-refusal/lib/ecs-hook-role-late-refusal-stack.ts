import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * `HOOK_TRUST`: `never` trusts ECS under a condition no request meets, so a
 * new role is refused on every deployment exactly as one that is still
 * propagating; `other-service` does not trust ECS at all.
 *
 * covers: AWS::ECS::Service
 */
export class EcsHookRoleLateRefusalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.HOOK_TRUST ?? 'good';
    const ecsPrincipal = new iam.ServicePrincipal('ecs.amazonaws.com');
    const assumedBy =
      mode === 'never'
        ? ecsPrincipal.withConditions({ StringEquals: { 'aws:SourceAccount': '000000000000' } })
        : mode === 'other-service'
          ? new iam.ServicePrincipal('lambda.amazonaws.com')
          : ecsPrincipal;

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.93.0.0/24' });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', { vpcId: vpc.ref, cidrBlock: '10.93.0.0/26' });

    // No logs permission: Lambda then makes no log group that would outlive the stack.
    const fnRole = new iam.Role(this, 'FnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const fn = new lambda.CfnFunction(this, 'Hook', {
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: fnRole.roleArn,
      code: { zipFile: "exports.handler = async () => ({ hookStatus: 'SUCCEEDED' });" },
    });
    const hookRole = new iam.Role(this, 'HookRole', {
      assumedBy,
      inlinePolicies: {
        invoke: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['lambda:InvokeFunction'],
              resources: [fn.attrArn, `${fn.attrArn}:*`],
            }),
          ],
        }),
      },
    });

    const cluster = new ecs.CfnCluster(this, 'Cluster', { clusterName: `${this.stackName}-c` });
    const task = new ecs.CfnTaskDefinition(this, 'Task', {
      family: `${this.stackName}-t`,
      requiresCompatibilities: ['FARGATE'],
      networkMode: 'awsvpc',
      cpu: '256',
      memory: '512',
      containerDefinitions: [{ name: 'app', image: 'public.ecr.aws/docker/library/busybox:latest' }],
    });
    new ecs.CfnService(this, 'Service', {
      cluster: cluster.ref,
      serviceName: `${this.stackName}-s`,
      taskDefinition: task.ref,
      desiredCount: 0,
      launchType: 'FARGATE',
      networkConfiguration: { awsvpcConfiguration: { subnets: [subnet.ref] } },
      deploymentConfiguration: {
        lifecycleHooks: [
          {
            hookTargetArn: fn.attrArn,
            roleArn: hookRole.roleArn,
            lifecycleStages: ['PRE_SCALE_UP'],
          },
        ],
      },
    });
  }
}
