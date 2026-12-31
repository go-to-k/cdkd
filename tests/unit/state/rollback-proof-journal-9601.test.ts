/**
 * go-to-k/cdkd#9601: the real backend writes the proof that a newer rollback put a record back,
 * and a later `cdkd rollback` reads it from disk.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vite-plus/test';
import { newerIdsOf, NOTHING_NEWER } from '../../../src/state/newer-ids.js';
import { restoredByReplay } from '../../../src/deployment/rollback-executor/restored-records.js';
import { recreatedCopiesSaver } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';
import { JournalS3 } from './_journal-s3.js';

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const STACK = 'S';
const REGION = 'us-east-1';
const TYPE = 'AWS::SNS::Subscription';
const rec = (value: string): ResourceState => ({
  physicalId: 't-1',
  resourceType: TYPE,
  properties: { TopicArn: value },
  attributes: {},
  dependencies: ['A'],
});
const update = (id: string, previousState: ResourceState) =>
  ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 't-1',
    provisionedBy: 'sdk',
    properties: { TopicArn: 'new' },
    previousState,
  }) as RollbackJournalSegment['operations'][number];
const segment = (timestamp: number, ...operations: RollbackJournalSegment['operations']): RollbackJournalSegment => ({
  timestamp,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations,
});
const older = segment(1, update('A', rec('a')));
const newer = segment(2, update('T', rec('before')));
const RECORDS = { T: rec('before') };
const PROOF = restoredByReplay(newer, RECORDS);

async function journaled() {
  const s3 = new JournalS3(() => undefined);
  const client = s3.clientFor({ id: 'p', dead: false, deletesFailed: 0 });
  const backend = new S3StateBackend(client as S3Client, {
    bucket: `proof-${Math.random().toString(36).slice(2)}`,
    prefix: 'cdkd',
  });
  await backend.appendRollbackJournalSegment(STACK, REGION, structuredClone(older));
  await backend.appendRollbackJournalSegment(STACK, REGION, structuredClone(newer));
  const segments = async () => (await backend.loadRollbackJournal(STACK, REGION))!.segments;
  const unproven = async () => [...newerIdsOf((await segments())[0]!, NOTHING_NEWER, RECORDS)];
  return { backend, segments, unproven };
}

describe('the proof in the journal (go-to-k/cdkd#9601)', () => {
  it('a pop hands it to the older segment', async () => {
    expect(Object.keys(PROOF)).toEqual(['T']);
    const { backend, segments, unproven } = await journaled();
    await backend.popRollbackJournalSegment(STACK, REGION, {}, [], undefined, PROOF);
    expect((await segments())[0]!.restoredRecords).toEqual(PROOF);
    expect(await unproven()).toEqual([]);
  });

  it('a pop without one leaves the id unproven', async () => {
    const { backend, unproven } = await journaled();
    await backend.popRollbackJournalSegment(STACK, REGION);
    expect(await unproven()).toEqual(['T']);
  });

  it('a segment that stays journaled keeps it until it is dropped', async () => {
    const { backend, segments, unproven } = await journaled();
    const saver = recreatedCopiesSaver(backend, STACK, REGION, { warn: vi.fn() });
    await saver.markLeft(new Map(), newer, RECORDS);
    expect((await segments())[1]!.ownRestoredRecords).toEqual(PROOF);
    await backend.dropRollbackJournalSegments(STACK, REGION, (s) => s.timestamp === 2);
    expect((await segments())[0]!.restoredRecords).toEqual(PROOF);
    expect(await unproven()).toEqual([]);
  });

  it('a later replay that left the record replaces it', async () => {
    const { backend, segments, unproven } = await journaled();
    const evidence = { leftCopies: {} };
    const key = { timestamp: 2 };
    await backend.addRollbackJournalEvidence(STACK, REGION, { ...evidence, restored: PROOF }, key);
    const saver = recreatedCopiesSaver(backend, STACK, REGION, { warn: vi.fn() });
    await saver.markLeft(new Map(), (await segments())[1]!, { T: rec('new') });
    expect((await segments())[1]!.ownRestoredRecords).toBeUndefined();
    await backend.dropRollbackJournalSegments(STACK, REGION, (s) => s.timestamp === 2);
    expect(await unproven()).toEqual(['T']);
  });

  it.each([
    ['holds the record as proven', RECORDS, PROOF],
    ['now masks its value', { T: rec('***') }, undefined],
  ])('a new segment that did not write the id, where state %s', async (_label, saved, expected) => {
    const { backend, segments } = await journaled();
    await backend.popRollbackJournalSegment(STACK, REGION, {}, [], undefined, PROOF);
    const added = segment(3, update('Other', rec('x')));
    await backend.appendRollbackJournalSegment(STACK, REGION, added, undefined, () => saved);
    expect((await segments())[0]!.restoredRecords).toEqual(expected);
  });
});

it('a newer segment that wrote the resource drops what an older revert left, and no other', async () => {
  const { backend, segments } = await journaled();
  await backend.rewriteRollbackJournalOperations(STACK, REGION, (op) => ({ ...op, maskedValuesLeft: ['V'] }));
  await backend.appendRollbackJournalSegment(STACK, REGION, segment(3, update('A', rec('a'))));
  const left = (await segments()).flatMap((s) => s.operations.map((op) => [op.logicalId, op.maskedValuesLeft]));
  expect(left).toEqual([['A', undefined], ['T', ['V']], ['A', undefined]]);
});
