import { expect, vi, type Mock } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';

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

const send: Mock = vi.hoisted(() => vi.fn());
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

const logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger,
} as unknown as RollbackExecutorContext['logger'];
const a = 'rtb-aaaa';
const b = 'rtb-bbbb';
const external = 'rtb-cccc';

export function routeFixture(key:string){
  const props = (routes?: string[], capacity?:number) => ({
    FileSystemType: key.replace('Configuration', '').toUpperCase(),
    [key]: { DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes }), ...(capacity !== undefined && {ThroughputCapacity:capacity}) },
  });
  function world(routes: string[], capacity?: number) {
    const live = new Set(routes);
    const writes: unknown[] = [];
    send.mockReset().mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand)
        return {FileSystems:[{FileSystemId: physicalId, Lifecycle:'AVAILABLE', ...props([...live],capacity)}]};
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      const delta = command.input[key as 'OntapConfiguration'|'OpenZFSConfiguration']!;
      writes.push(command.input);
      for (const id of delta.RemoveRouteTableIds ?? []) expect(live.delete(id)).toBe(true);
      for (const id of delta.AddRouteTableIds ?? []) live.add(id);
      capacity = delta.ThroughputCapacity ?? capacity;
      return {};
    });
    const fs = provider();
    const ctx = {region: 'us-east-1', logger, recordEvent: vi.fn(),
      providerRegistry: {getProviderFor: () => ({provider: fs, provisionedBy: 'sdk'})},
    } as unknown as RollbackExecutorContext;
    return {live, writes, fs, ctx};
  }
  const op = {logicalId:'Fs', changeType:'UPDATE' as const, resourceType, provisionedBy:'sdk' as const, physicalId};
  return {world,props,op};
}
export { send, record, a,b,external,physicalId,resourceType };
