import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';

/**
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::ElasticLoadBalancingV2::Listener
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup
 * covers: AWS::ECS::Service
 * covers: AWS::ECS::TaskDefinition
 * covers: AWS::ECS::Cluster
 */
export class LocalStartAlbStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpcId = 'vpc-cdkd-local-start-alb-fixture';
    const subnetIds = ['subnet-cdkd-local-fixture-a', 'subnet-cdkd-local-fixture-b'];

    const alb = new elbv2.CfnLoadBalancer(this, 'Alb', {
      name: 'cdkd-local-start-alb-fixture',
      type: 'application',
      scheme: 'internet-facing',
      subnets: subnetIds,
    });

    const targetGroup = new elbv2.CfnTargetGroup(this, 'TargetGroup', {
      name: 'cdkd-local-start-alb-tg',
      port: 80,
      protocol: 'HTTP',
      targetType: 'ip',
      vpcId,
      healthCheckPath: '/',
      healthCheckProtocol: 'HTTP',
    });

    new elbv2.CfnListener(this, 'Listener', {
      loadBalancerArn: alb.ref,
      port: 80,
      protocol: 'HTTP',
      defaultActions: [
        {
          type: 'forward',
          targetGroupArn: targetGroup.ref,
        },
      ],
    });

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkd-local-start-alb-fixture',
    });

    const taskDef = new ecs.CfnTaskDefinition(this, 'WebTask', {
      family: 'cdkd-local-start-alb-web',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'web',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          entryPoint: ['/bin/sh', '-c'],
          command: [
            'mkdir -p /tmp/www && ' +
              'echo "OK from cdkd-local-start-alb-fixture" > /tmp/www/index.html && ' +
              'busybox httpd -f -p 80 -h /tmp/www',
          ],
          portMappings: [{ containerPort: 80, hostPort: 0, protocol: 'tcp' }],
          memoryReservation: 16,
        },
      ],
    });

    new ecs.CfnService(this, 'WebService', {
      serviceName: 'cdkd-local-start-alb-fixture-web',
      cluster: cluster.ref,
      taskDefinition: taskDef.ref,
      desiredCount: 1,
      launchType: 'EC2',
      loadBalancers: [
        {
          containerName: 'web',
          containerPort: 80,
          targetGroupArn: targetGroup.ref,
        },
      ],
    });
  }
}
