/**
 * go-to-k/cdkd#9977: one write puts a deploy's last segment in the place of the one it journaled
 * before its credentials expire.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import { expect, it, vi } from 'vite-plus/test';
import {
  isCheckpointSegment,
  segmentsToSupersede,
  JournalCheckpoint,
  withoutOwnCheckpoint,
} from '../../../src/deployment/deploy-engine/execute/journal-checkpoint.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { JournalS3 } from './_journal-s3.js';

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const segment = (timestamp: number, runId: string): RollbackJournalSegment => ({
  timestamp,
  runId,
  reason: 'interrupted',
  initialDeploy: false,
  operations: [],
});

it('replaces this run’s checkpoint and keeps every other segment', async () => {
  const client = new JournalS3(() => undefined).clientFor({ id: 'p', dead: false, deletesFailed: 0 });
  const backend = new S3StateBackend(client as S3Client, { bucket: 'checkpoint', prefix: 'cdkd' });
  await backend.appendRollbackJournalSegment('S', 'us-east-1', segment(1, 'earlier'));
  await backend.appendRollbackJournalSegment('S', 'us-east-1', segment(2, 'mine'));
  const mine = isCheckpointSegment({ timestamps: new Set([1, 2]) } as never, 'mine');
  await backend.appendRollbackJournalSegment(
    'S',
    'us-east-1',
    segment(3, 'mine'),
    undefined,
    undefined,
    mine
  );
  const journal = await backend.loadRollbackJournal('S', 'us-east-1');
  expect(journal!.segments.map((s) => s.timestamp)).toEqual([1, 3]);
});

it('reports nothing dropped when the emptied journal could not be deleted', async () => {
  const client = new JournalS3(() => undefined).clientFor({ id: 'p', dead: false, deletesFailed: 0 });
  const backend = new S3StateBackend(client as S3Client, { bucket: 'checkpoint', prefix: 'cdkd' });
  const gone = vi.spyOn(backend, 'deleteRollbackJournal').mockResolvedValue(false);
  await backend.appendRollbackJournalSegment('S', 'us-east-1', segment(1, 'mine'));
  await expect(backend.dropRollbackJournalSegments('S', 'us-east-1', () => true)).resolves.toBe(0);
  gone.mockRestore();
  await expect(backend.dropRollbackJournalSegments('S', 'us-east-1', () => true)).resolves.toBe(1);
});

it('an earlier-attempt lookup leaves out this run’s checkpoint only', () => {
  const journal = { segments: [segment(1, 'earlier'), segment(1, 'mine'), segment(2, 'mine')] };
  const left = withoutOwnCheckpoint(
    journal as never,
    Object.assign(new JournalCheckpoint(), { timestamps: new Set([1]) }),
    'mine'
  );
  expect(left!.segments).toEqual([segment(1, 'earlier'), segment(2, 'mine')]);
});

it('supersedes the checkpoint when the journal at the start could not be read', () => {
  const engine = (parentStackInfo?: unknown) => ({
    journalSegmentsAtStart: undefined,
    journalCheckpoint: { timestamps: new Set([5]) } as never,
    options: { eventRecorder: { runId: 'mine' }, parentStackInfo },
  });
  const { runId: _mine, ...unnamed } = segment(3, '');
  const state = {
    supersededJournalSegments: [
      { timestamp: 2, runId: 'earlier' },
      { timestamp: 3 },
      { timestamp: 5, runId: 'mine' },
    ],
  };
  // What an earlier success stamped stays stamped, and its own entry is named once.
  expect(segmentsToSupersede(engine(), state)).toEqual([
    segment(2, 'earlier'),
    unnamed,
    segment(5, 'mine'),
  ]);
  expect(segmentsToSupersede(engine(), {})).toEqual([segment(5, 'mine')]);
  // A nested child's success leaves its segments to the root.
  expect(segmentsToSupersede(engine({}), {})).toBeUndefined();
});

it('a read sent before the replacement does not show the replaced checkpoint as an earlier attempt', () => {
  const checkpoint = new JournalCheckpoint();
  checkpoint.replaced.add(5);
  const journal = { segments: [segment(4, 'mine'), segment(5, 'mine')] };
  expect(withoutOwnCheckpoint(journal as never, checkpoint, 'mine')!.segments).toEqual([segment(4, 'mine')]);
});
