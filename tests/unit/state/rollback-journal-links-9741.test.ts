/**
 * go-to-k/cdkd#9741: a re-create link's identity goes in a segment field an older cdkd ignores
 * (`recreatedLinks`), so the journal stays version 1. `fixtures/rollback-journal-v1-main.json` is
 * what main's writer PUT at each step of `_journal-v1-scenario.ts`: with no link the current
 * writer makes the same S3 calls and PUTs the same bytes. `fixtures/rollback-journal-links-main.json`
 * is what main's parser and writers did with a body holding the new field.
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
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';

const MAIN: ScenarioStep[] = JSON.parse(
  readFileSync(new URL('./fixtures/rollback-journal-v1-main.json', import.meta.url), 'utf8')
);
const MAIN_ON_LINKS: {
  journal: string;
  parsedLinks: unknown;
  afterEvidence: unknown;
  afterPop: unknown;
} = JSON.parse(
  readFileSync(new URL('./fixtures/rollback-journal-links-main.json', import.meta.url), 'utf8')
);
const KEY = 'cdkd/S/us-east-1/rollback-journal.json';
const LINK = { from: 'topic-u', to: 'topic-u2', identity: 'AROAEXAMPLE1', replacedIdentity: 'AROAEXAMPLE0' };

describe('re-create links in the journal (#9741)', () => {
  it('with no link, every write makes the S3 calls and PUTs the bytes main does', async () => {
    const steps = await runJournalScenario();
    expect(steps.map((s) => s.step)).toEqual(MAIN.map((s) => s.step));
    for (const [i, step] of steps.entries()) {
      expect({ step: step.step, calls: step.calls, journal: step.journal }).toEqual({
        step: MAIN[i]!.step,
        calls: MAIN[i]!.calls,
        journal: MAIN[i]!.journal,
      });
    }
  });

  it.each(MAIN.filter((s) => s.journal !== null).map((s) => [s.step, s.journal!] as const))(
    'main wrote it at "%s": it reads as version 1 with no link',
    (_step, body) => {
      const journal = parseRollbackJournal(body, 'S');
      expect(journal.journalVersion).toBe(1);
      expect(journal.segments.every((s) => s.recreatedLinks === undefined)).toBe(true);
    }
  );

  it('a link is saved, carried by the pop, and the journal stays version 1', async () => {
    const midRollback = MAIN.find((s) => s.step === 'S: mark imported')!.journal!;
    const { client, objects } = memoryBucket();
    objects.set(KEY, midRollback);
    const backend = new S3StateBackend(client, { bucket: 'state-bucket', prefix: 'cdkd' });
    await backend.addRollbackJournalEvidence(
      'S',
      'us-east-1',
      { recreatedCopies: { U: { 'topic-u': 'topic-u2' } }, recreatedLinks: { U: [LINK] } },
      { timestamp: 2, runId: 'run-2' }
    );
    await backend.addRollbackJournalEvidence(
      'S',
      'us-east-1',
      { recreatedLinks: { U: [LINK, { ...LINK, to: 'topic-u3', identity: 'AROAEXAMPLE3' }] } },
      { timestamp: 2, runId: 'run-2' }
    );
    const after = JSON.parse(objects.get(KEY)!);
    expect(after.journalVersion).toBe(1);
    // Unioned: a second link from one id is another hop, never one in place of the first.
    expect(after.segments.at(-1).recreatedLinks).toEqual({
      U: [LINK, { ...LINK, to: 'topic-u3', identity: 'AROAEXAMPLE3' }],
    });
    await backend.popRollbackJournalSegment('S', 'us-east-1');
    const popped = JSON.parse(objects.get(KEY)!);
    expect(popped.journalVersion).toBe(1);
    expect(popped.segments.at(-1).recreatedLinks.U).toContainEqual(LINK);
  });

  it('main read the new field without refusing, and what its writers kept of it is pinned', () => {
    // Main's parser accepted the body: an older cdkd ignores the field and acts on its
    // `recreatedCopies` as before, which this change cannot reach.
    expect(MAIN_ON_LINKS.parsedLinks).toEqual({ U: [LINK] });
    expect(parseRollbackJournal(MAIN_ON_LINKS.journal, 'S').segments[0]!.recreatedLinks).toEqual({
      U: [LINK],
    });
    // Its evidence write overwrote the pair and kept the link; its pop dropped the link. Either way
    // the link names the copy its own create made, checked by identity, or is gone: a skip.
    expect(MAIN_ON_LINKS.afterEvidence).toEqual({
      recreatedCopies: { U: { 'topic-u': 'topic-u9' } },
      recreatedLinks: { U: [LINK] },
    });
    expect(MAIN_ON_LINKS.afterPop).toEqual({
      recreatedCopies: { U: { 'topic-u': 'topic-u9' } },
      recreatedLinks: null,
    });
  });

  it('refuses a malformed link field with the cause', () => {
    const body = JSON.parse(MAIN_ON_LINKS.journal);
    body.segments[0].recreatedLinks = { U: [{ from: 'topic-u' }] };
    expect(() => parseRollbackJournal(JSON.stringify(body), 'S')).toThrow(/recreatedLinks must map/);
  });
});
