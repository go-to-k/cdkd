/**
 * go-to-k/cdkd#7515 -- the force / skip-in-use / pending-window delete
 * options Cloud Control `DeleteResource` drops. A Cloud Control-routed record
 * declaring one is deleted with the service's own delete call carrying it;
 * a record without it keeps the Cloud Control delete with no service call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockServiceSend = vi.fn();
const clientConfigs: Array<{ service: string; config: Record<string, unknown> }> = [];
const clientDestroys: Array<ReturnType<typeof vi.fn>> = [];
let ccRegion = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve(ccRegion) },
    },
  }),
}));

function fakeClient(service: string) {
  return class {
    constructor(config: Record<string, unknown>) {
      clientConfigs.push({ service, config });
      clientDestroys.push(this.destroy);
    }
    send = mockServiceSend;
    destroy = vi.fn();
  };
}
function fakeCommand(name: string) {
  const C = class {
    constructor(readonly input: unknown) {}
  };
  Object.defineProperty(C, 'name', { value: name });
  return C;
}

vi.mock('@aws-sdk/client-codebuild', () => ({
  CodeBuildClient: fakeClient('codebuild'),
  DeleteReportGroupCommand: fakeCommand('DeleteReportGroupCommand'),
  BatchGetReportGroupsCommand: fakeCommand('BatchGetReportGroupsCommand'),
}));
vi.mock('@aws-sdk/client-appconfig', () => ({
  AppConfigClient: fakeClient('appconfig'),
  DeleteConfigurationProfileCommand: fakeCommand('DeleteConfigurationProfileCommand'),
  GetConfigurationProfileCommand: fakeCommand('GetConfigurationProfileCommand'),
}));
vi.mock('@aws-sdk/client-kms', () => ({
  KMSClient: fakeClient('kms'),
  ScheduleKeyDeletionCommand: fakeCommand('ScheduleKeyDeletionCommand'),
  DescribeKeyCommand: fakeCommand('DescribeKeyCommand'),
}));
vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: fakeClient('ecr'),
  DeleteRepositoryCommand: fakeCommand('DeleteRepositoryCommand'),
  DescribeRepositoriesCommand: fakeCommand('DescribeRepositoriesCommand'),
}));
vi.mock('@aws-sdk/client-location', () => ({
  LocationClient: fakeClient('location'),
  DeleteKeyCommand: fakeCommand('DeleteKeyCommand'),
  DescribeKeyCommand: fakeCommand('DescribeKeyCommand'),
}));
vi.mock('@aws-sdk/client-eks', () => ({
  EKSClient: fakeClient('eks'),
  DeleteAddonCommand: fakeCommand('DeleteAddonCommand'),
  DescribeAddonCommand: fakeCommand('DescribeAddonCommand'),
}));
vi.mock('@aws-sdk/client-bedrock', () => ({
  BedrockClient: fakeClient('bedrock'),
  DeleteAutomatedReasoningPolicyCommand: fakeCommand('DeleteAutomatedReasoningPolicyCommand'),
  GetAutomatedReasoningPolicyCommand: fakeCommand('GetAutomatedReasoningPolicyCommand'),
}));
vi.mock('@aws-sdk/client-workspaces-instances', () => ({
  WorkspacesInstancesClient: fakeClient('workspaces-instances'),
  DisassociateVolumeCommand: fakeCommand('DisassociateVolumeCommand'),
  GetWorkspaceInstanceCommand: fakeCommand('GetWorkspaceInstanceCommand'),
}));
vi.mock('@aws-sdk/client-imagebuilder', () => ({
  ImagebuilderClient: fakeClient('imagebuilder'),
  StartResourceStateUpdateCommand: fakeCommand('StartResourceStateUpdateCommand'),
  GetImageCommand: fakeCommand('GetImageCommand'),
  GetLifecycleExecutionCommand: fakeCommand('GetLifecycleExecutionCommand'),
}));
vi.mock('@aws-sdk/client-ec2', () => ({
  EC2Client: fakeClient('ec2'),
  DescribeVolumesCommand: fakeCommand('DescribeVolumesCommand'),
}));
vi.mock('@aws-sdk/client-network-firewall', () => ({
  NetworkFirewallClient: fakeClient('network-firewall'),
  DeleteFirewallCommand: fakeCommand('DeleteFirewallCommand'),
  DescribeFirewallCommand: fakeCommand('DescribeFirewallCommand'),
}));
vi.mock('@aws-sdk/client-fsx', () => ({
  FSxClient: fakeClient('fsx'),
  DeleteVolumeCommand: fakeCommand('DeleteVolumeCommand'),
  DescribeVolumesCommand: fakeCommand('DescribeVolumesCommand'),
}));
vi.mock('@aws-sdk/client-bedrock-agent', () => ({
  BedrockAgentClient: fakeClient('bedrock-agent'),
  DeleteAgentCommand: fakeCommand('DeleteAgentCommand'),
  GetAgentCommand: fakeCommand('GetAgentCommand'),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const callsOf = (send: ReturnType<typeof vi.fn>, cmdName: string) =>
  send.mock.calls.filter((c) => c[0]?.constructor?.name === cmdName);

function awsError(name: string, message = name): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

interface Case {
  type: string;
  service: string;
  physicalId: string;
  deleteCmd: string;
  readCmd: string;
  /** How the read answers once the resource is gone. */
  gone: () => Promise<unknown>;
  declared: Record<string, unknown>[];
  undeclared: Record<string, unknown>[];
  expectedInput: Record<string, unknown>;
}

