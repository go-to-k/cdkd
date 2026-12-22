import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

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

    // --image-override covers only `app`, so the run must refuse `sidecar` before the
    // --assume-task-role STS call.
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
