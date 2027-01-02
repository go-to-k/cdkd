import { describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { S3Client } from '@aws-sdk/client-s3';
import { restoredByReplay } from '../../../src/deployment/rollback-executor/restored-records.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { JournalS3 } from '../state/_journal-s3.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import { revertGate } from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { deployOnce } from './_held-reference-harness.js';

vi.mock('../../../src/utils/aws-region-resolver.js', async (original) => ({
  ...(await original<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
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

const a = 'rtb-aaaa';
const b = 'rtb-bbbb';
const outside = 'rtb-cccc';

describe.each(['OntapConfiguration','OpenZFSConfiguration'])('retry interrupted %s revert', key => {
  const props = (routes?: string[]) => ({
    FileSystemType: key.replace('Configuration', '').toUpperCase(),
    [key]: { DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes }) },
  });
  it('records only eligible targets at the pre-send save, even after an earlier save', async () => {
    const current = record(props([b]));
    const prior = record(props([a]));
    const op = {
      logicalId: 'Fs', changeType: 'UPDATE' as const, physicalId, resourceType, provisionedBy: 'sdk' as const,
      previousState: prior, properties: current.properties,
    };
    const field = key + '.RouteTableIds';
    for (const other of [
      { previousState: { ...prior, physicalId: 'fs-other' } },
      { wasReplaced: true }, { provisionedBy: 'cc-api' as const },
      { previousState: {...prior, awsReadRecordedKeys: [key]} },
      { previousState: {...prior, noEchoLeaves: [[key,'RouteTableIds']]} },
      { previousState: record(props(),props([outside])) },
    ]) {
      const marks = new RevertWriteMarks([{ ...op, ...other }], {Fs: current});
      marks.admit('Fs');
      expect(marks.overlay({Fs:current}).Fs?.unsettledItems?.[field]).toBeUndefined();
    }
    const resources = {Fs:current, Other:current};
    const marks = new RevertWriteMarks([op, {...op,logicalId:'Other'}], resources);
    const saved: ResourceState[] = [];
    const gate = revertGate(() => marks, async () => {
      saved.push(marks.overlay(resources).Fs!);
      return true;
    }, 's');
    await gate.beforeRevert('Other');
    expect(saved[0]?.unsettledItems?.[field]).toBeUndefined();
    await gate.beforeRevert('Fs');
    expect(saved[1]?.unsettledItems?.[field]).toEqual([a]);
    marks.settle(resources);
    expect(resources.Fs.unsettledItems?.[field]).toEqual([a]);
    expect(current.unsettledItems).toBeUndefined();
  });

  it.each([
    { requested: [b], restored: [a], omitted: false, popped: true, failure: 'Fs' },
    { requested: undefined, restored: [a], omitted: true, popped: true, failure: 'Other' },
    { requested: [b], restored: [a], omitted: false, popped: true },
    { requested: undefined, restored: [a], omitted: true, popped: true },
    { requested: [b], restored: [a], omitted: false },
    { requested: [], restored: [a], omitted: true },
    { requested: undefined, restored: [a], omitted: true },
    { requested: [b], restored: [], omitted: true },
    { requested: [b], restored: [b], omitted: false },
  ])('reconciles $requested after AWS reached $restored, previously omitted $omitted, popped $popped, failure $failure', async ({requested,restored,omitted,popped,failure}) => {
    const previousState = omitted
      ? { ...record(props()), retainedFsxRouteTableIds: restored.length ? [a] : [] }
      : record(props([a]));
    const current = record(props([b]));
    const writes: unknown[] = [];
    const live = new Set([...restored, outside]);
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
    const segment: RollbackJournalSegment = {
      timestamp: 1, initialDeploy: false, reason: 'no-rollback-failure',
      operations: [{
        logicalId: 'Fs', changeType: 'UPDATE', physicalId, resourceType, provisionedBy: 'sdk',
        previousState, properties: current.properties,
      }],
    };
    const interrupt = async () => {
      const marks = new RevertWriteMarks(segment.operations, {Fs:current});
      let persisted: ResourceState | undefined;
      const gate = revertGate(() => marks, async () => {
        persisted = marks.overlay({Fs: current}).Fs;
        return true;
      }, 's');
      await gate.beforeRevert('Fs');
      return persisted!;
    };
    let forward: ResourceState;
    let journal = [segment];
    if (popped) {
      const s3 = new JournalS3(() => undefined);
      const client = s3.clientFor({ id: 'p', dead: false, deletesFailed: 0 });
      const backend = new S3StateBackend(client as S3Client, { bucket: 'fsx-proof', prefix: 'cdkd' });
      const undone = record(props([b]));
      const newer = { ...segment, timestamp: 2, operations: [{
        ...segment.operations[0]!, previousState: undone, properties: props(['rtb-dddd']),
      }] };
      const region = 'us-east-1';
      await backend.appendRollbackJournalSegment('s', region, segment);
      await backend.appendRollbackJournalSegment('s', region, newer);
      await backend.popRollbackJournalSegment('s', region, {}, [], undefined,
        restoredByReplay(newer, { Fs: undone }));
      journal = (await backend.loadRollbackJournal('s', region))!.segments;
      expect(journal).toHaveLength(1);
      expect(journal[0]?.supersededLogicalIds).toContain('Fs');
      expect(journal[0]?.restoredRecords?.Fs).toBeDefined();
      forward = await interrupt();
      if (failure) {
        await backend.appendRollbackJournalSegment('s', region, {
          timestamp: 3, reason: 'no-rollback-failure', initialDeploy: false, operations: [],
          failedOperations: [{logicalId: failure, physicalId, resourceType, changeType: 'UPDATE',
            previousState: forward, attemptedProperties: props([b]), acceptedWrite: true}],
        }, undefined, () => ({ Fs: forward }));
        journal = (await backend.loadRollbackJournal('s',region))!.segments;
        expect(journal[0]?.restoredRecords?.Fs).toBeUndefined();
      }
    } else forward = await interrupt();
    const run = await deployOnce({
      resources: { Fs: forward },
      template: { Resources: { Fs: { Type: resourceType, Properties: props(requested) } } },
      journalSegments: journal.map(s => ({ ...s })),
      provider: provider(),
    });
    expect(run.thrown).toBeUndefined();
    expect(run.after.resources.Fs?.unsettledItems).toBeUndefined();
    expect(live).toEqual(new Set([...(requested ?? restored), outside]));
    expect(run.after.resources.Fs?.retainedFsxRouteTableIds).toEqual(requested ? undefined : restored);
    expect(writes).toHaveLength(requested && restored[0] !== requested[0] ? 1 : 0);
  });
});