const notFound = (name: string) => () => Promise.reject(awsError(name));
const CASES: Case[] = [
  {
    type: 'AWS::CodeBuild::ReportGroup',
    service: 'codebuild',
    physicalId: 'arn:aws:codebuild:us-east-1:123456789012:report-group/rg',
    deleteCmd: 'DeleteReportGroupCommand',
    readCmd: 'BatchGetReportGroupsCommand',
    gone: () => Promise.resolve({ reportGroups: [], reportGroupsNotFound: ['x'] }),
    declared: [{ DeleteReports: true }, { DeleteReports: 'true' }],
    undeclared: [{}, { DeleteReports: false }, { DeleteReports: 'false' }],
    expectedInput: {
      arn: 'arn:aws:codebuild:us-east-1:123456789012:report-group/rg',
      deleteReports: true,
    },
  },
  {
    type: 'AWS::AppConfig::ConfigurationProfile',
    service: 'appconfig',
    physicalId: 'app1|prof1',
    deleteCmd: 'DeleteConfigurationProfileCommand',
    readCmd: 'GetConfigurationProfileCommand',
    gone: notFound('ResourceNotFoundException'),
    declared: [{ DeletionProtectionCheck: 'BYPASS' }, { DeletionProtectionCheck: 'APPLY' }],
    undeclared: [{}, { DeletionProtectionCheck: 'ACCOUNT_DEFAULT' }, { DeletionProtectionCheck: 'bypass' }],
    expectedInput: {
      ApplicationId: 'app1',
      ConfigurationProfileId: 'prof1',
      DeletionProtectionCheck: 'BYPASS',
    },
  },
  {
    type: 'AWS::KMS::ReplicaKey',
    service: 'kms',
    physicalId: 'mrk-1234',
    deleteCmd: 'ScheduleKeyDeletionCommand',
    readCmd: 'DescribeKeyCommand',
    gone: () => Promise.resolve({ KeyMetadata: { KeyState: 'PendingDeletion' } }),
    declared: [{ PendingWindowInDays: 7 }, { PendingWindowInDays: '7' }],
    undeclared: [{}, { PendingWindowInDays: 6 }, { PendingWindowInDays: 31 }, { PendingWindowInDays: 'x' }],
    expectedInput: { KeyId: 'mrk-1234', PendingWindowInDays: 7 },
  },
  // go-to-k/cdkd#8640: an 'sdk-coverage' exemption leaves a cc-api record on
  // Cloud Control at delete, whose DeleteResource schedules 30 days.
  {
    type: 'AWS::KMS::Key',
    service: 'kms',
    physicalId: '1234abcd-12ab-34cd-56ef-1234567890ab',
    deleteCmd: 'ScheduleKeyDeletionCommand',
    readCmd: 'DescribeKeyCommand',
    gone: () => Promise.resolve({ KeyMetadata: { KeyState: 'PendingReplicaDeletion' } }),
    declared: [{ PendingWindowInDays: 7 }, { PendingWindowInDays: '7' }],
    undeclared: [{}, { PendingWindowInDays: 6 }, { PendingWindowInDays: 31 }, { PendingWindowInDays: 'x' }],
    expectedInput: { KeyId: '1234abcd-12ab-34cd-56ef-1234567890ab', PendingWindowInDays: 7 },
  },
  // go-to-k/cdkd#8640: Cloud Control's DeleteResource refuses a repository
  // holding images ("still contains images", measured).
  {
    type: 'AWS::ECR::Repository',
    service: 'ecr',
    physicalId: 'my-repo',
    deleteCmd: 'DeleteRepositoryCommand',
    readCmd: 'DescribeRepositoriesCommand',
    gone: notFound('RepositoryNotFoundException'),
    declared: [{ EmptyOnDelete: true }, { EmptyOnDelete: 'true' }],
    undeclared: [{}, { EmptyOnDelete: false }, { EmptyOnDelete: 'false' }],
    expectedInput: { repositoryName: 'my-repo', force: true },
  },
  {
    type: 'AWS::Location::APIKey',
    service: 'location',
    physicalId: 'key1',
    deleteCmd: 'DeleteKeyCommand',
    readCmd: 'DescribeKeyCommand',
    gone: notFound('ResourceNotFoundException'),
    declared: [{ ForceDelete: true }, { ForceDelete: 'true' }],
    undeclared: [{}, { ForceDelete: false }],
    expectedInput: { KeyName: 'key1', ForceDelete: true },
  },
  {
    type: 'AWS::EKS::Addon',
    service: 'eks',
    physicalId: 'cluster1|vpc-cni',
    deleteCmd: 'DeleteAddonCommand',
    readCmd: 'DescribeAddonCommand',
    gone: notFound('ResourceNotFoundException'),
    declared: [{ PreserveOnDelete: true }, { PreserveOnDelete: 'true' }],
    undeclared: [{}, { PreserveOnDelete: false }],
    expectedInput: { clusterName: 'cluster1', addonName: 'vpc-cni', preserve: true },
  },
  {
    type: 'AWS::Bedrock::Agent',
    service: 'bedrock-agent',
    physicalId: 'AGENT1',
    deleteCmd: 'DeleteAgentCommand',
    readCmd: 'GetAgentCommand',
    gone: notFound('ResourceNotFoundException'),
    declared: [{ SkipResourceInUseCheckOnDelete: true }],
    undeclared: [{}, { SkipResourceInUseCheckOnDelete: false }],
    expectedInput: { agentId: 'AGENT1', skipResourceInUseCheck: true },
  },
  // go-to-k/cdkd#7547's rows.
  {
    type: 'AWS::Bedrock::AutomatedReasoningPolicy',
    service: 'bedrock',
    physicalId: 'arn:aws:bedrock:us-east-1:123456789012:automated-reasoning-policy/p1',
    deleteCmd: 'DeleteAutomatedReasoningPolicyCommand',
    readCmd: 'GetAutomatedReasoningPolicyCommand',
    gone: notFound('ResourceNotFoundException'),
    declared: [{ ForceDelete: true }, { ForceDelete: 'true' }],
    undeclared: [{}, { ForceDelete: false }],
    expectedInput: {
      policyArn: 'arn:aws:bedrock:us-east-1:123456789012:automated-reasoning-policy/p1',
      force: true,
    },
  },
  {
    type: 'AWS::ImageBuilder::Image',
    service: 'imagebuilder',
    physicalId: 'arn:aws:imagebuilder:us-east-1:123456789012:image/r/1.0.0/1',
    deleteCmd: 'StartResourceStateUpdateCommand',
    readCmd: 'GetImageCommand',
    gone: () => Promise.resolve({ image: { state: { status: 'DELETED' } } }),
    declared: [{ DeletionSettings: { ExecutionRole: 'arn:aws:iam::123456789012:role/r' } }],
    undeclared: [{}, { DeletionSettings: {} }, { DeletionSettings: 'x' }, { DeletionSettings: { ExecutionRole: '' } }],
    expectedInput: {
      resourceArn: 'arn:aws:imagebuilder:us-east-1:123456789012:image/r/1.0.0/1',
      state: { status: 'DELETED' },
      executionRole: 'arn:aws:iam::123456789012:role/r',
      includeResources: { amis: true, snapshots: true, containers: true },
    },
  },
  // go-to-k/cdkd#7617: only a proxy-mode firewall (VpcEndpoint) declaring
  // false departs from the handler's default, which deletes the NAT gateways.
  {
    type: 'AWS::NetworkFirewall::Firewall',
    service: 'network-firewall',
    physicalId: 'arn:aws:network-firewall:us-east-1:123456789012:firewall/fw1',
    deleteCmd: 'DeleteFirewallCommand',
    readCmd: 'DescribeFirewallCommand',
    gone: notFound('ResourceNotFoundException'),
    declared: [
      { VpcEndpoint: { VpcId: 'vpc-1' }, DeleteAssociatedNatGateways: false },
      { VpcEndpoint: { VpcId: 'vpc-1' }, DeleteAssociatedNatGateways: 'false' },
    ],
    undeclared: [
      {},
      { VpcEndpoint: { VpcId: 'vpc-1' } },
      { VpcEndpoint: { VpcId: 'vpc-1' }, DeleteAssociatedNatGateways: true },
      { VpcEndpoint: { VpcId: 'vpc-1' }, DeleteAssociatedNatGateways: 'true' },
      { VpcId: 'vpc-1', DeleteAssociatedNatGateways: false },
    ],
    expectedInput: {
      FirewallArn: 'arn:aws:network-firewall:us-east-1:123456789012:firewall/fw1',
      DeleteAssociatedNatGateways: false,
    },
  },
  // go-to-k/cdkd#8241: found by the documentation signal of the write-only walk.
  {
    type: 'AWS::FSx::Volume',
    service: 'fsx',
    physicalId: 'fsvol-0123456789abcdef0',
    deleteCmd: 'DeleteVolumeCommand',
    readCmd: 'DescribeVolumesCommand',
    gone: notFound('VolumeNotFound'),
    declared: [
      { VolumeType: 'OPENZFS', OpenZFSConfiguration: { Options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'] } },
    ],
    undeclared: [
      {},
      { VolumeType: 'OPENZFS', OpenZFSConfiguration: {} },
      { VolumeType: 'OPENZFS', OpenZFSConfiguration: { Options: [] } },
      { VolumeType: 'ONTAP', OntapConfiguration: { SizeInMegabytes: '1024' } },
    ],
    expectedInput: {
      VolumeId: 'fsvol-0123456789abcdef0',
      OpenZFSConfiguration: { Options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'] },
    },
  },
];

describe('CloudControlProvider.delete: force / skip-in-use delete options (#7515)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientConfigs.length = 0;
    clientDestroys.length = 0;
    ccRegion = 'us-east-1';
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = vi.fn(() =>
      Promise.resolve()
    );
  });

  describe.each(CASES)('$type', (c) => {
    it('a declaring record is deleted with the service call carrying the option, never DeleteResource', async () => {
      ccRegion = 'eu-west-1';
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === c.readCmd ? c.gone() : Promise.resolve({})
      );
      await expect(
        provider.delete('Res', c.physicalId, c.type, c.declared[0], { expectedRegion: 'eu-west-1' })
      ).resolves.toBeUndefined();
      const deletes = callsOf(mockServiceSend, c.deleteCmd);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]![0].input).toEqual(c.expectedInput);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
      expect(clientConfigs.map((x) => [x.service, x.config['region']])).toEqual([
        [c.service, 'eu-west-1'],
      ]);
      expect(clientDestroys[0]).toHaveBeenCalledTimes(1);
    });

    it('every declared spelling takes the direct delete', async () => {
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === c.readCmd ? c.gone() : Promise.resolve({})
      );
      for (const record of c.declared) {
        mockCloudControlSend.mockClear();
        await provider.delete('Res', c.physicalId, c.type, record, { expectedRegion: 'us-east-1' });
        expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
      }
    });

    it('an undeclared record keeps the Cloud Control delete with no service call', async () => {
      for (const record of c.undeclared) {
        await provider.delete('Res', c.physicalId, c.type, record, { expectedRegion: 'us-east-1' });
      }
      expect(mockServiceSend).not.toHaveBeenCalled();
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(
        c.undeclared.length
      );
    });

    it('a service refusal while the resource still reads present fails (record kept)', async () => {
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === c.deleteCmd
          ? Promise.reject(awsError('ResourceNotFoundException', 'a dependency was not found'))
          : cmd.constructor.name === c.readCmd
            ? Promise.reject(awsError('ThrottlingException'))
            : Promise.resolve({})
      );
      await expect(
        provider.delete('Res', c.physicalId, c.type, c.declared[0], { expectedRegion: 'us-east-1' })
      ).rejects.toBeInstanceOf(ProvisioningError);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('an already-gone resource (refused delete, read not found) is success', async () => {
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === c.deleteCmd
          ? Promise.reject(awsError('ResourceNotFoundException'))
          : cmd.constructor.name === c.readCmd
            ? c.gone()
            : Promise.resolve({})
      );
      await expect(
        provider.delete('Res', c.physicalId, c.type, c.declared[0], { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
    });
  });

  it.each([
    ['AWS::AppConfig::ConfigurationProfile', { DeletionProtectionCheck: 'APPLY' }],
    ['AWS::EKS::Addon', { PreserveOnDelete: true }],
  ])('a %s id without its two parts is refused before any call (the option is never dropped)', async (type, props) => {
    await expect(provider.delete('Res', 'only-one-part', type, props)).rejects.toThrow(
      /not the two-part/
    );
    expect(mockServiceSend).not.toHaveBeenCalled();
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
  });

  it('a Bedrock agent reading FAILED after the accepted delete fails (record kept)', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name !== 'GetAgentCommand') return Promise.resolve({});
        reads++;
        return Promise.resolve({ agent: { agentStatus: reads === 1 ? 'DELETING' : 'FAILED' } });
      });
      const pending = provider
        .delete('Res', 'AGENT1', 'AWS::Bedrock::Agent', { SkipResourceInUseCheckOnDelete: true }, {
          expectedRegion: 'us-east-1',
        })
        .then(
          () => 'resolved',
          (error: unknown) => error
        );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toBeInstanceOf(ProvisioningError);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('AWS::WorkspacesInstances::VolumeAssociation DisassociateMode FORCE (#7547)', () => {
    const TYPE = 'AWS::WorkspacesInstances::VolumeAssociation';
    const ID = 'wsinst-1|vol-1|/dev/sdf';

    it('sends DisassociateVolume with FORCE and waits until the volume reads detached', async () => {
      let reads = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'GetWorkspaceInstanceCommand') {
          return Promise.resolve({ EC2ManagedInstance: { InstanceId: 'i-1' } });
        }
        if (name === 'DescribeVolumesCommand') {
          reads++;
          return Promise.resolve({
            Volumes: [{ Attachments: reads === 1 ? [] : [{ InstanceId: 'i-1', State: 'attached' }] }],
          });
        }
        return Promise.resolve({});
      });
      await provider.delete('Res', ID, TYPE, { DisassociateMode: 'FORCE' }, { expectedRegion: 'us-east-1' });
      expect(callsOf(mockServiceSend, 'DisassociateVolumeCommand')[0]![0].input).toEqual({
        WorkspaceInstanceId: 'wsinst-1',
        VolumeId: 'vol-1',
        Device: '/dev/sdf',
        DisassociateMode: 'FORCE',
      });
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it.each([[{}], [{ DisassociateMode: 'NO_FORCE' }]])(
      'a record with %j keeps the Cloud Control delete',
      async (props) => {
        await provider.delete('Res', ID, TYPE, props, { expectedRegion: 'us-east-1' });
        expect(mockServiceSend).not.toHaveBeenCalled();
        expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
      }
    );

    it('an id without its three parts is refused before any call', async () => {
      await expect(
        provider.delete('Res', 'wsinst-1|vol-1', TYPE, { DisassociateMode: 'FORCE' })
      ).rejects.toThrow(/three-part/);
      expect(mockServiceSend).not.toHaveBeenCalled();
    });
  });

  it('an Image Builder image still reading AVAILABLE is waited out, not failed', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name !== 'GetImageCommand') return Promise.resolve({});
        reads++;
        return Promise.resolve({ image: { state: { status: reads < 4 ? 'AVAILABLE' : 'DELETED' } } });
      });
      const pending = provider
        .delete(
          'Res',
          'arn:aws:imagebuilder:us-east-1:123456789012:image/r/1.0.0/1',
          'AWS::ImageBuilder::Image',
          { DeletionSettings: { ExecutionRole: 'arn:aws:iam::123456789012:role/r' } },
          { expectedRegion: 'us-east-1' }
        )
        .then(
          () => 'resolved',
          (error: unknown) => error
        );
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toBe('resolved');
      expect(reads).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an Image Builder caller without GetLifecycleExecution still waits on the image read', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'StartResourceStateUpdateCommand') {
          return Promise.resolve({ lifecycleExecutionId: 'lce-1' });
        }
        if (name === 'GetLifecycleExecutionCommand') {
          return Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
        }
        reads++;
        return Promise.resolve({ image: { state: { status: reads < 3 ? 'AVAILABLE' : 'DELETED' } } });
      });
      const pending = provider
        .delete(
          'Res',
          'arn:aws:imagebuilder:us-east-1:123456789012:image/r/1.0.0/1',
          'AWS::ImageBuilder::Image',
          { DeletionSettings: { ExecutionRole: 'arn:aws:iam::123456789012:role/r' } },
          { expectedRegion: 'us-east-1' }
        )
        .then(
          () => 'resolved',
          (error: unknown) => error
        );
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toBe('resolved');
      expect(reads).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an Image Builder lifecycle execution that FAILED fails the delete (record kept)', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'StartResourceStateUpdateCommand') {
          return Promise.resolve({ lifecycleExecutionId: 'lce-1' });
        }
        if (name === 'GetLifecycleExecutionCommand') {
          reads++;
          return Promise.resolve({
            lifecycleExecution: { state: { status: reads === 1 ? 'IN_PROGRESS' : 'FAILED' } },
          });
        }
        return Promise.resolve({ image: { state: { status: 'AVAILABLE' } } });
      });
      const pending = provider
        .delete(
          'Res',
          'arn:aws:imagebuilder:us-east-1:123456789012:image/r/1.0.0/1',
          'AWS::ImageBuilder::Image',
          { DeletionSettings: { ExecutionRole: 'arn:aws:iam::123456789012:role/r' } },
          { expectedRegion: 'us-east-1' }
        )
        .then(
          () => 'resolved',
          (error: unknown) => error
        );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toBeInstanceOf(ProvisioningError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an EKS add-on reading DELETE_FAILED after the accepted delete fails (record kept)', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name !== 'DescribeAddonCommand') return Promise.resolve({});
        reads++;
        return Promise.resolve({ addon: { status: reads === 1 ? 'DELETING' : 'DELETE_FAILED' } });
      });
      const pending = provider
        .delete('Res', 'cluster1|vpc-cni', 'AWS::EKS::Addon', { PreserveOnDelete: true }, {
          expectedRegion: 'us-east-1',
        })
        .then(
          () => 'resolved',
          (error: unknown) => error
        );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toBeInstanceOf(ProvisioningError);
    } finally {
      vi.useRealTimers();
    }
  });
});
