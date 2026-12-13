/**
 * go-to-k/cdkd#8169: the Cloud Control update leaves a `kept-cfn-parity`
 * removal with `omitRemoval` out of BOTH sides of its patch, so no `remove`
 * reaches the handler (which would reject it) and AWS keeps the value, as
 * under CloudFormation. Measured: an `AWS::SSM::Association` whose
 * schema-required `Name` is removed (CloudFormation's UpdateAssociation omits
 * `name`; Cloud Control's `remove /Name` fails model validation), and the EKS
 * nodegroup config blocks whose `remove` the handler sends as an empty call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn(async () => 'us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
    cloudWatchLogs: { send: vi.fn(async () => ({})) },
    ec2: { send: vi.fn(async () => ({})) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});


import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const SSM = 'AWS::SSM::Association';
const NG = 'AWS::EKS::Nodegroup';
type PatchOp = { op: string; path: string; value?: unknown };

function sent(name: string): Array<{ input: Record<string, string> }> {
  return mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === name);
}

function patchSent(): PatchOp[] {
  const updates = sent('UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as PatchOp[];
}

function wireCloudControl(identifier: string, model: Record<string, unknown>): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: identifier },
        });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: identifier, Properties: JSON.stringify(model) },
        });
      default:
        return Promise.resolve({});
    }
  });
}

const ASSOC = { Name: 'AWS-UpdateSSMAgent', AssociationName: 'a', MaxErrors: '1' };
let provider: CloudControlProvider;

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({ properties: {}, writeOnlyProperties: [], readOnlyProperties: [] }),
  });
  wireCloudControl('assoc-1', { ...ASSOC, AssociationId: 'assoc-1' });
  provider = new CloudControlProvider();
});

describe('Cloud Control UPDATE omits a kept removal Cloud Control cannot apply (go-to-k/cdkd#8169)', () => {
  it('SSM Association Name removed beside a real change: only the change is patched', async () => {
    const { Name: _name, ...rest } = ASSOC;
    await provider.update('A', 'assoc-1', SSM, { ...rest, MaxErrors: '2' }, ASSOC);
    expect(patchSent()).toEqual([{ op: 'add', path: '/MaxErrors', value: '2' }]);
  });

  it('SSM Association Name removed alone sends no update', async () => {
    const { Name: _name, ...rest } = ASSOC;
    const result = await provider.update('A', 'assoc-1', SSM, rest, ASSOC);
    expect(sent('UpdateResourceCommand')).toEqual([]);
    expect(result.sentNothing).toBe(true);
  });

  it('a changed Name is still sent', async () => {
    await provider.update('A', 'assoc-1', SSM, { ...ASSOC, Name: 'AWS-RunShellScript' }, ASSOC);
    expect(patchSent()).toEqual([{ op: 'add', path: '/Name', value: 'AWS-RunShellScript' }]);
  });

  it('EKS nodegroup ScalingConfig removed beside Taints: no op names ScalingConfig', async () => {
    const previous = {
      ClusterName: 'c',
      NodeRole: 'arn:aws:iam::123456789012:role/r',
      Subnets: ['subnet-1'],
      ScalingConfig: { MinSize: 1, MaxSize: 2, DesiredSize: 1 },
      Labels: { a: 'b' },
    };
    wireCloudControl('c|ng', { ...previous, NodegroupName: 'ng' });
    const { ScalingConfig: _s, ...rest } = previous;
    await provider.update('Ng', 'c|ng', NG, { ...rest, Labels: { a: 'c' } }, previous);
    const paths = patchSent().map((op) => op.path);
    expect(paths.some((p) => p.startsWith('/ScalingConfig'))).toBe(false);
    expect(paths.some((p) => p.startsWith('/Labels'))).toBe(true);
  });

  it('removes tags alone when a source-only segment drops its description and sort too (#8242)', async () => {
    const desired = {
      DomainName: 'domain',
      SegmentDefinitionName: 'segment',
      DisplayName: 'segment',
      SegmentGroups: {
        Include: 'ALL',
        Groups: [{ Type: 'ALL', SourceType: 'ALL', SourceSegments: [{ SegmentDefinitionName: 'base' }] }],
      },
    };
    const previous = {
      ...desired,
      Description: 'old',
      SegmentSort: { Attributes: [{ Name: 'AccountNumber', Type: 'PROFILE', DataType: 'STRING', Order: 'DESC' }] },
      Tags: [{ Key: 'audit', Value: 'seven' }],
    };
    wireCloudControl('domain|segment', previous);
    await provider.update('Segment', 'domain|segment', 'AWS::CustomerProfiles::SegmentDefinition', desired, previous);
    expect(patchSent()).toEqual([{ op: 'remove', path: '/Tags' }]);
  });

  it('a key with no omitRemoval row is still removed', async () => {
    const { AssociationName: _n, ...rest } = ASSOC;
    await provider.update('A', 'assoc-1', SSM, rest, ASSOC);
    expect(patchSent()).toEqual([{ op: 'remove', path: '/AssociationName' }]);
  });
});

describe('re-adding an omitted key carries what AWS filled in (go-to-k/cdkd#8169 review)', () => {
  it('EKS Cluster KubernetesNetworkConfig re-added (a revert toward the record holding it): the create-only members AWS holds ride along', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {},
        writeOnlyProperties: [],
        readOnlyProperties: [],
        createOnlyProperties: [
          '/properties/KubernetesNetworkConfig/IpFamily',
          '/properties/KubernetesNetworkConfig/ServiceIpv4Cidr',
          '/properties/Name',
        ],
      }),
    });
    const base = { Name: 'c', RoleArn: 'arn:aws:iam::123456789012:role/r', Version: '1.33' };
    const knc = { IpFamily: 'ipv4' };
    wireCloudControl('c', {
      ...base,
      KubernetesNetworkConfig: { IpFamily: 'ipv4', ServiceIpv4Cidr: '172.20.0.0/16' },
    });
    await provider.update('C', 'c', 'AWS::EKS::Cluster', { ...base, KubernetesNetworkConfig: knc }, base);
    // The create-only member AWS filled in rides along (cc-nested-create-only-patch.ts),
    // so the add equals what AWS holds and asks for no create-only change.
    expect(patchSent()).toEqual([
      {
        op: 'add',
        path: '/KubernetesNetworkConfig',
        value: { IpFamily: 'ipv4', ServiceIpv4Cidr: '172.20.0.0/16' },
      },
    ]);
  });
});
