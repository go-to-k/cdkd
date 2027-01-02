import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import { a,b, physicalId, record,resourceType,send,routeFixture } from './_fsx-route-harness.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import { replayFailedOperations } from '../../../src/deployment/rollback-executor.js';
import { deployOnce } from './_held-reference-harness.js';

describe.each(['OntapConfiguration','OpenZFSConfiguration'])('failed route changes on %s', key => {
  const {world,props,op}=routeFixture(key);
  it.each([true,false])('retries a mixed revert only for affected fields (throughput changed %s)',async changed=>{
    const capacity=key === 'OntapConfiguration'?256:320;
    const current=record(props([b],capacity),props([b],capacity));
    const previousState=record(props([a],changed?capacity*2:capacity));
    const marks=new RevertWriteMarks([{...op,previousState,properties:current.properties}],{Fs:current});
    marks.admit('Fs');
    const resources=marks.overlay({Fs:current});
    expect(resources.Fs?.unsettledItems?.[key+'.UpdateMembers']).toEqual(changed?['RouteTableIds','ThroughputCapacity']:['RouteTableIds']);
    const {live,writes,fs}=world([a],capacity*2);
    const run=await deployOnce({resources,provider:fs,template:{Resources:{Fs:{Type:resourceType, Properties:current.properties}}}});
    expect(run.thrown).toBeUndefined();
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[b],RemoveRouteTableIds:[a],...(changed&&{ThroughputCapacity:capacity})}}]);
    expect(live).toEqual(new Set([b]));
    expect(run.after.resources.Fs?.unsettledProperties).toBeUndefined();
  });
  it.each([true,false])('reverts an interrupted attempt only for affected fields (marks present %s)',async marked=>{
    const capacity=key === 'OntapConfiguration'?256:320;
    const previousState=record(props([a],capacity),props([a],capacity));
    const current={...previousState,...(marked&&{unsettledProperties:[key]})};
    const {live,writes,ctx}=world([b],capacity*2);
    const result=await replayFailedOperations([{...op,previousState,attemptedProperties:props([b],capacity),acceptedWrite:true,ownUpdateMarked:true}],{Fs:current},'s',ctx);
    expect(result.failures).toBe(0);
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[a],RemoveRouteTableIds:[b]}}]);
    expect(live).toEqual(new Set([a]));
  });
  it.each([true,false].flatMap(accepted=>[true,false].map(automatic=>({accepted,automatic}))))('leaves outside throughput alone (accepted $accepted, automatic $automatic)',async ({accepted,automatic})=>{
    const capacity = key === 'OntapConfiguration' ? 256 : 320;
    const previousState=record(props([a],capacity),props([a],capacity));
    const {live,writes,fs}=world([a],capacity*2);
    const respond=send.getMockImplementation()!;
    let failed=false;
    send.mockImplementation(async command=>{
      if(!accepted&&!failed && command instanceof UpdateFileSystemCommand){
        failed=true;
        writes.push(command.input);
        throw Object.assign(new Error('fixture refused B'),{name:'BadRequest',$metadata:{httpStatusCode:400}});
      }
      const result=await respond(command);
      if(!failed && writes.length===1 && command instanceof DescribeFileSystemsCommand){
        failed=true;
        result.FileSystems[0].AdministrativeActions=[{AdministrativeActionType:'FILE_SYSTEM_UPDATE',
          Status:'FAILED',FailureDetails:{Message:'fixture failed after adding B'}}];
      }
      return result;
    });
    const attemptedProperties=props([a,b],capacity);
    const template={Resources:{Fs:{Type:resourceType,Properties:attemptedProperties}}};
    const run=await deployOnce({resources:{Fs:previousState},provider:fs,template,options:{noRollback:!automatic}});
    expect(run.thrown).toBeDefined();
    const add={FileSystemId:physicalId,[key]:{AddRouteTableIds:[b]}};
    expect(writes).toContainEqual(add);
    let saved=run.after.resources;
    if(!automatic){
      const failedOp={...op,previousState,attemptedProperties,ownUpdateMarked:true,...(accepted&&{acceptedWrite:true as const})};
      const retry=await deployOnce({resources:saved,template,provider:fs,
        journalSegments:[{timestamp:1,operations:[],failedOperations:[failedOp]}]});
      expect(retry.thrown).toBeUndefined();
      saved=retry.after.resources;
    }
    expect(writes).toEqual([add,...(automatic===accepted?[automatic?{FileSystemId:physicalId,[key]:{RemoveRouteTableIds:[b]}}:add]:[])]);
    expect(live).toEqual(new Set(automatic?[a]:[a,b]));
    expect(saved.Fs?.unsettledProperties).toBeUndefined();
    expect(saved.Fs?.unsettledItems).toBeUndefined();
    expect(saved.Fs?.observedProperties?.[key]).toMatchObject({ThroughputCapacity:capacity});
  });
  it.each([[],[b],[a,b]].flatMap(ids=>['retry','revert','automatic'].map(mode=>({ids,mode}))))('keeps accepted absence after refusing $ids during $mode',async ({ids,mode})=>{
    const previousState=record(props([a]),props([]));
    const {live,writes,ctx,fs}=world([]);
    const respond=send.getMockImplementation()!;
    send.mockImplementation(async command=>{
      if(!writes.length && command instanceof UpdateFileSystemCommand){
        writes.push(command.input);
        throw Object.assign(new Error('fixture rejected the change'),{name:'BadRequest',$metadata:{httpStatusCode:400}});
      }
      return respond(command);
    });
    const attemptedProperties=props(ids);
    const run=await deployOnce({resources:{Fs:previousState},provider:fs,
      template:{Resources:{Fs:{Type:resourceType,Properties:attemptedProperties}}},options:{noRollback:mode!=='automatic'}});
    expect(run.thrown).toBeDefined();
    let saved=run.after.resources;
    const failedOp={...op,previousState,attemptedProperties,ownUpdateMarked:true as const};
    if(mode==='retry'){
      const retry=await deployOnce({resources:saved,template:{Resources:{Fs:{Type:resourceType,Properties:previousState.properties}}},provider:fs,
        journalSegments:[{timestamp:1,operations:[],failedOperations:[failedOp]}]});
      expect(retry.thrown).toBeUndefined();
      saved=retry.after.resources;
    }else if(mode==='revert'){
      expect((await replayFailedOperations([failedOp],saved,'s',ctx)).failures).toBe(0);
    }
    expect(writes).toHaveLength(1);
    expect(live.size).toBe(0);
    expect(saved.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:[]});
    expect(saved.Fs?.unsettledProperties).toBeUndefined();
  });
  it.each(['stale read','old revert'])('resends throughput without member evidence (%s)',async cause=>{
    const capacity=key === 'OntapConfiguration'?256:320;
    const current={...record(props([a],capacity*2),props([a],capacity)),unsettledProperties:[key]};
    const {writes,fs}=world([a],capacity);
    const resources={Fs:current};
    const template={Resources:{Fs:{Type:resourceType,Properties:current.properties}}};
    const journalSegments=cause==='old revert'?[{timestamp:1,operations:[{...op,previousState:record(props([a],capacity)),properties:current.properties}]}]:[];
    const run=await deployOnce({resources,provider:fs,template,journalSegments});
    expect(run.thrown).toBeUndefined();
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{ThroughputCapacity:capacity*2}}]);
    expect(run.after.resources.Fs?.unsettledProperties).toBeUndefined();
  });
  it('keeps only changed field names with an accepted mixed update when the wait fails',async ()=>{
    const capacity=key === 'OntapConfiguration'?256:320;
    const previousState=record(props([a],capacity),props([a],capacity));
    const {writes,fs}=world([a],capacity);
    const wait=fs.waitForUpdateActionComplete.bind(fs);
    vi.spyOn(fs,'waitForUpdateActionComplete').mockImplementation(async (...args)=>{
      if(writes.length===1 && args[3]!=='prior')throw new Error('fixture wait failed');
      return wait(...args);
    });
    const run=await deployOnce({resources:{Fs:previousState},provider:fs,options:{noRollback:true},
      template:{Resources:{Fs:{Type:resourceType,Properties:props([b],capacity*2)}}}});
    expect(run.thrown).toBeDefined();
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{ThroughputCapacity:capacity*2,RemoveRouteTableIds:[a],AddRouteTableIds:[b]}}]);
    expect(run.after.resources.Fs?.unsettledItems?.[key+'.UpdateMembers']).toEqual(['RouteTableIds','ThroughputCapacity']);
  });
  it.each([true,false])('does not undo a mixed request that was explicitly refused (automatic %s)',async automatic=>{
    const capacity = key === 'OntapConfiguration' ? 256 : 320;
    const previousState=record(props([a],capacity),props([a],capacity));
    const {writes,ctx,fs}=world([a],capacity*2);
    const respond=send.getMockImplementation()!;
    send.mockImplementation(async command=>{
      if(!writes.length && command instanceof UpdateFileSystemCommand){
        writes.push(command.input);
        throw Object.assign(new Error('fixture rejected the mixed update'),{name:'BadRequest',$metadata:{httpStatusCode:400}});
      }
      return respond(command);
    });
    const attemptedProperties=props([a,b],capacity*4);
    const run=await deployOnce({resources:{Fs:previousState},provider:fs,
      template:{Resources:{Fs:{Type:resourceType,Properties:attemptedProperties}}},options:{noRollback:!automatic}});
    expect(run.thrown).toBeDefined();
    const saved=run.after.resources;
    if(!automatic){
      const failedOp={...op,previousState,attemptedProperties,ownUpdateMarked:true as const};
      expect((await replayFailedOperations([failedOp],saved,'s',ctx)).failures).toBe(0);
    }
    expect(writes).toEqual([{FileSystemId:physicalId,[key]:{AddRouteTableIds:[b],ThroughputCapacity:capacity*4}}]);
    expect(saved.Fs?.unsettledProperties).toBeUndefined();
  });
});
