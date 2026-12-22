import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';

export class EcsServiceDefaultDesiredCountStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-default-dc-test',
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
      command: ['sleep', '3600'],
      environment: { PHASE: update ? 'update' : 'base' },
      // Phase 2b's out-of-band Service Connect needs this named port.
      portMappings: [{ containerPort: 80, name: 'web' }],
    });
    const service = new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: 0,
    });
    const namespace = new servicediscovery.HttpNamespace(this, 'Namespace8545', {
      name: 'cdkd-ecs-default-dc-8545',
    });
    service.node.addDependency(namespace);
    new cdk.CfnOutput(this, 'NamespaceArn', { value: namespace.namespaceArn });
    const latticeTargetGroup = new lattice.CfnTargetGroup(this, 'LatticeTargetGroup8545', {
      type: 'IP',
      config: { port: 80, protocol: 'HTTP', vpcIdentifier: vpc.vpcId },
    });
    const latticeRole = new iam.Role(this, 'LatticeInfraRole8545', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonECSInfrastructureRolePolicyForVpcLattice'),
      ],
    });
    service.node.addDependency(latticeTargetGroup, latticeRole);
    new cdk.CfnOutput(this, 'LatticeTargetGroupArn', { value: latticeTargetGroup.attrArn });
    new cdk.CfnOutput(this, 'LatticeRoleArn', { value: latticeRole.roleArn });
    // The ECS service must be deleted first, so its instances deregister before the Cloud Map
    // service is deleted.
    const registry = namespace.createService('Registry8552', {});
    service.node.addDependency(registry);
    new cdk.CfnOutput(this, 'RegistryArn', { value: registry.serviceArn });
  }
}
