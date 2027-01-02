import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import type { ResourceState } from '../../../src/types/state.js';
import { deployOnce } from '../deployment/_held-reference-harness.js';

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



describe.each(['OpenZFSConfiguration','OntapConfiguration'] as const)('%s', key => {
const type = key === 'OpenZFSConfiguration' ? 'OPENZFS' : 'ONTAP';
const outside = 'rtb-ccc';
const props = (days?: number | string, window = '3:07:00', routes?: string[]) => ({
  FileSystemType: type,
  [key]: { DeploymentType: 'MULTI_AZ_1', WeeklyMaintenanceStartTime: window, ...(routes && {RouteTableIds:routes}),
    ...(days !== undefined && {AutomaticBackupRetentionDays:days}) },
});
it.each([[],['rtb-aaa']].map(ids => ({ids})))('observes the AWS default when the first edit declares $ids', async ({ids}) => {
  const initial = { ...record(props(0)), retainedFsxRouteTableIds: [] };
  const live = [outside];
  send.mockReset().mockImplementation(async command => {
    if (command instanceof DescribeFileSystemsCommand) {
      return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props(undefined,'3:07:00',live)}]};
    }
    if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
    expect(command.input[key]?.RemoveRouteTableIds).toBeUndefined();
    live.push(...command.input[key]?.AddRouteTableIds ?? []);
    return {};
  });
  const run = await deployOnce({resources:{Fs:initial},provider:provider(),template:{
    Resources:{Fs:{Type:resourceType,Properties:props(0,'3:07:00',ids)}},
  }});
  expect(run.thrown).toBeUndefined();
  expect(run.after.resources.Fs?.unsettledProperties).toBeUndefined();
  expect(live).toEqual([outside,...ids]);
  expect(run.after.resources.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:[...ids,outside]});
});

it.each([[], ['rtb-aaa']].map(ids => ({ids})))('reports outside additions after uncaptured declaration $ids', async ({ids}) => {
  const initial = record(props(0,'2:06:00',ids));
  let time = '2:06:00';
  send.mockReset().mockImplementation(async command => {
    if (command instanceof DescribeFileSystemsCommand)
      return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props(undefined,time,[...ids,outside])}]};
    if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
    expect(command.input[key]?.RemoveRouteTableIds).toBeUndefined();
    time = command.input[key]!.WeeklyMaintenanceStartTime!;
    return {};
  });
  const run = await deployOnce({resources:{Fs:initial},provider:provider(),template:{
    Resources:{Fs:{Type:resourceType,Properties:props(0,'3:07:00',ids)}},
  }});
  expect(run.thrown).toBeUndefined();
  expect(time).toBe('3:07:00');
  expect(run.after.resources.Fs?.unsettledProperties).toBeUndefined();
  expect(run.after.resources.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:ids});
});

it.each([false, true])('keeps an AWS default in the first baseline without claiming it (missed=%s)', async missed => {
  const initial = {
    ...record(props(0,'2:06:00')), retainedFsxRouteTableIds: [],
    ...(missed && {observedCaptureMissed:true as const}),
  };
  const changed = props(0);
  let time = '2:06:00';
  const writes: unknown[] = [];
  send.mockReset().mockImplementation(async command => {
    if (command instanceof DescribeFileSystemsCommand) {
      return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props(undefined,time,[outside])}]};
    }
    if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
    const config = command.input[key]!;
    writes.push(config);
    time = config.WeeklyMaintenanceStartTime!;
    return {};
  });
  const run = await deployOnce({resources:{Fs:initial},provider:provider(),template:{
    Resources:{Fs:{Type:resourceType,Properties:changed}},
  }});
  expect(run.thrown).toBeUndefined();
  expect(writes).toEqual([{WeeklyMaintenanceStartTime:'3:07:00'}]);
  const saved = run.after.resources.Fs!;
  expect(saved.retainedFsxRouteTableIds).toEqual([]);
  expect(saved.observedProperties?.[key]).toMatchObject({RouteTableIds:[outside]});
  const clear = await deployOnce({resources:run.after.resources,provider:provider(),template:{
    Resources:{Fs:{Type:resourceType,Properties:props(0,'3:07:00',[])}},
  }});
  expect(clear.thrown).toBeUndefined();
  expect(clear.after.resources.Fs?.unsettledProperties).toBeUndefined();
  expect(writes).toHaveLength(1);
  expect(clear.after.resources.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:[outside]});
});
it.each([0,'0'])('settles disabled backups (%s) and still reports an external association', async days => {
  const current = {
    ...record(props(days,'2:06:00'),props(undefined,'2:06:00')),
    retainedFsxRouteTableIds: [], unsettledProperties:[key],
  };
  let time = '2:06:00';
  send.mockReset().mockImplementation(async command => {
    if (command instanceof DescribeFileSystemsCommand)
      return {FileSystems:[{ FileSystemId: physicalId, Lifecycle:'AVAILABLE',...props(undefined,time,[outside])}]};
    if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
    const config = command.input[key]!;
    expect(config.RemoveRouteTableIds).toBeUndefined();
    time = config.WeeklyMaintenanceStartTime!;
    return {};
  });
  const run = await deployOnce({resources:{Fs:current},provider:provider(),template:{
    Resources:{Fs:{Type:resourceType,Properties:props(days)}},
  }});
  expect(run.thrown).toBeUndefined();
  expect(time).toBe('3:07:00');
  expect(run.after.resources.Fs?.unsettledProperties).toBeUndefined();
  expect(run.after.resources.Fs?.observedProperties?.[key]).toMatchObject({RouteTableIds:[]});
  expect(run.after.resources.Fs?.observedProperties?.[key]).not.toHaveProperty('AutomaticBackupRetentionDays');
});
it('does not infer a disabled backup when the entire configuration is unreadable', async () => {
  send.mockReset().mockResolvedValue({FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',FileSystemType:type}]});
  const desired = props(0);
  expect(await unsettledAfterUpdate({provider: provider(),resourceType,logicalId:'Fs',physicalId,
    recordedProperties:desired,names:new Set([key]),desired})).toEqual([key]);
});
it.each([[1,undefined],[0,4],[4,0],[2,5]])('does not hide a retention difference (%s versus %s)',async (wanted,actual) => {
  send.mockReset().mockResolvedValue({FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...props(actual)}]});
  expect(await unsettledAfterUpdate({provider: provider(),resourceType,logicalId:'Fs',physicalId,
    recordedProperties:props(wanted),names:new Set([key]),desired:props(wanted)})).toEqual([key]);
});


