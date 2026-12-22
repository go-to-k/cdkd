import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as batch from 'aws-cdk-lib/aws-batch';

export class BatchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const falseTypeChange = process.env.CDKD_TEST_FARGATE_FALSE_TYPE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'BatchSecurityGroup', {
      vpc,
      description: 'Security group for Batch Fargate compute environment',
      allowAllOutbound: true,
    });

    const executionRole = new iam.Role(this, 'BatchExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromManagedPolicyArn(
          this,
          'EcsTaskExecPolicy',
          'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy'
        ),
      ],
    });

    const computeEnv = new batch.CfnComputeEnvironment(this, 'ComputeEnv', {
      type: 'MANAGED',
      computeResources: {
        type: updating ? 'FARGATE_SPOT' : 'FARGATE',
        maxvCpus: 2,
        subnets: vpc.publicSubnets.map((s) => s.subnetId),
        securityGroupIds: [sg.securityGroupId],
      },
    });

    const fargateKept = new batch.CfnComputeEnvironment(this, 'FargateKeptEnv', {
      type: 'MANAGED',
      replaceComputeEnvironment: false,
      computeResources: {
        type: falseTypeChange ? 'FARGATE_SPOT' : 'FARGATE',
        maxvCpus: 2,
        subnets: vpc.publicSubnets.map((s) => s.subnetId),
        securityGroupIds: [sg.securityGroupId],
      },
    });
    const keptQueue = new batch.CfnJobQueue(this, 'KeptJobQueue', {
      priority: 1,
      computeEnvironmentOrder: [{ order: 1, computeEnvironment: fargateKept.ref }],
    });

    const instanceRole = new iam.Role(this, 'Ec2InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromManagedPolicyArn(
          this,
          'EcsForEc2Policy',
          'arn:aws:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role'
        ),
      ],
    });
    const instanceProfile = new iam.CfnInstanceProfile(this, 'Ec2InstanceProfile', {
      roles: [instanceRole.roleName],
    });
    const ec2Env = new batch.CfnComputeEnvironment(this, 'Ec2ComputeEnv', {
      type: 'MANAGED',
      replaceComputeEnvironment: false,
      computeResources: {
        type: 'EC2',
        allocationStrategy: 'BEST_FIT_PROGRESSIVE',
        minvCpus: 0,
        maxvCpus: 2,
        instanceTypes: updating ? ['m5.large'] : ['optimal'],
        subnets: vpc.publicSubnets.map((s) => s.subnetId),
        securityGroupIds: [sg.securityGroupId],
        instanceRole: instanceProfile.attrArn,
      },
    });

    const bestFitState = process.env.CDKD_TEST_BF_STATE;
    if (bestFitState !== undefined) {
      const bestFit = new batch.CfnComputeEnvironment(this, 'BestFitEnv', {
        type: 'MANAGED',
        state: bestFitState,
        replaceComputeEnvironment: false,
        computeResources: {
          type: 'EC2',
          allocationStrategy: 'BEST_FIT',
          minvCpus: 0,
          maxvCpus: 2,
          instanceTypes: ['m5.large'],
          subnets: vpc.publicSubnets.map((s) => s.subnetId),
          securityGroupIds: [sg.securityGroupId],
          instanceRole: instanceProfile.attrArn,
          updateToLatestImageVersion: true,
        },
      });
      new cdk.CfnOutput(this, 'BestFitEnvironmentArn', { value: bestFit.ref });
    }

    const jobQueue = new batch.CfnJobQueue(this, 'JobQueue', {
      priority: 1,
      computeEnvironmentOrder: [
        {
          order: 1,
          computeEnvironment: computeEnv.ref,
        },
      ],
    });

    const jobDef = new batch.CfnJobDefinition(this, 'JobDef', {
      type: 'container',
      platformCapabilities: ['FARGATE'],
      containerProperties: {
        image: 'public.ecr.aws/amazonlinux/amazonlinux:2023',
        command: ['echo', 'Hello from AWS Batch!'],
        resourceRequirements: [
          { type: 'VCPU', value: '0.25' },
          { type: 'MEMORY', value: '512' },
        ],
        executionRoleArn: executionRole.roleArn,
        networkConfiguration: {
          assignPublicIp: 'ENABLED',
        },
      },
    });

    new cdk.CfnOutput(this, 'ComputeEnvironmentArn', {
      value: computeEnv.attrComputeEnvironmentArn,
      description: 'Batch Compute Environment ARN',
    });

    new cdk.CfnOutput(this, 'Ec2ComputeEnvironmentArn', {
      value: ec2Env.attrComputeEnvironmentArn,
    });

    new cdk.CfnOutput(this, 'FargateKeptEnvironmentArn', {
      value: fargateKept.attrComputeEnvironmentArn,
    });
    new cdk.CfnOutput(this, 'KeptJobQueueArn', { value: keptQueue.attrJobQueueArn });

    new cdk.CfnOutput(this, 'JobQueueArn', {
      value: jobQueue.attrJobQueueArn,
      description: 'Batch Job Queue ARN',
    });

    new cdk.CfnOutput(this, 'JobDefinitionArn', {
      value: jobDef.ref,
      description: 'Batch Job Definition ARN',
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });

    new cdk.CfnOutput(this, 'ExecutionRoleArn', {
      value: executionRole.roleArn,
      description: 'ECS Task Execution Role ARN',
    });
  }
}
