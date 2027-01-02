import { describe, expect, it } from 'vite-plus/test';
import { DescribeFileSystemsCommand } from '@aws-sdk/client-fsx';
import { a,b,external, physicalId, record,resourceType,send,routeFixture } from './_fsx-route-harness.js';
import { deployOnce } from './_held-reference-harness.js';
import { replayRollback, replayFailedOperations } from '../../../src/deployment/rollback-executor.js';
describe.each(['OntapConfiguration','OpenZFSConfiguration'])('replaying after drift acceptance on %s', key => {
  const {world,props,op}=routeFixture(key);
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
  it.each(['retry','revert','automatic'])('does not add accepted-absent A after B fails to settle during %s',async mode=>{
    const previousState=record(props([a]),props([]));
    const {live,writes,ctx,fs}=world([]);
    const respond=send.getMockImplementation()!;
    let failed=false;
    send.mockImplementation(async command=>{
      const result=await respond(command);
      if(!failed && writes.length===1 && command instanceof DescribeFileSystemsCommand){
        failed=true;
        result.FileSystems[0].AdministrativeActions=[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',
          Status:'FAILED',FailureDetails:{Message:'fixture failed after adding B'}}];
      }
      return result;
    });
    const template={Resources:{Fs:{Type:resourceType,Properties:props([a,b])}}};
    const run=await deployOnce({resources:{Fs:previousState},provider:fs,template,options:{noRollback:mode!=='automatic'}});
    expect(run.thrown).toBeDefined();
    expect(writes[0]).toEqual({FileSystemId:physicalId,[key]:{AddRouteTableIds:[b]}});
    let saved=run.after.resources;
    if(mode!=='automatic'){
      const marks=saved.Fs?.unsettledItems?.[key+'.RouteTableIds'];
      expect(new Set(marks)).toEqual(new Set([a,b]));
      const failedOp={...op,previousState,acceptedWrite:true as const,attemptedProperties:props([a,b])};
      if(mode==='retry'){
        const retry=await deployOnce({resources:saved,template,provider:fs,
          journalSegments:[{timestamp:1,operations:[],failedOperations:[failedOp]}]});
        expect(retry.thrown).toBeUndefined();
        saved=retry.after.resources;
      }else{
        expect((await replayFailedOperations([failedOp],saved,'s',ctx)).failures).toBe(0);
      }
    }
    const after=mode==='retry'?[b]:[];
    expect(live).toEqual(new Set(after));
    expect(saved.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:after});
    expect(saved.Fs?.unsettledProperties).toBeUndefined();
    expect(saved.Fs?.unsettledItems).toBeUndefined();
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
