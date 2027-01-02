/**
 * go-to-k/cdkd#9977: one write puts a deploy's last segment in the place of the one it journaled
 * before its credentials expire.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import { expect, it, vi } from 'vite-plus/test';
import { isCheckpointSegment } from '../../../src/deployment/deploy-engine/execute/journal-checkpoint.js';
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
