import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

/**
 * Fixture stack for `cdkd local run-task` integ test.
 *
 * Single task definition with one nginx container exposing port 80 → 18080
 * on the host. The verify script curls the host port and asserts a 200.
 *
 * No AWS deploy required — the integ runs against the synthesized cdk.out
 * only.
 */
export class LocalRunTaskStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const taskDef = new ecs.TaskDefinition(this, 'NginxTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });

    taskDef.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:alpine'),
      essential: true,
      portMappings: [{ containerPort: 80, hostPort: 18080, protocol: ecs.Protocol.TCP }],
      memoryReservationMiB: 64,
    });

    // go-to-k/cdkd#8422 (verify.sh [9/9]): both containers pull from a
    // same-stack repository, which a run without a state source cannot
    // address. `--image-override` covers `app` only, so the run must refuse
    // `sidecar` before the `--assume-task-role` STS call. Never started.
    const repo = new ecr.Repository(this, 'Repo', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const refuseTask = new ecs.TaskDefinition(this, 'RefuseTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    refuseTask.addContainer('app', {
      image: ecs.ContainerImage.fromEcrRepository(repo),
      essential: true,
      memoryReservationMiB: 64,
    });
    refuseTask.addContainer('sidecar', {
      image: ecs.ContainerImage.fromEcrRepository(repo),
      essential: false,
      memoryReservationMiB: 64,
    });
  }
}
