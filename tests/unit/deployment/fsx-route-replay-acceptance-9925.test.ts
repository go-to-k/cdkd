import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import type { ResourceState } from '../../../src/types/state.js';
import { deployOnce } from './_held-reference-harness.js';
import { replayRollback, replayFailedOperations, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';

const parameter = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '1'.repeat(12) }) },
    ssm: {send:parameter},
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

describe.each(['OntapConfiguration','OpenZFSConfiguration'])('replaying after drift acceptance on %s', key => {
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
  it.each([[],[b],[b,external]].map(seen=>({seen})))('reconciles the accepted read $seen after a failed A to B write', async ({seen}) => {
    const previousState = record(props([a]),props([a]));
    const resources = {Fs:record(props([a]),props(seen))};
    const {live,writes,ctx}=world(seen);
    const result = await replayFailedOperations([{...op,previousState,acceptedWrite:true,attemptedProperties:props([b])}],resources,'s',ctx);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[a],...(seen.includes(b)&&{RemoveRouteTableIds:[b]})}}]);
    const after = [a, ...seen.filter(id=>id===external)];
    expect(live).toEqual(new Set(after));
    expect(resources.Fs.observedProperties?.[key]).toMatchObject({RouteTableIds:after});
  });

  it.each([[],[b],[b,external]].map(seen=>({seen})))('retries after an accepted read $seen and a failed A to B write',async ({seen})=>{
    const previousState = record(props([a]),props([a]));
    const resources = {Fs:record(props([a]),props(seen))};
    const {live,fs}=world(seen);
    const run=await deployOnce({ resources, provider:fs,template:{Resources:{Fs:{Type:resourceType,Properties:props([a],key==='OntapConfiguration'?256:320)}}},
      journalSegments:[{timestamp:1,operations:[],failedOperations:[{...op,previousState,acceptedWrite:true,attemptedProperties:props([b])}]}]});
    expect(run.thrown).toBeUndefined();
    const after=[a,...seen.filter(id=>id===external)];
    expect(live).toEqual(new Set(after));
    expect(run.after.resources.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:after});
  });
  it.each([false,true])('keeps accepted absence settled after a sibling redeploy (pending %s)', async pending=>{
    const capacity=key==='OntapConfiguration'?256:320;
    const current={...record(props([a],capacity),props([],capacity)),...(pending&&{unsettledProperties:[key],unsettledItems:{[key+'.RouteTableIds']:[a]}})};
    const {live,writes,fs}=world([],capacity);
    const run=await deployOnce({resources:{Fs:current},provider:fs,template:{Resources:{Fs:{Type:resourceType,Properties:props([a],capacity*2)}}}});
    expect(run.thrown).toBeUndefined();
    expect(live.size).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{ThroughputCapacity:capacity*2}}]);
    const saved=run.after.resources.Fs!;
    expect(saved.observedProperties?.[key]).toMatchObject({RouteTableIds:[]});
    expect(saved.unsettledProperties).toBeUndefined();
    expect(saved.unsettledItems).toBeUndefined();
  });
  it.each([[],[a]].map(seen=>({seen})))('resends B after refreshing an interrupted revert to $seen', async ({seen})=>{
    const current={...record(props([b]),props(seen)),unsettledProperties:[key],
      ...(seen.length && {unsettledItems:{[key+'.RouteTableIds']:seen}})};
    const {live,writes,fs}=world(seen);
    const run=await deployOnce({resources:{Fs:current},provider:fs,template:{Resources:{Fs:{Type:resourceType,Properties:props([b])}}}});
    expect(run.thrown).toBeUndefined();
    expect(live).toEqual(new Set([b]));
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[b],...(seen.length&&{RemoveRouteTableIds:[a]})}}]);
    const saved=run.after.resources.Fs!;
    expect(saved.observedProperties?.[key]).toMatchObject({RouteTableIds:[b]});
    expect(saved.unsettledProperties).toBeUndefined();
    expect(saved.unsettledItems).toBeUndefined();
  });
  it.each(['managed','retained','outside'].flatMap(mode=>[true,false].map(pending=>({mode,pending}))))('honors an accepted removal during $mode maintenance rollback, pending $pending',async ({mode,pending})=>{
    const capacity = key === 'OntapConfiguration' ? 256 : 320;
    const ids = mode==='outside'?[]:[a];
    const resource = (n:number, observed:string[]) => ({
      ...record(props(mode==='retained'?undefined:ids,n),props(observed,n)),
      ...(mode==='retained'&&{retainedFsxRouteTableIds:ids}),
    });
    const previousState=resource(capacity,[a]);
    const resources = {Fs:{...resource(capacity*2,[]),...(pending&&{unsettledProperties:[key],unsettledItems:{[key+'.RouteTableIds']:ids}})}};
    const {live,writes,ctx}=world([],capacity*2);
    const result=await replayRollback([{...op,previousState}],resources,'s',ctx);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{ThroughputCapacity:capacity}}]);
    expect(live.size).toBe(0);
    expect(resources.Fs.unsettledProperties).toBeUndefined();
    expect(resources.Fs.unsettledItems).toBeUndefined();
    expect(resources.Fs.observedProperties?.[key]).toMatchObject({RouteTableIds:[]});
  });
});
