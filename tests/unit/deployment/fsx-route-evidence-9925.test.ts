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

describe.each(['OntapConfiguration','OpenZFSConfiguration'])('verifying route evidence on %s', key => {
  const props = (routes?: string[], capacity?:number) => ({
    FileSystemType: key.replace('Configuration', '').toUpperCase(),
    [key]: { DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes }), ...(capacity !== undefined && {ThroughputCapacity:capacity}) },
  });
  it('waits past a lagging AVAILABLE read when undoing an accepted write',async ()=>{
    const previousState = record(props([a]));
    const resources = {Fs:{...previousState,unsettledProperties:[key]}};
    const {live,writes,ctx} = world([b,external]);
    let reads = 0;
    const respond = send.getMockImplementation()!;
    send.mockImplementation(async command=>{
      if (command instanceof DescribeFileSystemsCommand && ++reads <= 2) {
        return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props([a,external]),
          AdministrativeActions:[]}]};
      }
      if (command instanceof DescribeFileSystemsCommand && reads===3)
        return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props([a,external]),
          AdministrativeActions:[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',Status:'IN_PROGRESS'}]}]};
      return respond(command);
    });
    const result = await replayFailedOperations([{...op,previousState,acceptedWrite:true,attemptedProperties:props([b])}],resources,'s',ctx);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[a],RemoveRouteTableIds:[b]}}]);
    expect(live).toEqual(new Set([a,external]));
  });
  it('refuses adding during legacy adoption before sending even the sibling',async ()=>{
    const initial = key==='OntapConfiguration'?256:320;
    const {fs,live,writes}=world([a],initial);
    await expect(fs.update('Fs',physicalId,resourceType,props([a,b],initial*2),props(undefined,initial),{
      fsxRoutes:{managed:undefined,attempts:[]},
    })).rejects.toThrow(/RouteTableIds/);
    expect(live).toEqual(new Set([a]));
    expect(writes).toEqual([]);
  });
  it.each([true,false].flatMap(automatic=>[true,false].map(imported=>({automatic,imported}))))(
    'waits for an accepted sibling when undoing adoption (automatic $automatic, imported $imported)',async ({automatic,imported})=>{
    const initial = key==='OntapConfiguration'?256:320;
    // An unresolved intervening attempt can require adoption even when the old list matches.
    const previousState = {...record(props([a],initial)),...(imported && {awsReadRecordedKeys:[key]})};
    const resources = {Fs:previousState};
    const {ctx,live,writes}=world([a,external],initial*2);
    const respond=send.getMockImplementation()!;
    let reads=0;
    send.mockImplementation(async command=>{
      if(command instanceof DescribeFileSystemsCommand && ++reads===1) {
        return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props([a,external],initial),
          AdministrativeActions:[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',Status:'IN_PROGRESS'}]}]};
      }
      if(command instanceof UpdateFileSystemCommand && reads < 2) throw new Error('previous update still running');
      return respond(command);
    });
    const failed = {...op,previousState,attemptedProperties:props([a],initial*2),
      acceptedWrite:true as const,fsxRouteAdoption:true as const};
    const result = await replayFailedOperations([failed],resources,'s',ctx,automatic?{
      ownUpdateAsSent:new Map([['Fs',{names:new Set<string>(),items:new Map(),lateSuccess:false}]])
    }:{});
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{ThroughputCapacity:initial}}]);
    expect(live).toEqual(new Set([a,external]));
  });
  it('does not overwrite a sibling after a tag-only failure',async ()=>{
    const initial=key==='OntapConfiguration'?256:320;
    const previousState = record(props([a],initial));
    const resources = {Fs:previousState};
    const {ctx,live,writes,fs}=world([a,external],initial*2);
    const tags=vi.spyOn(fs,'applyTagDiff').mockResolvedValue();
    const failed={...op,previousState,attemptedProperties:{...props([a],initial),Tags:[{Key:'env',Value:'test'}]},acceptedWrite:true as const};
    const result = await replayFailedOperations([failed],resources,'s',ctx);
    expect(result.failures).toBe(0);
    expect(tags).toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(live).toEqual(new Set([a,external]));
  });
  it('waits past a lagging AVAILABLE with a journal but no state marks',async ()=>{
    const previousState = record(props([a]),props([a]));
    const {fs,live,writes}=world([b,external]);
    let reads=0;
    const respond=send.getMockImplementation()!;
    send.mockImplementation(async command=>{
      if(command instanceof DescribeFileSystemsCommand && ++reads <= 2)
        return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props([a,external]),
          AdministrativeActions:reads===1?[]:[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',Status:'IN_PROGRESS'}]}]};
      return respond(command);
    });
    const result=await deployOnce({resources:{Fs:previousState},provider:fs,template:{Resources:{Fs:{Type:resourceType,Properties:props([a])}}},
      journalSegments:[{timestamp:1,operations:[],failedOperations:[{...op,previousState,acceptedWrite:true,attemptedProperties:props([b])}]}]});
    expect(result.thrown).toBeUndefined();
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[a],RemoveRouteTableIds:[b]}}]);
    expect(live).toEqual(new Set([a,external]));
  });
  it('takes control before adding a route and retries only the tag change',async ()=>{
    const {fs,live,writes} = world([a]);
    const tags=vi.spyOn(fs,'applyTagDiff').mockRejectedValueOnce(
      Object.assign(new Error('Rate exceeded'),{name:'ThrottlingException'})
    ).mockResolvedValue(undefined);
    const template = (ids:string[]) => ({Resources:{Fs:{Type:resourceType,Properties:{
      ...props(ids),Tags:[{Key:'env',Value:'test'}],
    }}}});
    const result=await deployOnce({resources:{Fs:record(props(),props([a]))},provider:fs,template:template([a])});
    expect(result.thrown).toBeUndefined();
    expect(tags).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([]);
    const edited=await deployOnce({resources:result.after.resources,provider:fs,template:template([a,b])});
    expect(edited.thrown).toBeUndefined();
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[b]}}]);
    expect(live).toEqual(new Set([a,b]));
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
  it.each(['deploy','revert','automatic','lost marks'])('keeps a refused addition outside %s',async mode => {
    const previousState = record(props([a]),props([a]));
    const resources: Record<string,ResourceState> = {Fs:mode==='lost marks'?previousState:{...previousState,unsettledProperties:[key]}};
    const {live, writes, fs, ctx} = world([a,b,external]);
    const failed = {...op,previousState,attemptedProperties:props([a,b]),ownUpdateMarked:true as const};
    if(mode==='deploy'){
      const result = await deployOnce({resources,provider:fs,template:{Resources:{Fs:{Type:resourceType,Properties:props([a])}}},
        journalSegments:[{timestamp:1,operations:[],failedOperations:[failed]}]});
      expect(result.thrown).toBeUndefined();
    }else{
      const result = await replayFailedOperations([failed], resources,'s',ctx,mode==='automatic'?{
        previousFromRecord:new Map([['Fs',{names:new Set([key]),items:new Map(),lateSuccess:false}]])
      }:{});
      expect(result.failures).toBe(0);
    }
    expect(writes).toEqual([]);
    expect(live).toEqual(new Set([a,b,external]));
    expect(send).toHaveBeenCalledWith(expect.any(DescribeFileSystemsCommand));
  });
  it('keeps accepted evidence beside a later refusal',async ()=>{
    const previousState = record(props([a]),props([a]));
    const {live, writes, fs} = world([a,b,external]);
    const failed = {...op,previousState,ownUpdateMarked:true};
    const result = await deployOnce({
      resources:{Fs:{...previousState,unsettledProperties:[key]}},provider:fs,
      template:{Resources:{Fs:{Type:resourceType,Properties:props([a])}}},
      journalSegments:[
        {timestamp:1,operations:[],failedOperations:[{...failed,attemptedProperties:props([a,b]),acceptedWrite:true}]},
        {timestamp:2,operations:[],failedOperations:[{...failed,attemptedProperties:props([a,external])}]},
      ],
    });
    expect(result.thrown).toBeUndefined();
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{RemoveRouteTableIds:[b]}}]);
    expect(live).toEqual(new Set([a,external]));
  });
  it.each([['***'], ['{{resolve:ssm:/route:1}}'], [external]].map(ids=>({ids})))('refuses an unverified rollback side $ids', async ({ids})=>{
    const previousState = {...record(props()),retainedFsxRouteTableIds:[a]};
    const current = {...record(props(ids)),...(ids[0]===external && {noEchoLeaves:[[key,'RouteTableIds','0']]})};
    const resources = {Fs:current};
    const {live,writes,ctx,fs} = world([b,external]);
    const update = vi.spyOn(fs,'update');
    parameter.mockReset().mockResolvedValue({Parameter:{Type:'String',Value:external,Version:1}});
    const result = await replayRollback([{...op,previousState,properties:current.properties}],resources,'s',ctx);
    if(ids[0]?.startsWith('{{resolve:')) {
      expect(parameter).toHaveBeenCalled();
      expect(update.mock.calls[0]?.[4]).toMatchObject({[key]:{RouteTableIds:[external]}});
    }
    expect(result.failures).toBe(1);
    expect(writes).toEqual([]);
    expect(resources.Fs.properties).toEqual(current.properties);
    expect(live).toEqual(new Set([b,external]));
  });
  it.each([[],[a],[a,b]].map(ids=>({ids})))('undoes adoption of $ids and restores the sibling', async ({ids})=>{
    const initial = key === 'OntapConfiguration'?256:320;
    const previousState = record(props(undefined,initial));
    const current = record(props(ids,initial*2));
    const resources:Record<string,ResourceState> = {Fs:current};
    const {live,writes,ctx} = world([...ids,external],initial*2);
    const adopted = {...op,previousState,properties:current.properties,fsxRouteAdoption:true as const};
    const result = await replayRollback([adopted],resources,'s',ctx);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{ThroughputCapacity:initial}}]);
    expect(live).toEqual(new Set([...ids,external]));
    expect(resources.Fs?.properties).toEqual(previousState.properties);
    expect(resources.Fs?.retainedFsxRouteTableIds).toBeUndefined();
  });
});
