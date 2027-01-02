import { deployOnce } from './_held-reference-harness.js';
import { describe, expect, it, vi } from 'vite-plus/test';
import { replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { replayReplacedDeleted, type ReplacedDeletedScope } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: async () => ({ Account: '1'.repeat(12) }) } }), setAwsClients: vi.fn(), AwsClients: vi.fn(),
}));

const logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

describe.each(['OntapConfiguration', 'OpenZFSConfiguration'])('rollback re-creating an omitted %s route list', key => {
  const type = 'AWS::FSx::FileSystem';
  const props = (routes?: string[]) => ({
    FileSystemType: key.replace('Configuration', '').toUpperCase(),
    [key]: { DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes }) },
  });

  it.each([false, true])('leaves the AWS default unmanaged on a fresh physical ID (replacement %s)', async replace => {
    const fresh = { physicalId: 'fs-fresh', attributes: {} };
    const prior = {
      resourceType: type, physicalId: 'fs-old', properties: props(['rtb-aaa']),
      provisionedBy: 'sdk' as const, attributes: {}, dependencies: [],
    };
    const run = await deployOnce({
      template: { Resources: { Fs: { Type: type, Properties: props() } } },
      ...(replace && { resources: { Fs: prior } }),
      provider: {
        create: vi.fn(async () => fresh),
        update: vi.fn(async () => ({ ...fresh, wasReplaced: true })),
        delete: vi.fn(),
        readCurrentState: vi.fn(async () => props(['rtb-ccc'])),
      },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.after.resources.Fs).toMatchObject({
      ...fresh, retainedFsxRouteTableIds: [], observedProperties: props(['rtb-ccc']),
    });
  });

  it('uses the saved list on rollback and leaves outside associations visible as drift', async () => {
    const previousState: ResourceState = {
      physicalId: 'fs-same', resourceType: type, properties: props(), attributes: {},
      dependencies: [], provisionedBy: 'sdk', retainedFsxRouteTableIds: ['rtb-aaa'],
      observedProperties: props(['rtb-aaa']),
    };
    const state: Record<string, ResourceState> = {
      Fs: { ...previousState, retainedFsxRouteTableIds: undefined,
        properties: props(['rtb-bbb']), observedProperties: props(['rtb-bbb']) },
    };
    const update = vi.fn(async () => ({ physicalId: 'fs-same', attributes: {}, wasReplaced: false }));
    const provider = { update, readCurrentState: vi.fn(async () => props(['rtb-aaa','rtb-ccc'])) };
    const result = await replayRollback([{
      logicalId: 'Fs', changeType: 'UPDATE', resourceType: type, physicalId: 'fs-same',
      provisionedBy: 'sdk', previousState,
    }], state, 'FsStack', {
      region: 'us-east-1', logger, recordEvent: vi.fn(),
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext);
    expect(result.failures).toBe(0);
    expect(update).toHaveBeenCalledWith(
      'Fs', 'fs-same', type, props(), props(['rtb-bbb']),
      expect.objectContaining({ replayingState: true, fsxRoutes: { managed: ['rtb-aaa'], attempts: [['rtb-bbb']] } })
    );
    expect(provider.readCurrentState).toHaveBeenCalled();
    expect(state.Fs).toMatchObject({
      retainedFsxRouteTableIds: ['rtb-aaa'], observedProperties: props(['rtb-aaa']),
    });
  });

  it.each([true, false])('sends the retained IDs without changing template intent (failed create %s)', async failed => {
    const resourceType = 'AWS::FSx::FileSystem';
    const properties = { FileSystemType:key.replace('Configuration','').toUpperCase(), [key]: {DeploymentType:'MULTI_AZ_1'} };
    const previousState: ResourceState = {
      physicalId: 'fs-old', resourceType, properties, attributes: {}, dependencies: [], provisionedBy:'sdk',
      retainedFsxRouteTableIds: ['rtb-aaa'], observedProperties: {[key]: {RouteTableIds:['rtb-aaa','rtb-bbb']}},
    };
    const stateResources: Record<string, ResourceState> = {
      Fs: failed ? {...previousState} : { physicalId: 'fs-new', resourceType, properties, attributes:{}, dependencies:[], provisionedBy:'sdk' },
    };
    const create = vi.fn(async (_id: string, _type: string, _props: Record<string,unknown>) => ({ physicalId:'fs-restored', attributes:{} }));
    const ctx = {
      logger, recordEvent: vi.fn(), region:'us-east-1',
      providerRegistry: { getProviderFor: () => ({
        provider: { create, delete: vi.fn().mockResolvedValue(undefined) }, provisionedBy:'sdk',
      }) },
    } as unknown as RollbackExecutorContext;
    const op = {logicalId:'Fs', changeType:'UPDATE' as const, resourceType, physicalId:stateResources.Fs!.physicalId, previousState};
    const stackName = 'FsStack';
    await withStackScope({ stackName, stackInstanceId:undefined, nameGenerations:new Map() }, async () => {
      if (!failed) {
        await replayRollback([op], stateResources, stackName, ctx);
        return;
      }
      await replayReplacedDeleted('recreate-failed-replaced-deleted', {
        op:{...op,oldDeletedBeforeCreate:true}, stateResources, stackName, ctx,
        result:{failures:0,warnings:0,skipped:0}, mask:(text:string)=>text, secrets:new Map(),
        resolver:{resolve:async(v:unknown)=>v},options:{forDestroy:false},
      } as unknown as ReplacedDeletedScope);
    });
    expect(create.mock.calls[0]?.[2]).toMatchObject({[key]: { RouteTableIds: ['rtb-aaa'] }});
    expect(stateResources.Fs?.physicalId).toBe('fs-restored');
    expect(stateResources.Fs?.properties[key]).not.toHaveProperty('RouteTableIds');
    expect(stateResources.Fs?.retainedFsxRouteTableIds).toEqual(['rtb-aaa']);
  });
});
