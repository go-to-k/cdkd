/**
 * go-to-k/cdkd#9741: a journal an older cdkd wrote (version 1) is read and continued unchanged.
 * `fixtures/rollback-journal-v1-main.json` is what main's writer (before #9741) PUT at each step of
 * `_journal-v1-scenario.ts`; while no re-create token exists the current writer must make the same
 * S3 calls and PUT the same bytes, and a v1 journal becomes v2 only in the PUT adding a token.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-region-resolver.js', async (orig) => ({
  ...(await orig<object>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '999999999999' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

import { memoryBucket, runJournalScenario, type ScenarioStep } from './_journal-v1-scenario.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import {
  parseRollbackJournal,
  TOKEN_JOURNAL_VERSION,
  UnknownRollbackJournalVersionError,
} from '../../../src/types/rollback-journal.js';

const MAIN: ScenarioStep[] = JSON.parse(
  readFileSync(new URL('./fixtures/rollback-journal-v1-main.json', import.meta.url), 'utf8')
);
const KEY = 'cdkd/S/us-east-1/rollback-journal.json';

describe('a journal from before re-create tokens (#9741)', () => {
  it('every write makes the S3 calls and PUTs the bytes main does', async () => {
    const steps = await runJournalScenario();
    expect(steps.map((s) => s.step)).toEqual(MAIN.map((s) => s.step));
    for (const [i, step] of steps.entries()) {
      expect({ step: step.step, calls: step.calls }).toEqual({
        step: MAIN[i]!.step,
        calls: MAIN[i]!.calls,
      });
      expect({ step: step.step, journal: step.journal }).toEqual({
        step: MAIN[i]!.step,
        journal: MAIN[i]!.journal,
      });
    }
  });

  it.each(MAIN.filter((s) => s.journal !== null).map((s) => [s.step, s.journal!] as const))(
    'main wrote it at "%s": it reads as version 1 with no proven link',
    (_step, body) => {
      const journal = parseRollbackJournal(body, 'S');
      expect(journal.journalVersion).toBe(1);
      expect(journal.segments.every((s) => s.provenCopies === undefined)).toBe(true);
    }
  );

  it('a v1 journal main left mid-rollback stays v1 through a write, and turns v2 only in the PUT adding a token', async () => {
    const midRollback = MAIN.find((s) => s.step === 'S: mark imported')!.journal!;
    const { client, objects } = memoryBucket();
    objects.set(KEY, midRollback);
    const backend = new S3StateBackend(client, { bucket: 'state-bucket', prefix: 'cdkd' });
    await backend.setRollbackJournalFailedOperations('S', 'us-east-1', []);
    expect(objects.get(KEY)).toBe(JSON.stringify(JSON.parse(midRollback), null, 2));
    await backend.addRollbackJournalEvidence(
      'S',
      'us-east-1',
      { provenCopies: { U: { 'topic-u': { to: 'topic-u2', token: 't1' } } } },
      { timestamp: 2, runId: 'run-2' }
    );
    const after = JSON.parse(objects.get(KEY)!);
    expect(after.journalVersion).toBe(2);
    expect(after.segments.at(-1).provenCopies).toEqual({
      U: { 'topic-u': { to: 'topic-u2', token: 't1' } },
    });
    // The pop carries the link to the older segment, whose re-run must still see the copy.
    await backend.popRollbackJournalSegment('S', 'us-east-1');
    const popped = JSON.parse(objects.get(KEY)!);
    expect(popped.journalVersion).toBe(2);
    expect(popped.segments.at(-1).provenCopies).toEqual({
      U: { 'topic-u': { to: 'topic-u2', token: 't1' } },
    });
  });

  it('a journal newer than this cdkd reads is refused with the cause and the next step', () => {
    const body = JSON.stringify({
      ...JSON.parse(MAIN[0]!.journal!),
      journalVersion: TOKEN_JOURNAL_VERSION + 1,
    });
    expect(() => parseRollbackJournal(body, 'S')).toThrow(UnknownRollbackJournalVersionError);
    expect(() => parseRollbackJournal(body, 'S')).toThrow(
      `Rollback journal for 'S' has journalVersion ${TOKEN_JOURNAL_VERSION + 1}, but this cdkd only understands up to ${TOKEN_JOURNAL_VERSION}. Upgrade cdkd to roll this stack back.`
    );
  });
});
