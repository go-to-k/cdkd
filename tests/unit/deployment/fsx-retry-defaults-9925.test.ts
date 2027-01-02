import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import type { ResourceState } from '../../../src/types/state.js';
import { deployOnce } from './_held-reference-harness.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '1'.repeat(12) }) },
    credentialConfig: {},
    config: { region: async () => 'us-east-1' },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-cloudformation')>()),
  CloudFormationClient: vi.fn(function () {
    return { send: vi.fn().mockRejectedValue(new Error('no schema lookup')) };
  }),
}));

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-fsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-fsx')>()),
  FSxClient: vi.fn(function () {
    return { send };
  }),
}));

const physicalId = 'fs-0123456789abcdef0';
const resourceType = 'AWS::FSx::FileSystem';
const provider = () => new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 1000 });
function record(
  properties: Record<string, unknown>,
  observedProperties?: Record<string, unknown>
): ResourceState {
  return {
    physicalId,
    resourceType,
    provisionedBy: 'sdk',
    properties,
    observedProperties,
    attributes: {},
    dependencies: [],
  };
}


const a='rtb-aaaa';
const b='rtb-bbbb';
const outside='rtb-cccc';
const range='198.19.0.0/24';
describe.each(['OntapConfiguration','OpenZFSConfiguration'] as const)('resuming %s without an observed baseline', key => {
  const spec = (routes:string[], extra:Record<string,unknown>={}) => ({
    FileSystemType:key === 'OntapConfiguration' ? 'ONTAP' : 'OPENZFS',
    [key]:{DeploymentType:'MULTI_AZ_1', PreferredSubnetId:'subnet-abcd', RouteTableIds:routes,
      ThroughputCapacity:key === 'OntapConfiguration'?256:320, ...extra},
  });
  it.each([true,false])('reconciles a pending update with AWS defaults (rollback %s)', async replayingState => {
    const previous = spec([b]);
    const live = new Set([a,outside]);
    const writes:unknown[] = [];
    const read = () => spec([...live],{EndpointIpAddressRange:range,
      DiskIopsConfiguration:{Mode:'AUTOMATIC', Iops:key === 'OntapConfiguration'?3072:384},
      ...(key === 'OntapConfiguration' ? {HAPairs:1, ThroughputCapacityPerHAPair:256} :
        {CopyTagsToBackups:false,CopyTagsToVolumes:false})});
    send.mockReset().mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand)
        return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...read()}]};
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input[key]);
      live.delete(a);
      live.add(b);
      return {};
    });
    if (replayingState) {
      await provider().update('Fs',physicalId,resourceType,previous,read(),{
        replayingState,unsettledProperties:new Set([key]), unsettledRecordedValues:spec([a]),
        fsxRoutes:{managed:[b],attempts:[[a]]},
      });
    } else {
      const result = await deployOnce({resources:{Fs:{...record(previous),observedCaptureMissed:true,
        unsettledProperties:[key],unsettledItems:{[key+'.RouteTableIds']:[a]}}},
        template:{Resources:{Fs:{Type:resourceType,Properties:previous}}},provider:provider()});
      expect(result.thrown).toBeUndefined();
      expect(result.after.resources.Fs?.unsettledProperties).toBeUndefined();
    }
    expect(writes).toEqual([{RemoveRouteTableIds:[a],AddRouteTableIds:[b]}]);
    expect(live).toEqual(new Set([b,outside]));
  });
  it.each([{}, {EndpointIpAddressRange:'198.19.1.0/24'}])('refuses a real immutable change to %j',async extra => {
    const old = spec([a],{EndpointIpAddressRange:range});
    send.mockReset().mockResolvedValue({FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...old}]});
    await expect(provider().update('Fs',physicalId,resourceType,spec([b],extra),old,{
      unsettledProperties:new Set([key]),unsettledRecordedValues:old,
      fsxRoutes:{managed:[a],attempts:[[b]]},
    })).rejects.toThrow(/EndpointIpAddressRange/);
    expect(send.mock.calls.some(([command])=>command instanceof UpdateFileSystemCommand)).toBe(false);
  });
});
