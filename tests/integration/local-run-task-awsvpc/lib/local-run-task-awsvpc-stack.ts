import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

export class LocalRunTaskAwsvpcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const taskDef = new ecs.TaskDefinition(this, 'AwsvpcTask', {
      compatibility: ecs.Compatibility.EC2,
      // verify.sh filters `docker ps` by the container name derived from this family.
      family: 'cdkd-local-run-task-awsvpc',
      networkMode: ecs.NetworkMode.AWS_VPC,
    });

    taskDef.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:1.36'),
      essential: true,
      entryPoint: ['/bin/sh', '-c'],
      // busybox nc exits on EOF and has no `-q`, hence the loop.
      command: [
        "while true; do { echo -e 'HTTP/1.1 200 OK\\r\\nContent-Length: 13\\r\\nConnection: close\\r\\n\\r\\nHELLO_AWSVPC\\n'; } | nc -l -p 18080; done",
      ],
      portMappings: [{ containerPort: 18080, protocol: ecs.Protocol.TCP }],
      memoryReservationMiB: 32,
    });
  }
}