for (const [member, mode, auto, amount, fixed] of [
  ['DiskIopsConfiguration', 'Mode', 'AUTOMATIC', 'Iops', 4096],
  ...key === 'OpenZFSConfiguration' ? [
    ['ReadCacheConfiguration', 'SizingMode', 'PROPORTIONAL_TO_THROUGHPUT_CAPACITY', 'SizeGiB', 128] as const,
  ] : [],
] as const) {
  it.each([true,false])('refreshes '+member+' without sending AWS sizing values (rollback %s)', async replayingState => {
    const config = (setting: Record<string,unknown>) => ({
      FileSystemType:type,
      [key]:{ DeploymentType:'MULTI_AZ_1',RouteTableIds:['rtb-aaaa'], [member]:setting },
    });
    const desired = config({[mode]:auto});
    const manual = config({[mode]:'USER_PROVISIONED',[amount]:fixed});
    const context = {replayingState, unsettledProperties:new Set([key]),
      fsxRoutes:{managed:['rtb-aaaa'],attempts:[]}};
    const writes:unknown[] = [];
    let sizing: Record<string, number|string> = {[mode]:auto, [amount]:fixed*2};
    send.mockReset().mockImplementation(async command => {
      if (command instanceof DescribeFileSystemsCommand)
        return { FileSystems: [{FileSystemId:physicalId, Lifecycle:'AVAILABLE',...config(sizing)}] };
      if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
      writes.push(command.input[key]);
      return {};
    });
    await provider().update('Fs',physicalId,resourceType,desired,desired,context);
    expect(writes).toEqual([]);
    sizing = {[mode]:'USER_PROVISIONED',[amount]:fixed*2};
    const same = config({[amount]:String(fixed*2),[mode]:'USER_PROVISIONED'});
    await provider().update('Fs',physicalId,resourceType,same,same,context);
    expect(writes).toEqual([]);
    await provider().update('Fs',physicalId,resourceType,manual,manual,context);
    expect(writes).toEqual([{[member]:{[mode]:'USER_PROVISIONED',[amount]:fixed}}]);
    await provider().update('Fs',physicalId,resourceType,desired,desired,context);
    expect(writes[1]).toMatchObject({[member]:{[mode]:auto}});
  });
}

const scalars: [string, number|boolean, number|boolean][] = key === 'OntapConfiguration'
  ? [['ThroughputCapacity',256,512]]
  : [['ThroughputCapacity',320,640], ['CopyTagsToBackups',true,false]];
it.each(scalars)('compares the settled %s scalar with a template string', async (member, held, changed) => {
  const config = (value:unknown) => ({
    FileSystemType:type,
    [key]:{DeploymentType:'MULTI_AZ_1', RouteTableIds:['rtb-aaaa'], [member]:value},
  });
  const writes:unknown[] = [];
  send.mockReset().mockImplementation(async command => {
    if (command instanceof DescribeFileSystemsCommand)
      return {FileSystems:[{FileSystemId:physicalId,Lifecycle:'AVAILABLE',...config(held)}]};
    if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
    writes.push(command.input[key]);
    return {};
  });
  const deploy = (value:unknown) => provider().update('Fs',physicalId,resourceType,
    config(String(value)),config(String(value)),{
      unsettledProperties:new Set([key]),fsxRoutes:{managed:['rtb-aaaa'],attempts:[]},
    });
  await deploy(held);
  expect(writes).toEqual([]);
  await deploy(changed);
  expect(writes).toEqual([{[member]:changed}]);
});
});
