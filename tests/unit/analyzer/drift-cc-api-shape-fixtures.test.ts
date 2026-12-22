import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { stripCcApiAwsManagedFields } from '../../../src/analyzer/cc-api-strip.js';
import { CC_API_FALLBACK_DENY_LIST } from '../../../src/analyzer/drift-cc-api-deny-list.js';

interface ShapeFixture {
  name: string;
  resourceType: string;
  state: Record<string, unknown>;
  awsResponse: Record<string, unknown>;
}

const FIXTURES: ShapeFixture[] = [
  {
    name: 'AWS::EC2::VPCEndpoint — gateway endpoint',
    resourceType: 'AWS::EC2::VPCEndpoint',
    state: {
      VpcId: 'vpc-0123abcd',
      ServiceName: 'com.amazonaws.us-east-1.s3',
      VpcEndpointType: 'Gateway',
      RouteTableIds: ['rtb-1', 'rtb-2'],
    },
    awsResponse: {
      VpcId: 'vpc-0123abcd',
      ServiceName: 'com.amazonaws.us-east-1.s3',
      VpcEndpointType: 'Gateway',
      RouteTableIds: ['rtb-1', 'rtb-2'],
      State: 'available',
      CreationTime: '2024-01-15T10:30:00Z',
      OwnerId: '123456789012',
    },
  },

  {
    name: 'AWS::SageMaker::Endpoint',
    resourceType: 'AWS::SageMaker::Endpoint',
    state: {
      EndpointName: 'my-endpoint',
      EndpointConfigName: 'my-endpoint-config',
    },
    awsResponse: {
      EndpointName: 'my-endpoint',
      EndpointConfigName: 'my-endpoint-config',
      EndpointStatus: 'InService',
      CreationTime: '2024-01-01T00:00:00Z',
      LastModifiedTime: '2024-06-01T00:00:00Z',
    },
  },

  {
    name: 'AWS::Backup::BackupVault',
    resourceType: 'AWS::Backup::BackupVault',
    state: {
      BackupVaultName: 'daily-backups',
      BackupVaultTags: { env: 'prod' },
    },
    awsResponse: {
      BackupVaultName: 'daily-backups',
      BackupVaultTags: { env: 'prod' },
      CreationDate: '2024-01-01T00:00:00Z',
      CreatedBy: 'arn:aws:iam::123456789012:user/admin',
    },
  },

  {
    name: 'AWS::SecurityHub::Hub',
    resourceType: 'AWS::SecurityHub::Hub',
    state: {
      AutoEnableControls: true,
      EnableDefaultStandards: false,
    },
    awsResponse: {
      AutoEnableControls: true,
      EnableDefaultStandards: false,
      SubscribedAt: '2024-01-01T00:00:00Z',
    },
  },

  {
    name: 'AWS::EC2::SecurityGroup',
    resourceType: 'AWS::EC2::SecurityGroup',
    state: {
      GroupName: 'web-sg',
      GroupDescription: 'Allow HTTP/HTTPS',
      VpcId: 'vpc-0123abcd',
      SecurityGroupIngress: [
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
        { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' },
      ],
    },
    awsResponse: {
      GroupName: 'web-sg',
      GroupDescription: 'Allow HTTP/HTTPS',
      VpcId: 'vpc-0123abcd',
      SecurityGroupIngress: [
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
        { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' },
      ],
      OwnerId: '123456789012',
    },
  },

  {
    name: 'AWS::CloudWatch::Dashboard',
    resourceType: 'AWS::CloudWatch::Dashboard',
    state: {
      DashboardName: 'main',
      DashboardBody: '{"widgets":[]}',
    },
    awsResponse: {
      DashboardName: 'main',
      DashboardBody: '{"widgets":[]}',
      LastModified: '2024-06-01T00:00:00Z',
    },
  },

  {
    name: 'AWS::SES::ConfigurationSet',
    resourceType: 'AWS::SES::ConfigurationSet',
    state: {
      Name: 'transactional',
      ReputationOptions: { ReputationMetricsEnabled: true },
    },
    awsResponse: {
      Name: 'transactional',
      ReputationOptions: {
        ReputationMetricsEnabled: true,
        LastFreshStart: '2024-05-01T00:00:00Z',
      },
    },
  },

  {
    name: 'AWS::AppRunner::Service',
    resourceType: 'AWS::AppRunner::Service',
    state: {
      ServiceName: 'my-service',
      SourceConfiguration: {
        AutoDeploymentsEnabled: true,
        ImageRepository: {
          ImageIdentifier: '123456789012.dkr.ecr.us-east-1.amazonaws.com/svc:latest',
          ImageRepositoryType: 'ECR',
        },
      },
    },
    awsResponse: {
      ServiceName: 'my-service',
      SourceConfiguration: {
        AutoDeploymentsEnabled: true,
        ImageRepository: {
          ImageIdentifier: '123456789012.dkr.ecr.us-east-1.amazonaws.com/svc:latest',
          ImageRepositoryType: 'ECR',
        },
      },
      Status: 'RUNNING',
      CreatedAt: '2024-01-01T00:00:00Z',
      UpdatedAt: '2024-06-01T00:00:00Z',
    },
  },

  {
    name: 'AWS::ECS::CapacityProvider',
    resourceType: 'AWS::ECS::CapacityProvider',
    state: {
      Name: 'asg-capacity',
      AutoScalingGroupProvider: {
        AutoScalingGroupArn:
          'arn:aws:autoscaling:us-east-1:123456789012:autoScalingGroup:abc:autoScalingGroupName/my-asg',
        ManagedScaling: { Status: 'ENABLED', TargetCapacity: 100 },
        ManagedTerminationProtection: 'ENABLED',
      },
    },
    awsResponse: {
      Name: 'asg-capacity',
      AutoScalingGroupProvider: {
        AutoScalingGroupArn:
          'arn:aws:autoscaling:us-east-1:123456789012:autoScalingGroup:abc:autoScalingGroupName/my-asg',
        ManagedScaling: { Status: 'ENABLED', TargetCapacity: 100 },
        ManagedTerminationProtection: 'ENABLED',
      },
    },
  },

  {
    name: 'AWS::FSx::FileSystem',
    resourceType: 'AWS::FSx::FileSystem',
    state: {
      FileSystemType: 'WINDOWS',
      StorageCapacity: 300,
      SubnetIds: ['subnet-1', 'subnet-2'],
      SecurityGroupIds: ['sg-1'],
    },
    awsResponse: {
      FileSystemType: 'WINDOWS',
      StorageCapacity: 300,
      SubnetIds: ['subnet-1', 'subnet-2'],
      SecurityGroupIds: ['sg-1'],
      OwnerId: '123456789012',
      CreationTime: '2024-01-01T00:00:00Z',
      Lifecycle: 'AVAILABLE',
    },
  },

  {
    name: 'AWS::Pipes::Pipe',
    resourceType: 'AWS::Pipes::Pipe',
    state: {
      Name: 'my-pipe',
      RoleArn: 'arn:aws:iam::123456789012:role/PipeRole',
      Source: 'arn:aws:sqs:us-east-1:123456789012:source',
      Target: 'arn:aws:sqs:us-east-1:123456789012:target',
    },
    awsResponse: {
      Name: 'my-pipe',
      RoleArn: 'arn:aws:iam::123456789012:role/PipeRole',
      Source: 'arn:aws:sqs:us-east-1:123456789012:source',
      Target: 'arn:aws:sqs:us-east-1:123456789012:target',
      CreationTime: '2024-01-01T00:00:00Z',
      LastModifiedTime: '2024-06-01T00:00:00Z',
      CurrentState: 'RUNNING',
      StateReason: '',
    },
  },
];

describe('CC API drift shape fixtures', () => {
  for (const fx of FIXTURES) {
    it(`${fx.name}: clean state produces zero drift`, () => {
      if (CC_API_FALLBACK_DENY_LIST[fx.resourceType]) {
        throw new Error(
          `Fixture ${fx.name} has a deny-listed resourceType (${fx.resourceType}). ` +
            `Either remove the fixture or remove the deny-list entry — they contradict each other.`
        );
      }

      const stripped = stripCcApiAwsManagedFields(fx.resourceType, fx.awsResponse);
      const drifts = calculateResourceDrift(fx.state, stripped);

      expect(drifts, `unexpected drift for ${fx.name}: ${JSON.stringify(drifts, null, 2)}`).toEqual(
        []
      );
    });
  }

  it('fixture set covers at least 10 distinct resource types', () => {
    const types = new Set(FIXTURES.map((f) => f.resourceType));
    expect(types.size).toBeGreaterThanOrEqual(10);
  });

  it('detects real drift when the AWS response actually differs', () => {
    const state = { GroupName: 'web-sg', GroupDescription: 'Allow HTTP' };
    const aws = { GroupName: 'web-sg', GroupDescription: 'OPEN', OwnerId: '123' };
    const stripped = stripCcApiAwsManagedFields('AWS::EC2::SecurityGroup', aws);
    const drifts = calculateResourceDrift(state, stripped);
    expect(drifts).toEqual([
      { path: 'GroupDescription', stateValue: 'Allow HTTP', awsValue: 'OPEN' },
    ]);
  });
});
