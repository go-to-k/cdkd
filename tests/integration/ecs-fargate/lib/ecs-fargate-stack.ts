import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

export class EcsFargateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: `cdkd-ecs-fargate-test`,
      defaultCloudMapNamespace: {
        name: 'cdkd-test.local',
        // Without useForServiceConnect, CDK leaves the Cluster's ServiceConnectDefaults unset.
        useForServiceConnect: true,
      },
    });

    const secondNamespace = new servicediscovery.HttpNamespace(this, 'SecondNamespace7132', {
      name: 'cdkd-ecs-fargate-7132',
    });
    if (process.env.CDKD_TEST_SC_7132 === 'true') {
      (cluster.node.defaultChild as ecs.CfnCluster).addPropertyOverride(
        'ServiceConnectDefaults.Namespace',
        secondNamespace.namespaceArn
      );
    }
    new cdk.CfnOutput(this, 'SecondNamespaceArn', {
      value: secondNamespace.namespaceArn,
      description: 'The namespace Phase 1b2 moves the cluster default to (go-to-k/cdkd#7132)',
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      memoryLimitMiB: 512,
      cpu: 256,
    });

    const cfnTaskDef = taskDefinition.node.defaultChild as ecs.CfnTaskDefinition;
    cfnTaskDef.enableFaultInjection = true;

    // Explicit LogGroup: awsLogs()'s default one is RETAINed and orphaned on destroy.
    const containerLogGroup = new logs.LogGroup(this, 'AppContainerLogGroup', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      retention: logs.RetentionDays.ONE_DAY,
    });

    const container = taskDefinition.addContainer('AppContainer', {
      image: ecs.ContainerImage.fromRegistry(
        'public.ecr.aws/amazonlinux/amazonlinux:latest'
      ),
      memoryLimitMiB: 512,
      logging: ecs.LogDrivers.awsLogs({
        logGroup: containerLogGroup,
        streamPrefix: 'cdkd-ecs-fargate',
      }),
      command:
        process.env.CDKD_TEST_UPDATE === 'true' ? ['echo', 'hello-updated'] : ['echo', 'hello'],
      portMappings: [
        {
          containerPort: 80,
          name: 'http',
        },
      ],
    });

    // Added by override so ContainerPortRange is synthesized even if the installed L2 PortMapping
    // lacks it.
    cfnTaskDef.addPropertyOverride('ContainerDefinitions.0.PortMappings.1', {
      ContainerPortRange: '8080-8090',
      Protocol: 'tcp',
    });

    const ebsVolume = new ecs.ServiceManagedVolume(this, 'EbsVolume', {
      name: 'ebs-data',
      managedEBSVolume: {
        size: cdk.Size.gibibytes(1),
        volumeType: ec2.EbsDeviceVolumeType.GP3,
        fileSystemType: ecs.FileSystemType.XFS,
      },
    });
    ebsVolume.mountIn(container, {
      containerPath: '/ebs-data',
      readOnly: false,
    });
    taskDefinition.addVolume(ebsVolume);

    const fileSystem = new efs.FileSystem(this, 'EfsFileSystem', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const accessPoint = new efs.AccessPoint(this, 'EfsAccessPoint', {
      fileSystem,
      path: '/data',
      createAcl: { ownerGid: '1000', ownerUid: '1000', permissions: '755' },
      posixUser: { gid: '1000', uid: '1000' },
    });
    taskDefinition.addVolume({
      name: 'efs-data',
      efsVolumeConfiguration: {
        fileSystemId: fileSystem.fileSystemId,
        rootDirectory: '/',
        transitEncryption: 'ENABLED',
        authorizationConfig: {
          accessPointId: accessPoint.accessPointId,
          iam: 'ENABLED',
        },
      },
    });

    const service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PUBLIC,
      },
      serviceConnectConfiguration: {
        services: [
          {
            portMappingName: 'http',
          },
        ],
      },
    });
    // Service Connect names the namespace without a Ref; without this dependency the Service
    // create races it.
    if (cluster.defaultCloudMapNamespace) {
      service.node.addDependency(cluster.defaultCloudMapNamespace);
    }
    service.addVolume(ebsVolume);

    (service.node.defaultChild as ecs.CfnService).addPropertyOverride('Monitoring', {
      MetricConfigurations: [{ MetricNames: ['CPUUtilization'], ResolutionSeconds: 20 }],
    });

    const scalableTarget = service.autoScaleTaskCount({
      minCapacity: 0,
      maxCapacity: 2,
    });
    scalableTarget.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 70,
    });

    new cdk.CfnOutput(this, 'ClusterArn', {
      value: cluster.clusterArn,
      description: 'ECS Cluster ARN',
    });

    new cdk.CfnOutput(this, 'ClusterName', {
      value: cluster.clusterName,
      description: 'ECS Cluster name',
    });

    new cdk.CfnOutput(this, 'ServiceName', {
      value: service.serviceName,
      description: 'ECS Fargate Service name',
    });

    new cdk.CfnOutput(this, 'TaskDefinitionArn', {
      value: taskDefinition.taskDefinitionArn,
      description: 'Fargate Task Definition ARN',
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });

    new cdk.CfnOutput(this, 'AutoScalingMinCapacity', {
      value: '1',
      description: 'Auto Scaling min capacity',
    });

    new cdk.CfnOutput(this, 'AutoScalingMaxCapacity', {
      value: '3',
      description: 'Auto Scaling max capacity',
    });
  }
}
