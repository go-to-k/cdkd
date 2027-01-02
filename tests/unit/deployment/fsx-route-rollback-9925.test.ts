import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import { replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ credentialConfig: {}, config: { region: async () => 'us-east-1' } }),
}));
const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-fsx', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-fsx')>()),
  FSxClient: vi.fn(function () { return {send}; }),
}));

const logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

describe.each(['OntapConfiguration', 'OpenZFSConfiguration'])('reverting %s with outside routes', key => {
  it.each([true, false].flatMap(accepted =>
    ['same', 'changed', 'omitted', 'removed', 'interrupted'].map(mode => ({ accepted, mode }))
  ))('keeps an outside route exactly when accepted after failure ($mode, $accepted)', async ({accepted,mode}) => {
    const resourceType = 'AWS::FSx::FileSystem';
    const physicalId = 'fs-0123456789abcdef0';
    const routes = ['rtb-aaa'];
    const current = mode === 'changed' ? ['rtb-bbb'] : routes;
    const outside = 'rtb-ccc';
    const live = mode === 'removed' ? [] : [...current, outside];
    const props = (time: string, ids?: string[]) => ({
      FileSystemType: key.replace('Configuration', '').toUpperCase(),
      [key]: { DeploymentType: 'MULTI_AZ_1', WeeklyMaintenanceStartTime: time, ...(ids && {RouteTableIds: ids}) },
    });
    const previousState: ResourceState = {
      physicalId, resourceType, properties: props('1:05:00', mode === 'omitted' ? undefined : routes), attributes: {},
      ...(mode === 'omitted' && { retainedFsxRouteTableIds: routes }), dependencies: [],
      provisionedBy: 'sdk', observedProperties: props('1:05:00', routes),
    };
    const state: Record<string, ResourceState> = {
      Fs: { ...previousState, properties: props('2:06:00', mode === 'omitted' ? undefined : current),
        ...(mode === 'interrupted' && { unsettledProperties: [key] }),
        observedProperties: props('2:06:00', accepted ? [...live] : current) },
    };
    let time = '2:06:00';
    const writes: unknown[] = [];
    send.mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand)
        return { FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props(time, live) }] };
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input);
      time = '1:05:00';
      if (mode === 'changed') live.splice(0, 1, ...routes);
      return {};
    });
    const provider = new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 1000 });
    const result = await replayRollback([{
      logicalId: 'Fs', changeType: 'UPDATE', resourceType, physicalId,
      provisionedBy: 'sdk', previousState,
    }], state, 'FsStack', {
      region: 'us-east-1', logger, recordEvent: vi.fn(),
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{ FileSystemId: physicalId, [key]: { WeeklyMaintenanceStartTime: '1:05:00',
      ...(mode === 'changed' && {RemoveRouteTableIds:current, AddRouteTableIds:routes}) } }]);
    expect(state.Fs?.observedProperties?.[key]).toMatchObject({ WeeklyMaintenanceStartTime: '1:05:00', RouteTableIds: accepted ? live : routes });
  });
  it.each([[], ['rtb-aaa']].flatMap(ids => [undefined, 'rtb-ddd'].map(main => ({ ids, main }))))('keeps only $ids and default $main in the drift baseline', async ({ids,main}) => {
    const defaults = main ? [main] : [];
    const resourceType = 'AWS::FSx::FileSystem';
    const physicalId = 'fs-0123456789abcdef0';
    const props = (routes?: string[]) => ({
      FileSystemType: key.replace('Configuration', '').toUpperCase(),
      [key]: { DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes }) },
    });
    const previousState: ResourceState = {
      physicalId, resourceType, properties: props(main ? ids : undefined), attributes: {}, dependencies: [],
      provisionedBy: 'sdk', ...(!main && {retainedFsxRouteTableIds: ids}), observedProperties: props([...ids,...defaults]),
    };
    const state: Record<string, ResourceState> = {
      Fs: { physicalId, resourceType, attributes: {}, dependencies: [], provisionedBy: 'sdk',
        properties: props(['rtb-bbb']), observedProperties: props(['rtb-bbb']), unsettledProperties: [key] },
    };
    const live = new Set(['rtb-bbb', 'rtb-ccc',...defaults]);
    const writes: unknown[] = [];
    send.mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand)
        return { FileSystems: [{FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props([...live])}] };
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input);
      const delta = command.input[key as 'OntapConfiguration' | 'OpenZFSConfiguration']!;
      for (const id of delta.RemoveRouteTableIds ?? []) live.delete(id);
      for (const id of delta.AddRouteTableIds ?? []) live.add(id);
      return {};
    });
    const provider = new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 1000 });
    const result = await replayRollback([{
      logicalId: 'Fs', changeType: 'UPDATE', resourceType, physicalId,
      provisionedBy: 'sdk', previousState,
    }], state, 'FsStack', {
      region: 'us-east-1', logger, recordEvent: vi.fn(),
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{ FileSystemId: physicalId, [key]: {
      RemoveRouteTableIds: ['rtb-bbb'], ...(ids.length && { AddRouteTableIds: ids }),
    } }]);
    expect(live).toEqual(new Set([...ids,'rtb-ccc',...defaults]));
    expect(state.Fs?.observedProperties?.[key]).toMatchObject({ RouteTableIds: [...ids,...defaults] });
    expect(state.Fs?.retainedFsxRouteTableIds).toEqual(main ? undefined : ids);
  });
});
