import { describe, expect, it } from 'vite-plus/test';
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
    expect(resources.Fs?.unsettledItems?.[key+'.UpdateMembers']).toEqual(changed?['ThroughputCapacity']:undefined);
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
});
