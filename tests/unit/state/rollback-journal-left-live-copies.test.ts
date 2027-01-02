/**
 * A segment's `leftLiveCopies` (#9767): written only when a rollback leaves a copy live by a
 * template's policy that state names nowhere, onto the segment below the one whose rollback left
 * it, and then at journalVersion 2, which a cdkd that would drop them on a rewrite refuses. FSx route evidence can require a newer reader.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { settleJournalAfterCleanRollback } from '../../../src/deployment/deploy-engine/rollback/settle.js';
import {
  appendRollbackJournalSegment,
  addRollbackJournalEvidence,
  popRollbackJournalSegment,
  dropRollbackJournalSegments,
  reduceRollbackJournalToFailedOperations,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import {
  leftLiveCopiesOf,
  noteLeftLive,
  noteRetainedCreate,
  type LeftLiveReader,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  leftLiveReadsWriter,
  newerLeftLiveCopies,
} from '../../../src/deployment/rollback-executor/left-live-reads.js';
import {
  LEFT_LIVE_COPIES_JOURNAL_VERSION,
  parseRollbackJournal,
  ROLLBACK_JOURNAL_BASE_VERSION,
  ROLLBACK_JOURNAL_VERSION,
  UnknownRollbackJournalVersionError,
  type RollbackJournal,
} from '../../../src/types/rollback-journal.js';

const V1 = `{
  "journalVersion": 1,
  "stackName": "S",
  "region": "us-east-1",
  "segments": [
    {
      "timestamp": 1,
      "reason": "no-rollback-failure",
      "initialDeploy": false,
      "operations": []
    },
    {
      "timestamp": 2,
      "reason": "no-rollback-failure",
      "initialDeploy": false,
      "operations": []
    }
  ]
}`;

const COPY = {
  logicalId: 'Queue',
  physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q-2',
  resourceType: 'AWS::SQS::Queue',
  reads: ['Dlq'],
};

function store(body: string) {
  const box = { body };
  const backend = {
    loadRollbackJournal: async () => parseRollbackJournal(box.body, 'S'),
    putRawObject: async (_key: string, text: string) => {
      box.body = text;
    },
    deleteRollbackJournal: async () => {
      box.body = '';
    },
    getRollbackJournalKey: () => 'k',
  };
  return { box, backend };
}

describe('FSx recovery evidence (#9925)', () => {
  it.each(['retained','pending','adoption','failed','ordinary'])('versions the journal when the last evidence is %s',async kind=>{
    const {box,backend} = store(V1);
    await popRollbackJournalSegment.call(backend as never, 'S','us-east-1',{},[],{},{},[COPY]);
    const previousState = {
      resourceType:'AWS::FSx::FileSystem',physicalId:'fs-1234',properties:{OpenZFSConfiguration:{DeploymentType:'MULTI_AZ_1'}},
      attributes:{},dependencies:[],
      ...(kind==='retained' && {retainedFsxRouteTableIds:[]}),
      ...(kind==='pending' && {unsettledItems:{'OpenZFSConfiguration.RouteTableIds':['rtb-a']}}),
    };
    const op = {logicalId:'Fs',resourceType:previousState.resourceType,physicalId:previousState.physicalId,
      changeType:'UPDATE' as const,previousState, ...(kind==='adoption' && {fsxRouteAdoption:true as const})};
    await appendRollbackJournalSegment.call(backend as never,'S','us-east-1',{
      timestamp:3,reason:'no-rollback-failure',initialDeploy:false,
      operations:kind==='failed'?[]:[op],
      ...(kind==='failed' && {failedOperations:[{...op,ownUpdateMarked:true}]}),
    });
    expect(parseRollbackJournal(box.body,'S').journalVersion).toBe(kind==='ordinary'?2:3);
    await popRollbackJournalSegment.call(backend as never,'S','us-east-1');
    const older = parseRollbackJournal(box.body,'S');
    expect(older.journalVersion).toBe(2);
    expect(older.segments[0]?.leftLiveCopies).toEqual([COPY]);
  });
  it.each([
    ['AWS::FSx::FileSystem','UPDATE',['no']],
    ['AWS::S3::Bucket','UPDATE',true],
    ['AWS::FSx::FileSystem','CREATE',true],
  ])('rejects an invalid adoption marker on %s %s', (resourceType, changeType, fsxRouteAdoption)=>{
    const body = JSON.parse(V1);
    body.segments[0].operations=[{logicalId:'Fs',resourceType,changeType,fsxRouteAdoption}];
    expect(()=>parseRollbackJournal(JSON.stringify(body),'S')).toThrow(/fsxRouteAdoption/);
  });
});

const THREE = JSON.stringify(
  {
    ...JSON.parse(V1),
    segments: [1, 2, 3].map((timestamp) => ({
      timestamp,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [],
    })),
  },
  null,
  2
);
const add = (backend: unknown, at: number, copies: readonly object[]) =>
  addRollbackJournalEvidence.call(backend as never, 'S', 'us-east-1', { leftLiveCopies: copies as never }, { timestamp: at });
const placed = (journal: RollbackJournal): unknown[] =>
  journal.segments.map((s) => (s.leftLiveCopies ?? []).map((c) => c.physicalId));

describe('rollback journal leftLiveCopies', () => {
  // The automatic rollback's copies go with its pop, in the same PUT: none when the journal goes.
  it('puts the copies a pop carries onto the segment it leaves on top', async () => {
    const { box, backend } = store(V1);
    expect(
      await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1', {}, [], {}, {}, [COPY])
    ).toBe(1);
    const journal = parseRollbackJournal(box.body, 'S');
    expect(journal.journalVersion).toBe(LEFT_LIVE_COPIES_JOURNAL_VERSION);
    expect(journal.segments[0]!.leftLiveCopies).toEqual([COPY]);
    expect(newerLeftLiveCopies(undefined, journal, journal.segments[0]!)).toEqual([COPY]);
    // The last pop removes the journal with them.
    expect(await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1', {}, [], {}, {}, [COPY])).toBe(0);
    expect(box.body).toBe('');
  });

  it('writes a v1 journal on a pop that carries no copy', async () => {
    const { box, backend } = store(V1);
    await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1', {}, [], {}, {}, []);
    expect(JSON.parse(box.body).journalVersion).toBe(ROLLBACK_JOURNAL_BASE_VERSION);
    expect(box.body).not.toContain('leftLiveCopies');
  });

  it('reads and writes a v1 journal byte for byte', async () => {
    expect(JSON.stringify(parseRollbackJournal(V1, 'S'), null, 2)).toBe(V1);
    const { box, backend } = store(V1);
    await addRollbackJournalEvidence.call(backend as never, 'S', 'us-east-1', { leftLiveReads: [] }, {
      timestamp: 2,
    });
    expect(box.body).toBe(V1);
    await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1');
    expect(box.body).not.toContain('leftLiveCopies');
    expect(JSON.parse(box.body).journalVersion).toBe(ROLLBACK_JOURNAL_BASE_VERSION);
  });

  it('saves copies onto the segment below at version 2, unions them, and carries them down each pop', async () => {
    const { box, backend } = store(THREE);
    await add(backend, 3, [COPY]);
    await add(backend, 3, [{ ...COPY, reads: ['Other'] }]);
    let journal = parseRollbackJournal(box.body, 'S');
    expect(journal.journalVersion).toBe(LEFT_LIVE_COPIES_JOURNAL_VERSION);
    expect(journal.segments.map((s) => s.leftLiveCopies)).toEqual([
      undefined,
      [{ ...COPY, reads: ['Dlq', 'Other'] }],
      undefined,
    ]);
    await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1');
    journal = parseRollbackJournal(box.body, 'S');
    expect(placed(journal)).toEqual([[], [COPY.physicalId]]);
    await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1');
    journal = parseRollbackJournal(box.body, 'S');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(placed(journal)).toEqual([[COPY.physicalId]]);
    expect(journal.journalVersion).toBe(2);
  });

  it.each([
    ['a drop of the segment that holds them', (b: unknown) =>
      dropRollbackJournalSegments.call(b as never, 'S', 'us-east-1', (s) => s.timestamp <= 2)],
    ['the reduction after a deploy', (b: unknown) =>
      reduceRollbackJournalToFailedOperations.call(b as never, 'S', 'us-east-1', () => true)],
  ])('returns the journal to version 1 once %s leaves no copy', async (_label, remove) => {
    const { box, backend } = store(THREE);
    await add(backend, 2, [COPY]);
    expect(JSON.parse(box.body).journalVersion).toBe(LEFT_LIVE_COPIES_JOURNAL_VERSION);
    // The reduction keeps only segments with failed ops: give the newest one.
    const raw = JSON.parse(box.body);
    raw.segments[2].failedOperations = [
      { logicalId: 'F', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic', provisionedBy: 'sdk', physicalId: 'f-1' },
    ];
    box.body = JSON.stringify(raw, null, 2);
    await remove(backend);
    const journal = JSON.parse(box.body);
    expect(journal.segments.map((s: { timestamp: number }) => s.timestamp)).toEqual([3]);
    expect(box.body).not.toContain('leftLiveCopies');
    expect(journal.journalVersion).toBe(ROLLBACK_JOURNAL_BASE_VERSION);
  });

  it('offers copies no older segment takes only once, and warns of none', async () => {
    const add = vi.fn(async () => false);
    const warn = vi.fn();
    const writer = leftLiveReadsWriter({ addRollbackJournalEvidence: add }, 'S', 'us-east-1', { warn });
    writer.at({ timestamp: 1 });
    for (let i = 0; i < 3; i++) expect(await writer.write([], [COPY])).toBe(true);
    expect(add).toHaveBeenCalledTimes(1);
    expect(writer.savedCopies()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers that the oldest segment has no segment below to hold its copies', async () => {
    const { backend } = store(V1);
    expect(await add(backend, 1, [COPY])).toBe(false);
    expect(await add(backend, 1, [])).toBe(true);
  });

  it('saves nothing as the oldest segment leaves: the journal goes with it', async () => {
    const { box, backend } = store(V1);
    await add(backend, 1, [COPY]);
    expect(box.body).toBe(V1);
  });

  it('keeps reads unknown once any save says so', async () => {
    const { box, backend } = store(V1);
    for (const copy of [COPY, { ...COPY, reads: undefined, readsUnknown: true as const }]) {
      await add(backend, 2, [copy]);
    }
    expect(parseRollbackJournal(box.body, 'S').segments[0]!.leftLiveCopies).toEqual([
      { logicalId: COPY.logicalId, physicalId: COPY.physicalId, resourceType: COPY.resourceType, readsUnknown: true },
    ]);
  });

  it('is refused by a cdkd that reads only version 1, with the upgrade named', () => {
    // An older cdkd's ceiling is the base version: the same check as for any newer journal.
    expect(LEFT_LIVE_COPIES_JOURNAL_VERSION).toBeGreaterThan(ROLLBACK_JOURNAL_BASE_VERSION);
    const bumped = JSON.stringify({ ...JSON.parse(V1), journalVersion: ROLLBACK_JOURNAL_VERSION + 1 });
    expect(() => parseRollbackJournal(bumped, 'S')).toThrow(UnknownRollbackJournalVersionError);
    expect(() => parseRollbackJournal(bumped, 'S')).toThrow(/Upgrade cdkd to roll this stack back/);
  });

  it.each<[string, number, unknown]>([
    ['in a version 1 journal', 1, [COPY]],
    ['not an array', 2, {}],
    ['without a physical id', 2, [{ ...COPY, physicalId: '' }]],
    ['with reads that are not ids', 2, [{ ...COPY, reads: [1] }]],
  ])('refuses leftLiveCopies %s', (_label, journalVersion, copies) => {
    const body = JSON.parse(V1);
    body.journalVersion = journalVersion;
    body.segments[0].leftLiveCopies = copies;
    expect(() => parseRollbackJournal(JSON.stringify(body), 'S')).toThrow(/segments\[0\]\.leftLiveCopies/);
  });

  it('saves only the copies a template policy kept that no record or row names', () => {
    const record = { physicalId: COPY.physicalId, resourceType: COPY.resourceType, properties: {}, dependencies: ['Dlq'] };
    const left: LeftLiveReader[] = [
      { logicalId: 'Queue', record, byPolicy: true, retained: true },
      { logicalId: 'Waiting', record: { ...record, physicalId: 'w-1' }, retained: true, waiting: true },
      { logicalId: 'Recorded', record: { ...record, physicalId: 'r-1' }, retained: true },
      { logicalId: 'Attempt', record: { ...record, physicalId: 'a-1' }, retained: true, attempt: true },
      { logicalId: 'Unknown', record: { ...record, physicalId: 'u-1' }, retained: true, readsUnknown: true },
      // A failure's copy and an `--orphan`'s: the journal's left-live reads hold what they read.
      { logicalId: 'Failed', record: { ...record, physicalId: 'f-1' } },
      { logicalId: 'Orphaned', record: { ...record, physicalId: 'o-1' }, byPolicy: true },
      // A seed is the journal's until its entry leaves.
      { logicalId: 'Seeded', record: { ...record, physicalId: 's-1' }, retained: true, seeded: true },
      // A completed op's step kept it: saved at once.
      { logicalId: 'Step', record: { ...record, physicalId: 't-1' }, retained: true, stepKept: true },
    ];
    const recorded = { Recorded: { ...record, physicalId: 'r-1' } };
    expect(leftLiveCopiesOf(left, recorded, [], true).map((c) => c.logicalId)).toEqual([
      'Queue',
      'Unknown',
      'Seeded',
      'Step',
    ]);
    expect(leftLiveCopiesOf(left, recorded, [], true)[1]).toEqual({
      logicalId: 'Unknown',
      physicalId: 'u-1',
      resourceType: COPY.resourceType,
      readsUnknown: true,
    });
    // Before the entry leaves, only what no journaled op derives again.
    expect(leftLiveCopiesOf(left, recorded).map((c) => c.logicalId)).toEqual(['Step']);
  });

  it('keeps a copy kept by a template policy, whatever a later note of it says', () => {
    const record = { physicalId: COPY.physicalId, resourceType: COPY.resourceType, properties: {}, dependencies: ['Dlq'] };
    const left: LeftLiveReader[] = [];
    noteLeftLive(left, [{ logicalId: 'Queue', record, byPolicy: true, retained: true }]);
    noteLeftLive(left, [{ logicalId: 'Queue', record }]);
    expect(left[0]?.byPolicy).toBeUndefined();
    expect(leftLiveCopiesOf(left, {}, [], true)).toEqual([COPY]);
  });

  // Contained by position: a copy binds the segment it sits on and every older one, never one
  // above it, whatever the clocks say.
  it.each([
    ['the segment it sits on', 5, 1],
    ['an older segment, though its clock reads later', 9, 1],
    ['a newer segment, though its clock reads earlier', 1, 0],
  ])('counts a copy for %s', (_label, timestamp, expected) => {
    // Oldest first.
    const journal = { segments: [{ timestamp: 9 }, { timestamp: 5, leftLiveCopies: [COPY] }, { timestamp: 1 }] };
    expect(newerLeftLiveCopies(undefined, journal, { timestamp })).toHaveLength(expected);
  });

  it('counts a segment appended after the pop as above the copies', async () => {
    const { box, backend } = store(V1);
    await popRollbackJournalSegment.call(backend as never, 'S', 'us-east-1', {}, [], {}, {}, [COPY]);
    const appended = JSON.parse(box.body);
    appended.segments.push({ timestamp: 0, reason: 'auto-rollback-clean', initialDeploy: false, operations: [] });
    box.body = JSON.stringify(appended);
    const journal = parseRollbackJournal(box.body, 'S');
    expect(newerLeftLiveCopies(undefined, journal, journal.segments[0]!)).toHaveLength(1);
    expect(newerLeftLiveCopies(undefined, journal, journal.segments[1]!)).toHaveLength(0);
  });

  it('reads a version 2 copy that names no reads as reading anything', () => {
    const { reads: _reads, ...bare } = COPY;
    const body = JSON.parse(V1);
    body.journalVersion = 2;
    body.segments[0].leftLiveCopies = [bare];
    expect(parseRollbackJournal(JSON.stringify(body), 'S').segments[0]!.leftLiveCopies).toEqual([
      { ...bare, readsUnknown: true },
    ]);
  });

  it.each([
    ['the reads its op journaled', ['Dlq'], { reads: ['Dlq'] }],
    ['unknown reads where its op journaled none', undefined, { readsUnknown: true }],
  ])('saves a kept failed create no record names with %s', (_label, reads, expected) => {
    const left: LeftLiveReader[] = [];
    noteRetainedCreate(
      left,
      {
        logicalId: 'Queue',
        changeType: 'CREATE',
        resourceType: COPY.resourceType,
        physicalId: COPY.physicalId,
        ...(reads !== undefined && { reads }),
      },
      undefined
    );
    // Its failed op derives it again on a re-run: saved as its entry leaves.
    expect(leftLiveCopiesOf(left, {})).toEqual([]);
    expect(leftLiveCopiesOf(left, {}, [], true)).toEqual([
      { logicalId: 'Queue', physicalId: COPY.physicalId, resourceType: COPY.resourceType, ...expected },
    ]);
  });
});

describe('the automatic rollback hands its copies to the pop (#9767)', () => {
  const settle = async (remaining: number, copies: readonly (typeof COPY)[], fail = false) => {
    const pop = vi.fn(async () => {
      if (fail) throw new Error('S3 down');
      return remaining;
    });
    const warn = vi.fn();
    const deps = {
      stateBackend: { popRollbackJournalSegment: pop },
      stackRegion: 'us-east-1',
      logger: { warn, debug: vi.fn(), info: vi.fn() },
      options: {},
    };
    const settled = await settleJournalAfterCleanRollback(
      deps as never,
      'S',
      [],
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      copies
    );
    return { pop, warn, settled };
  };

  it('pops with the copies in the same call, and names each when the journal stays', async () => {
    const { pop, warn, settled } = await settle(1, [COPY]);
    expect(settled).toBe(true);
    expect(pop).toHaveBeenCalledTimes(1);
    expect(pop.mock.calls[0]).toEqual(['S', 'us-east-1', {}, undefined, {}, {}, [COPY]]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('is no longer managed by cdkd'),
    ]);
  });

  it('names none when the pop removed the journal, and none without copies', async () => {
    expect((await settle(0, [COPY])).warn).not.toHaveBeenCalled();
    const { pop, warn } = await settle(1, []);
    expect(pop.mock.calls[0]).toEqual(['S', 'us-east-1']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the segment, and so its copies, when the pop fails', async () => {
    const { settled, warn } = await settle(1, [COPY], true);
    expect(settled).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
