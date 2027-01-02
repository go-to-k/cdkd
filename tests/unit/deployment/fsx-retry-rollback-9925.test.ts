import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import type { ResourceState } from '../../../src/types/state.js';
import { deployOnce } from './_held-reference-harness.js';
import { replayRollback, replayFailedOperations, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';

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

const logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger,
} as unknown as RollbackExecutorContext['logger'];
const a = 'rtb-aaaa';
const b = 'rtb-bbbb';
const external = 'rtb-cccc';

describe.each(['OntapConfiguration','OpenZFSConfiguration'])('reverting a retry of %s', key => {
  const props = (routes?: string[], capacity?:number) => ({
    FileSystemType: key.replace('Configuration', '').toUpperCase(),
    [key]: { DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes }), ...(capacity !== undefined && {ThroughputCapacity:capacity}) },
  });
  it.each([true,false])('waits for a late write before restoring a list (omitted %s)', async omitted => {
    const requested = 'rtb-dddd';
    const initial = key === 'OntapConfiguration' ? 256 : 320;
    let capacity = initial;
    const previous = omitted
      ? {...record(props(undefined,initial),props([b],initial)), retainedFsxRouteTableIds:[b]}
      : record(props([b],initial));
    const fs = provider();
    const wait = fs.waitForUpdateActionComplete.bind(fs);
    const live = new Set([b,external]);
    let remaining = 0;
    const writes: unknown[] = [];
    vi.spyOn(fs, 'waitForUpdateActionComplete').mockImplementation(async (...args) => {
      if (writes.length === 1 && args[3] !== 'prior') throw new Error('wait expired after acceptance');
      return wait(...args);
    });
    send.mockReset().mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand) {
        if (remaining > 0 && --remaining === 0) {
          capacity = initial * 2;
          live.delete(b);
          live.add(requested);
        }
        return {FileSystems:[{FileSystemId:physicalId, Lifecycle:'AVAILABLE', ...props([...live],capacity),
          ...(remaining && {AdministrativeActions:[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',Status:'IN_PROGRESS'}]})}]};
      }
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input);
      if (writes.length === 1) remaining = 8;
      else {
        expect(remaining).toBe(0);
        capacity = command.input[key as 'OntapConfiguration'|'OpenZFSConfiguration']!.ThroughputCapacity ?? capacity;
        const delta = command.input[key as 'OntapConfiguration' | 'OpenZFSConfiguration']!;
        for (const id of delta.RemoveRouteTableIds ?? []) expect(live.delete(id)).toBe(true);
        for (const id of delta.AddRouteTableIds ?? []) live.add(id);
      }
      return {};
    });
    const result = await deployOnce({resources:{Fs:previous}, provider:fs,template:{
      Resources:{Fs:{Type:resourceType,Properties:props([requested],initial*2)}}}});
    expect(result.thrown).toBeDefined();
    expect(writes[0]).toMatchObject({[key]:{ThroughputCapacity:initial*2,RemoveRouteTableIds:[b],AddRouteTableIds:[requested]}});
    expect(capacity).toBe(initial);
    expect(writes[1]).toMatchObject({[key]:{RemoveRouteTableIds:[requested],AddRouteTableIds:[b]}});
    expect(live).toEqual(new Set([b,external]));
    expect(result.after.resources.Fs?.unsettledProperties).toBeUndefined();
  });

  it.each([true,false])('recovers an accepted addition when its wait fails (automatic %s)', async automatic => {
    const requested = 'rtb-dddd';
    const previous = {
      ...record(props([b])), unsettledProperties: [key],
      unsettledItems: { [key + '.RouteTableIds']: [a] },
    };
    const resources = { Fs: previous };
    const live = new Set([a, external]);
    const writes: unknown[] = [];
    let failRead = false;
    send.mockReset().mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand) {
        const failed = failRead;
        failRead = false;
        return {FileSystems:[{FileSystemId:physicalId, Lifecycle:'AVAILABLE', ...props([...live]),
          ...(failed && {AdministrativeActions:[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',Status:'FAILED',
            FailureDetails:{Message:'fixture failure after acceptance'}}]})}]};
      }
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input);
      const delta = command.input[key as 'OntapConfiguration' | 'OpenZFSConfiguration']!;
      for (const id of delta.RemoveRouteTableIds ?? []) expect(live.delete(id)).toBe(true);
      for (const id of delta.AddRouteTableIds ?? []) live.add(id);
      failRead = writes.length === 1;
      return {};
    });
    const template = (id: string) => ({Resources:{Fs:{Type:resourceType,Properties:props([id])}}});
    const failed = await deployOnce({resources, template:template(requested), provider:provider(),
      options:{noRollback: !automatic}});
    expect(failed.thrown).toBeDefined();
    expect(writes[0]).toMatchObject({[key]:{RemoveRouteTableIds:[a], AddRouteTableIds:[requested]}});
    if (!automatic) {
      expect(failed.after.resources.Fs?.unsettledItems?.[key+'.RouteTableIds']).toContain(requested);
      expect(live).toEqual(new Set([requested, external]));
      const retry = await deployOnce({resources:failed.after.resources,template:template(b), provider:provider()});
      expect(retry.thrown).toBeUndefined();
    }
    expect(live).toEqual(new Set([b,external]));
    expect(writes[1]).toMatchObject({[key]:{RemoveRouteTableIds:[requested],AddRouteTableIds:[b]}});
  });

  it.each(['omitted','failed','confirmed omission','clear after omission'])('undoes the %s retry and keeps drift', async mode => {
    const target = mode === 'clear after omission' ? [] : [b];
    const marked = {
      ...record(props(target)), unsettledProperties: [key],
      unsettledItems: { [key + '.RouteTableIds']: [a] },
    };
    const before = mode === 'failed' || mode === 'omitted' ? marked : record(props(target));
    const current = mode === 'failed' ? marked : {...record(props()), retainedFsxRouteTableIds: [a]};
    const resources: Record<string,ResourceState> = { Fs: current };
    const live = new Set([a,external]);
    const writes: unknown[] = [];
    send.mockReset().mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand)
        return { FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props([...live]) }] };
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input);
      const delta = command.input[key as 'OntapConfiguration' | 'OpenZFSConfiguration']!;
      for (const id of delta.RemoveRouteTableIds ?? []) expect(live.delete(id)).toBe(true);
      for (const id of delta.AddRouteTableIds ?? []) live.add(id);
      return {};
    });
    const fs = provider();
    const ctx = {
      region: 'us-east-1', logger, recordEvent: vi.fn(),
      providerRegistry: {getProviderFor: () => ({provider: fs, provisionedBy: 'sdk'})},
    } as unknown as RollbackExecutorContext;
    const op = { logicalId: 'Fs', changeType: 'UPDATE' as const, physicalId,
      resourceType, provisionedBy: 'sdk' as const, previousState: before };
    const result = mode === 'failed'
      ? await replayFailedOperations([{...op, attemptedProperties:props(['rtb-dddd']),acceptedWrite:true}],resources,'s',ctx)
      : await replayRollback([{...op, properties:current.properties}],resources,'s',ctx);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{ FileSystemId: physicalId, [key]: {
      RemoveRouteTableIds: [a], ...(target.length && {AddRouteTableIds:target}),
    }}]);
    expect(live).toEqual(new Set([...target,external]));
    expect(resources.Fs?.unsettledItems).toBeUndefined();
    expect(resources.Fs?.unsettledProperties).toBeUndefined();
  });
});
