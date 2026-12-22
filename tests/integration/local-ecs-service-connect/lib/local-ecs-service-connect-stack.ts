import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

/**
 * `covers: AWS::ECS::Service AWS::ServiceDiscovery::PrivateDnsNamespace
 * AWS::ServiceDiscovery::Service`
 */
export class LocalEcsServiceConnectStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkd-local-ecs-sc-fixture',
    });

    const namespace = new cdk.aws_servicediscovery.CfnPrivateDnsNamespace(this, 'Ns', {
      name: 'cdkd-sc.local',
      // Placeholder: CloudFormation requires `Vpc`, but local emulation never sends it.
      vpc: 'vpc-localfixture',
    });

    // The name must differ from the `orders` ClientAlias: the registry is first-wins per
    // (namespace, name), so a clash silently shadows.
    const ordersDiscovery = new cdk.aws_servicediscovery.CfnService(this, 'OrdersDiscovery', {
      name: 'orders-discovery',
      namespaceId: namespace.attrId,
      // cdkd local ignores DnsConfig, but real AWS requires it for CreateService.
      dnsConfig: {
        namespaceId: namespace.attrId,
        dnsRecords: [{ type: 'A', ttl: 60 }],
        routingPolicy: 'MULTIVALUE',
      },
    });

    const ordersTask = new ecs.CfnTaskDefinition(this, 'OrdersTask', {
      family: 'cdkd-local-ecs-sc-orders',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'orders',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          // The explicit hostPort is deliberate: it tests that a multi-replica service skips the
          // host-port publish.
          portMappings: [
            { name: 'orders-api', containerPort: 80, hostPort: 8081, protocol: 'tcp' },
          ],
          entryPoint: ['/bin/sh', '-c'],
          // busybox nc has no `-q` flag (it fails and nothing listens); it exits on stdin EOF.
          command: [
            "while true; do { echo -e 'HTTP/1.1 200 OK\\r\\nContent-Length: 13\\r\\nConnection: close\\r\\n\\r\\nHELLO_ORDERS\\n'; } | nc -l -p 80; done",
          ],
          memoryReservation: 32,
        },
      ],
    });

    new ecs.CfnService(this, 'OrdersService', {
      cluster: cluster.ref,
      taskDefinition: ordersTask.ref,
      desiredCount: 2,
      launchType: 'EC2',
      serviceConnectConfiguration: {
        enabled: true,
        namespace: 'cdkd-sc.local',
        services: [
          {
            portName: 'orders-api',
            clientAliases: [{ dnsName: 'orders', port: 80 }],
          },
        ],
      },
      serviceRegistries: [
        {
          registryArn: ordersDiscovery.attrArn,
          containerName: 'orders',
          containerPort: 80,
        },
      ],
    });

    const frontendTask = new ecs.CfnTaskDefinition(this, 'FrontendTask', {
      family: 'cdkd-local-ecs-sc-frontend',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'frontend',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          portMappings: [
            { name: 'frontend-api', containerPort: 8080, protocol: 'tcp' },
          ],
          entryPoint: ['/bin/sh', '-c'],
          command: [
            'i=0; while true; do echo "frontend heartbeat $i $(hostname)"; i=$((i+1)); sleep 5; done',
          ],
          memoryReservation: 16,
        },
      ],
    });

    new ecs.CfnService(this, 'FrontendService', {
      cluster: cluster.ref,
      taskDefinition: frontendTask.ref,
      // Two replicas with hostPort omitted is deliberate: it tests the publish skip and
      // first-replica-wins alias resolution.
      desiredCount: 2,
      launchType: 'EC2',
      serviceConnectConfiguration: {
        enabled: true,
        namespace: 'cdkd-sc.local',
        services: [
          {
            portName: 'frontend-api',
          },
        ],
      },
    });
  }
}
