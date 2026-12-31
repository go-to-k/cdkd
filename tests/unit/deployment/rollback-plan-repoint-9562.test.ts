/**
 * go-to-k/cdkd#9562: a reversal that re-creates a copy under a new physical id moves every reader
 * of the copy it replaced, and a custom resource's update may then move its own id, whose Delete the
 * run sends. Each case runs the real plan and the real replay and checks the plan names that delete.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { previewNestedChildRevert } from '../../../src/cli/commands/rollback/preview.js';
import { PlanWalk, newVisit, rowKeys } from '../../../src/cli/commands/rollback/preview-walk.js';
import { previewNestedChildRevert as mainPreviewNestedChildRevert } from './_main-plan/preview.js';
import { PlannedGate } from '../../../src/cli/commands/rollback/preview-left-live.js';
import { restoredFingerprint } from '../../../src/state/newer-ids.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';
import {
  PLAIN_READER_TYPE,
  READER_TYPE,
  namedMovedOff,
  planText,
  reader,
  repointLine,
  expectOnlyAdded,
  replacedX,
  runReplay,
  unchangedReader,
  upstream,
  type Journal,
} from './_repoint-plan-harness.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const MOVED_OFF = 'the one it moves off is deleted';

describe('the plan shows the deletes a re-point sends (#9562)', () => {
  it('a custom resource outside the journal: listed, with the delete of the id it moves off', async () => {
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: { X: upstream('x-new-2', 'new'), Reader: reader('reader-old', 'x-old-1') },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'x-fresh-3',
      movesTo: { Reader: 'reader-new' },
    });
    expect(outcome.deleted).toEqual(expect.arrayContaining(['X:x-new-2', 'Reader:reader-old']));
    const shown = await planText(journal);
    expect(namedMovedOff(shown, 'Reader')).toBe(true);
    expect(repointLine(shown, 'Reader')).toContain('restores for X');
  });

  it('a journaled reader the deploy left unchanged is no longer "already reverted"', async () => {
    const r = reader('reader-old', 'x-old-1');
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('Reader', r)] }],
      state: { X: upstream('x-new-2', 'new'), Reader: r },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'x-fresh-3',
      movesTo: { Reader: 'reader-new' },
    });
    expect(outcome.deleted).toContain('Reader:reader-old');
    const shown = await planText(journal);
    expect(shown).not.toMatch(/skip +Reader\b[^\n]*already reverted/);
    expect(namedMovedOff(shown, 'Reader')).toBe(true);
  });

  it("an older segment's journaled reader is classified against the newer reversal's move", async () => {
    const r = reader('reader-old', 'x-old-1');
    const journal: Journal = {
      segments: [{ ops: [unchangedReader('Reader', r)] }, { ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: { X: upstream('x-new-2', 'new'), Reader: r },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'x-fresh-3',
      movesTo: { Reader: 'reader-new' },
    });
    expect(outcome.deleted).toContain('Reader:reader-old');
    const shown = await planText(journal);
    expect(shown).not.toMatch(/skip +Reader\b[^\n]*already reverted/);
    expect(shown.split('\n').filter((l) => l.includes(MOVED_OFF) && l.includes(' Reader ')).length).toBeGreaterThan(0);
  });

  it("a failed replacement's re-create of the old copy it deleted re-points that copy's readers", async () => {
    const failed: FailedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'x-old-1',
      previousState: upstream('x-old-1', 'old'),
      attemptedProperties: { Tag: 'new' },
      oldDeletedBeforeCreate: true,
    } as FailedOperation;
    const journal: Journal = {
      segments: [{ ops: [], failed: [failed] }],
      state: { X: upstream('x-old-1', 'old'), Reader: reader('reader-old', 'x-old-1') },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'x-fresh-3',
      movesTo: { Reader: 'reader-new' },
    });
    expect(outcome.deleted).toContain('Reader:reader-old');
    const shown = await planText(journal);
    expect(namedMovedOff(shown, 'Reader')).toBe(true);
  });

  it('a reader that is not a custom resource is listed as an update, with no delete', async () => {
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: {
        X: upstream('x-new-2', 'new'),
        Param: reader('param-1', 'x-old-1', PLAIN_READER_TYPE),
      },
    };
    const outcome = await runReplay(journal, { recreatedId: 'x-fresh-3' });
    expect(outcome.updated).toContain('Param');
    const line = repointLine(await planText(journal), 'Param');
    expect(line).toBeDefined();
    expect(line).not.toContain(MOVED_OFF);
  });

  it('a resource recording no dependency on what moves is not listed', async () => {
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: {
        X: upstream('x-new-2', 'new'),
        Other: { ...reader('other-1', 'x-old-1'), dependencies: [] },
      },
    };
    const outcome = await runReplay(journal, { recreatedId: 'x-fresh-3', movesTo: { Other: 'o-2' } });
    expect(outcome.updated).not.toContain('Other');
    expect(repointLine(await planText(journal), 'Other')).toBeUndefined();
  });

  it('a re-create answering the old id again moves nothing; the plan still names the delete it may send', async () => {
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: { X: upstream('x-new-2', 'new'), Reader: reader('reader-old', 'x-old-1') },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'x-old-1',
      movesTo: { Reader: 'reader-new' },
    });
    expect(outcome.deleted).not.toContain('Reader:reader-old');
    expect(namedMovedOff(await planText(journal), 'Reader')).toBe(true);
  });

  it("a nested child's plan lists the readers its reversal re-points, as its revert replays them", async () => {
    const r = reader('reader-old', 'x-old-1');
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('Reader', r)] }],
      state: { X: upstream('x-new-2', 'new'), Reader: r, Outside: reader('outside-1', 'x-old-1') },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'x-fresh-3',
      movesTo: { Reader: 'reader-new', Outside: 'outside-2' },
    });
    expect(outcome.deleted).toEqual(
      expect.arrayContaining(['Reader:reader-old', 'Outside:outside-1'])
    );
    const segments = journal.segments.map(({ ops }, i) => ({
      timestamp: i + 1,
      runId: 'r1',
      operations: ops,
      reason: 'nested-pending-parent',
      initialDeploy: false,
    }));
    const lines = await previewNestedChildRevert(
      {
        getState: vi.fn(async () => ({
          state: {
            version: 10,
            stackName: 'P~C',
            region: 'us-east-1',
            outputs: {},
            lastModified: 0,
            resources: structuredClone(journal.state),
          },
        })),
        ...rollbackJournalFake({
          loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
        }),
      } as never,
      'P~C',
      'us-east-1',
      'r1',
      false
    );
    const shown = lines.map((line) => line.replace(/^ {4}/, '')).join('\n');
    expect(namedMovedOff(shown, 'Reader')).toBe(true);
    expect(namedMovedOff(shown, 'Outside')).toBe(true);
  });

  it("an in-place revert minting a new revision moves its journaled readers too", async () => {
    const arn = (n: number) => `arn:aws:batch:us-east-1:1:job-definition/jd:${n}`;
    const jobDef = (n: number): ResourceState => ({
      physicalId: 'jd',
      resourceType: 'AWS::Batch::JobDefinition',
      properties: { Revision: n },
      attributes: { JobDefinitionArn: arn(n) },
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const r = { ...reader('reader-old', arn(1)), dependencies: ['G'] };
    const revert = {
      logicalId: 'G',
      changeType: 'UPDATE',
      resourceType: 'AWS::Batch::JobDefinition',
      provisionedBy: 'sdk',
      physicalId: 'jd',
      properties: { Revision: 2 },
      previousState: jobDef(1),
    } as unknown as CompletedOperation;
    const journal: Journal = {
      segments: [{ ops: [revert, unchangedReader('Reader', r)] }],
      state: { G: jobDef(2), Reader: r },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'unused',
      movesTo: { Reader: 'reader-new' },
      updateAttributes: { G: { JobDefinitionArn: arn(3) } },
    });
    expect(outcome.deleted).toContain('Reader:reader-old');
    const shown = await planText(journal);
    expect(shown).not.toMatch(/skip +Reader\b[^\n]*already reverted/);
    expect(namedMovedOff(shown, 'Reader')).toBe(true);
  });

  it("a re-run over a failed replacement's already re-created old copy re-points its readers again", async () => {
    const failed = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'x-old-1',
      previousState: upstream('x-old-1', 'old'),
      attemptedProperties: { Tag: 'new' },
      oldDeletedBeforeCreate: true,
    } as FailedOperation;
    const journal: Journal = {
      segments: [{ ops: [], failed: [failed] }],
      state: { X: upstream('x-fresh-3', 'old'), Reader: reader('reader-old', 'x-old-1') },
    };
    const outcome = await runReplay(journal, {
      recreatedId: 'unused',
      movesTo: { Reader: 'reader-new' },
    });
    expect(outcome.deleted).toEqual(['Reader:reader-old']);
    expect(namedMovedOff(await planText(journal), 'Reader')).toBe(true);
  });

  it("a newer reader's refusal of an older segment may not hold once a move may reach a reader", async () => {
    const a = (tag: string): ResourceState => ({ ...upstream('a-1', tag), dependencies: [] });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new' },
      previousState: a('old'),
    } as unknown as CompletedOperation;
    const t = { ...reader('t-1', 'x-old-1'), dependencies: ['X', 'A'] };
    const journal: Journal = {
      segments: [
        { ops: [inPlaceA] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: { X: upstream('x-new-2', 'new'), A: a('new'), T: t },
    };
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: T,/);
    expect(shown).not.toMatch(/^ {4}REFUSED:/m);
    expect(shown.slice(shown.indexOf('Segment 1/2'))).toMatch(/decided at run time\) A\b[^\n]*may revert it/);
  });

  it('a failed update that may have removed its own resource moves its readers', async () => {
    const failedX = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'cc-api',
      physicalId: 'x-old-1',
      previousState: upstream('x-old-1', 'old'),
      attemptedProperties: { Tag: 'new' },
      ownUpdateMarked: true,
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [{ ops: [], failed: [failedX] }],
      state: { X: upstream('x-old-1', 'old'), Reader: reader('reader-old', 'x-old-1') },
      revertFailed: true,
    };
    expect(namedMovedOff(await planText(journal), 'Reader')).toBe(true);
  });

  it('a dependency a nested revert puts back counts', async () => {
    const journal: Journal = {
      segments: [
        { ops: [replacedX('x-old-1', 'x-new-2')], previousDependencies: { Reader: ['X'] } },
      ],
      state: {
        X: upstream('x-new-2', 'new'),
        Reader: { ...reader('reader-old', 'x-old-1'), dependencies: [] },
      },
    };
    expect(namedMovedOff(await planText(journal), 'Reader')).toBe(true);
  });

  it("a nested child's newer-reader refusal may not hold once a move may reach a reader", async () => {
    const a = (tag: string): ResourceState => ({ ...upstream('a-1', tag), dependencies: [] });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new' },
      previousState: a('old'),
    } as unknown as CompletedOperation;
    const t = { ...reader('t-1', 'x-old-1'), dependencies: ['X', 'A'] };
    const segment = (timestamp: number, operations: CompletedOperation[]) => ({
      timestamp,
      runId: 'r1',
      operations,
      reason: 'nested-pending-parent',
      initialDeploy: false,
    });
    const lines = await previewNestedChildRevert(
      {
        getState: vi.fn(async () => ({
          state: {
            version: 10,
            stackName: 'P~C',
            region: 'us-east-1',
            outputs: {},
            lastModified: 0,
            resources: { X: upstream('x-new-2', 'new'), A: a('new'), T: t },
          },
        })),
        ...rollbackJournalFake({
          loadRollbackJournal: vi.fn().mockResolvedValue({
            segments: [segment(1, [inPlaceA]), segment(2, [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)])],
          }),
        }),
      } as never,
      'P~C',
      'us-east-1',
      'r1',
      false
    );
    const shown = lines.join('\n');
    expect(shown).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: T,/);
    expect(shown).toMatch(/decided at run time\) A\b[^\n]*may revert it/);
  });

  it('a policy-only row a move reaches no longer claims it sends nothing', async () => {
    const r = { ...reader('reader-old', 'x-old-1'), deletionPolicy: 'Delete' } as ResourceState;
    const policyOnly = {
      ...unchangedReader('Reader', r),
      previousState: { ...structuredClone(r), deletionPolicy: 'Retain' },
    } as unknown as CompletedOperation;
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), policyOnly] }],
      state: { X: upstream('x-new-2', 'new'), Reader: r },
    };
    const shown = await planText(journal);
    expect(shown).not.toMatch(/Reader \(Custom::Reader\) \[DeletionPolicy[^\n]*no AWS call/);
    expect(namedMovedOff(shown, 'Reader')).toBe(true);
  });

  it("an older segment's op a move reaches, which a newer resource reads, may be refused", async () => {
    const a = (tag: string): ResourceState => ({ ...upstream('a-1', tag), dependencies: ['X'], properties: { Tag: tag, Ref: 'x-old-1' } });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new', Ref: 'x-old-1' },
      previousState: a('old'),
    } as unknown as CompletedOperation;
    const t = { ...upstream('t-1', 'new'), dependencies: ['A'] };
    const journal: Journal = {
      segments: [
        { ops: [inPlaceA] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: { X: upstream('x-new-2', 'new'), A: a('new'), T: t },
    };
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time/);
    expect(shown.slice(shown.indexOf('Segment 1/2'))).toMatch(/decided at run time\) A\b/);
  });

  it('names a refusal a move may trip past a row decided at run time too', async () => {
    const t = { ...reader('t-1', 'x-old-1'), dependencies: ['X', 'F'] };
    const failedF = {
      logicalId: 'F',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      attemptedProperties: { Tag: 'new' },
    } as FailedOperation;
    const runtimeY = replacedX('y-old-1', 'y-new-2', { logicalId: 'Y', oldResourceMaySurvive: 'deferred' });
    const journal: Journal = {
      segments: [
        { ops: [], failed: [failedF] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t), runtimeY] },
      ],
      state: { X: upstream('x-new-2', 'new'), Y: upstream('y-new-2', 'new'), T: t, F: upstream('f-other', 'new') },
      revertFailed: true,
    };
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time: a resource this rollback may move/);
    // The failed row's own label stays beside its worst case.
    expect(shown).toMatch(/decided at run time\) F \(/);
    expect(shown).toMatch(/^ {2}- (?!\()\S+ +F \(/m);
  });

  it('a moved replacement past a row decided at run time keeps its moved-id delete', async () => {
    const r = reader('reader-old', 'x-old-1');
    const stale = { ...unchangedReader('Reader', r), physicalId: 'reader-elsewhere' } as CompletedOperation;
    const runtimeY = replacedX('y-old-1', 'y-new-2', { logicalId: 'Y', oldResourceMaySurvive: 'deferred' });
    const journal: Journal = {
      segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), stale, runtimeY] }],
      state: { X: upstream('x-new-2', 'new'), Y: upstream('y-new-2', 'new'), Reader: r },
    };
    const shown = await planText(journal);
    expect(shown).toMatch(/decided at run time\) Reader \(Custom::Reader\) — if what the rollback restores[^\n]*moves off/);
    // A skip the move makes false is not shown beside its worst case; Y's own label is.
    expect(shown).not.toMatch(/- skip +Reader\b/);
    expect(shown).toMatch(/^ {2}- reverse-replace X\b/m);
  });

  it('a failed op journaled without its attempted properties is still seeded by its pass', async () => {
    const failedX = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'cc-api',
      physicalId: 'x-old-1',
      previousState: upstream('x-old-1', 'old'),
      ownUpdateMarked: true,
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [{ ops: [], failed: [failedX] }],
      state: { X: upstream('x-old-1', 'old'), Reader: reader('reader-old', 'x-old-1') },
      revertFailed: true,
    };
    expect(namedMovedOff(await planText(journal), 'Reader')).toBe(true);
  });

  it("a failed custom resource's revert moving it back onto an older CREATE's id shows that delete", async () => {
    const r0 = reader('r-0', 'old-target');
    const create = { ...unchangedReader('R', r0), changeType: 'CREATE', previousState: undefined } as unknown as CompletedOperation;
    const failedR = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: r0.resourceType,
      provisionedBy: 'sdk',
      physicalId: 'r-1',
      previousState: structuredClone(r0),
      attemptedProperties: { ...r0.properties, Target: 'new-target' },
    } as FailedOperation;
    const journal: Journal = {
      segments: [{ ops: [create] }, { ops: [], failed: [failedR] }],
      state: { R: { ...reader('r-1', 'new-target'), dependencies: [] } },
      revertFailed: true,
    };
    const outcome = await runReplay(journal, { recreatedId: 'unused', movesTo: { R: 'r-0' } });
    expect(outcome.deleted).toContain('R:r-0');
    const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
    expect(older).toMatch(/decided at run time\) R \([^\n]*may delete it/);
  });

  describe('a reversal the plan holds', () => {
    // A listed copy reads H: its delete-first reversal is held (#9446), so it moves nothing.
    const heldH = replacedX('h-old-1', 'h-new-2', { logicalId: 'H', oldDeletedBeforeCreate: true });
    const listed = [{ logicalId: 'Q', supersededAt: 1, state: { ...upstream('q-old-1', 'old'), dependencies: ['H'] } }];

    it('still moves its readers onto the live copy it keeps, so they are listed', async () => {
      // replay-completed.ts: a held delete-first reversal still re-points its readers.
      const journal: Journal = {
        segments: [{ ops: [heldH] }],
        state: { H: upstream('h-new-2', 'new'), Outside: { ...reader('outside-1', 'h-old-1'), dependencies: ['H'] } },
        listed,
      };
      const outcome = await runReplay(journal, { recreatedId: 'unused', movesTo: { Outside: 'outside-2' } });
      expect(outcome.deleted).toContain('Outside:outside-1');
      const shown = await planText(journal);
      expect(shown).toMatch(/keep +H\b/);
      expect(namedMovedOff(shown, 'Outside')).toBe(true);
    });

    it('may move its readers after a row decided at run time', async () => {
      const runtimeY = replacedX('y-old-1', 'y-new-2', { logicalId: 'Y', oldResourceMaySurvive: 'deferred' });
      const journal: Journal = {
        segments: [{ ops: [heldH, runtimeY] }],
        state: {
          H: upstream('h-new-2', 'new'),
          Y: upstream('y-new-2', 'new'),
          Outside: { ...reader('outside-1', 'h-old-1'), dependencies: ['H'] },
        },
        listed,
      };
      expect(namedMovedOff(await planText(journal), 'Outside')).toBe(true);
    });
  });

  describe('after a row decided at run time, every replacement may reverse and move its readers', () => {
    // Y's old copy may survive: the run reads AWS before it re-creates or re-adopts it.
    const runtimeY = replacedX('y-old-1', 'y-new-2', { logicalId: 'Y', oldResourceMaySurvive: 'deferred' });
    // X's record names neither its old nor its new copy, so the plan alone would skip it.
    const strayX = upstream('x-stray-9', 'new');

    it('in the same segment', async () => {
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), runtimeY] }],
        state: { X: strayX, Y: upstream('y-new-2', 'new'), Reader: reader('reader-old', 'x-old-1') },
      };
      const shown = await planText(journal);
      expect(shown).toMatch(/decided at run time; if not kept\) reverse-replace Y\b/);
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it('in an older segment, for an in-place revision too', async () => {
      const arn = (n: number) => `arn:aws:batch:us-east-1:1:job-definition/jd:${n}`;
      const jobDef = (n: number): ResourceState => ({
        physicalId: 'jd',
        resourceType: 'AWS::Batch::JobDefinition',
        properties: { Revision: n },
        attributes: { JobDefinitionArn: arn(n) },
        dependencies: [],
        provisionedBy: 'sdk',
      });
      const revert = {
        logicalId: 'G',
        changeType: 'UPDATE',
        resourceType: 'AWS::Batch::JobDefinition',
        provisionedBy: 'sdk',
        physicalId: 'jd',
        properties: { Revision: 1 },
        previousState: jobDef(1),
      } as unknown as CompletedOperation;
      const r = { ...reader('reader-old', arn(1)), dependencies: ['G'] };
      const journal: Journal = {
        segments: [
          { ops: [revert, unchangedReader('Reader', r), replacedX('x-old-1', 'x-new-2')] },
          { ops: [runtimeY] },
        ],
        state: {
          X: strayX,
          Y: upstream('y-new-2', 'new'),
          G: jobDef(1),
          Reader: r,
          Outside: reader('outside-1', 'x-old-1'),
        },
      };
      const shown = await planText(journal);
      expect(namedMovedOff(shown, 'Outside')).toBe(true);
      // Past the runtime row the row itself shows its worst case, the moved-off delete included.
      expect(shown).toMatch(/decided at run time\) Reader \(Custom::Reader\) [^\n]*moves off/);
    });
  });

  describe('shapes the cross-provider review found', () => {
    const agree = async (journal: Journal, deletedId: string, world: Parameters<typeof runReplay>[1]) => {
      const outcome = await runReplay(journal, world);
      expect(outcome.deleted).toContain(deletedId);
      await expectOnlyAdded(journal);
      return planText(journal);
    };

    it("an old copy whose physical id spells the placeholder still moves its readers", async () => {
      const journal: Journal = {
        segments: [{ ops: [replacedX('cdkd-planned-copy:X', 'x-new-2')] }],
        state: { X: upstream('x-new-2', 'new'), Reader: reader('reader-old', 'cdkd-planned-copy:X') },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it('a journaled reader whose own op is skipped as moved is swept after it', async () => {
      const r = reader('reader-old', 'x-old-1');
      const stale = { ...unchangedReader('Reader', r), physicalId: 'reader-elsewhere' } as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), stale] }],
        state: { X: upstream('x-new-2', 'new'), Reader: r },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it("a reader holding another reversal's old id it does not depend on is moved by the one it does", async () => {
      const r = reader('reader-old', 'x-old-1|y-old-1');
      const journal: Journal = {
        segments: [
          {
            // Newest first: X reverses, and the sweep moves Reader, before Y does.
            ops: [
              replacedX('y-old-1', 'y-new-2', { logicalId: 'Y' }),
              replacedX('x-old-1', 'x-new-2'),
            ],
          },
        ],
        state: { X: upstream('x-new-2', 'new'), Y: upstream('y-new-2', 'new'), Reader: r },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it('a re-run over an in-place revert that already minted its revision moves its pending readers', async () => {
      const arn = (n: number) => `arn:aws:batch:us-east-1:1:job-definition/jd:${n}`;
      const jobDef = (n: number, at: number): ResourceState => ({
        physicalId: 'jd',
        resourceType: 'AWS::Batch::JobDefinition',
        properties: { Revision: n },
        attributes: { JobDefinitionArn: arn(at) },
        dependencies: [],
        provisionedBy: 'sdk',
      });
      const r = { ...reader('reader-old', arn(1)), dependencies: ['G'] };
      const revert = {
        logicalId: 'G',
        changeType: 'UPDATE',
        resourceType: 'AWS::Batch::JobDefinition',
        provisionedBy: 'sdk',
        physicalId: 'jd',
        properties: { Revision: 2 },
        previousState: jobDef(1, 1),
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [revert, unchangedReader('Reader', r)] }],
        state: { G: jobDef(1, 3), Reader: r },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'unused',
        movesTo: { Reader: 'reader-new' },
      });
      expect(shown).toMatch(/skip +G\b[^\n]*already reverted/);
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it('a same-id delete-first replacement the move reaches may reverse, deleting its copy', async () => {
      const param = reader('y-1', 'x-old-1', PLAIN_READER_TYPE);
      const sameId = {
        ...unchangedReader('Reader', param),
        wasReplaced: true,
        oldDeletedBeforeCreate: true,
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), sameId] }],
        state: { X: upstream('x-new-2', 'new'), Reader: param },
      };
      const shown = await agree(journal, 'Reader:y-1', { recreatedId: 'x-fresh-3' });
      expect(repointLine(shown, 'Reader')).toContain('delete the new one');
    });

    it('a revision a moved revert mints moves its own readers in turn', async () => {
      const arn = (n: number) => `arn:aws:batch:us-east-1:1:job-definition/jd:${n}`;
      const g: ResourceState = {
        physicalId: 'jd',
        resourceType: 'AWS::Batch::JobDefinition',
        properties: { Image: 'x-old-1' },
        attributes: { JobDefinitionArn: arn(1) },
        dependencies: ['X'],
        provisionedBy: 'sdk',
      };
      const r = { ...reader('reader-old', arn(1)), dependencies: ['G'] };
      const journal: Journal = {
        segments: [
          {
            ops: [
              replacedX('x-old-1', 'x-new-2'),
              { ...unchangedReader('G', g), resourceType: 'AWS::Batch::JobDefinition' } as CompletedOperation,
              unchangedReader('Reader', r),
            ],
          },
        ],
        state: { X: upstream('x-new-2', 'new'), G: g, Reader: r },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
        updateAttributes: { G: { JobDefinitionArn: arn(2) } },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it("a re-run's failed re-create whose old record reads a newer reversal's copy moves its readers", async () => {
      const prev: ResourceState = { ...upstream('x-old-1', 'old'), properties: { Tag: 'old', Ref: 'y-old-1' }, dependencies: ['Y'] };
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: prev,
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
      } as FailedOperation;
      // An earlier run re-created X on the copy Y's reversal now re-creates again (`Y-created`).
      const journal: Journal = {
        segments: [
          { ops: [], failed: [failedX] },
          { ops: [replacedX('y-old-1', 'y-new-2', { logicalId: 'Y' })] },
        ],
        state: {
          X: { ...prev, physicalId: 'x-fresh-3', properties: { Tag: 'old', Ref: 'Y-created' } },
          Y: upstream('y-new-2', 'new'),
          Reader: reader('reader-old', 'x-old-1'),
        },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'unused',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown.slice(shown.indexOf('Segment 1/2')), 'Reader')).toBe(true);
    });

    it('a replaced reader whose type changed is named with the custom type of either record', async () => {
      const old = reader('reader-old', 'x-old-1');
      const replaced = {
        logicalId: 'Reader',
        changeType: 'UPDATE',
        resourceType: PLAIN_READER_TYPE,
        provisionedBy: 'sdk',
        physicalId: 'param-1',
        properties: { Target: 'x-new-2' },
        previousState: structuredClone(old),
        wasReplaced: true,
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), replaced] }],
        state: { X: upstream('x-new-2', 'new'), Reader: { ...reader('param-1', 'x-new-2', PLAIN_READER_TYPE) } },
      };
      const shown = await planText(journal);
      expect(shown).toMatch(/\) Reader \([^\n]*delete the new one/);
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
      await expectOnlyAdded(journal);
    });

    it('a journaled reader whose old record alone depends on what moves is named', async () => {
      const r = reader('reader-old', 'x-old-1');
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('Reader', r)] }],
        state: { X: upstream('x-new-2', 'new'), Reader: { ...r, dependencies: [] } },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it("a nested stack row a move reaches leaves its child to the run, reading nothing main's plan does not", async () => {
      const row = {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: 'AWS::CloudFormation::Stack',
        provisionedBy: 'sdk',
        physicalId: 'child-arn',
        properties: { Parameters: { Topic: 'x-old-1' } },
        previousState: {
          physicalId: 'child-arn',
          resourceType: 'AWS::CloudFormation::Stack',
          provisionedBy: 'sdk',
          properties: { Parameters: { Topic: 'x-old-1' } },
          attributes: {},
          dependencies: ['X'],
        },
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), row] }],
        state: { X: upstream('x-new-2', 'new'), Child: structuredClone(row.previousState!) },
      };
      // Main's plan skips the row and reads no child; this plan names the child as the run's.
      const shown = await planText(journal);
      expect(shown).not.toMatch(/nested stack S~Child replays/);
      expect(shown).toContain(
        '(nested stack S~Child: its revert is decided at run time, so the plan does not preview it)'
      );
    });

    describe('a resource whose only op in the segment failed is swept like any reader', () => {
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
      } as FailedOperation;
      const r = reader('reader-old', 'x-old-1');
      const failedUpdate = {
        logicalId: 'Reader',
        changeType: 'UPDATE',
        resourceType: r.resourceType,
        provisionedBy: 'sdk',
        physicalId: 'reader-old',
        previousState: structuredClone(r),
        attemptedProperties: { ...r.properties, Extra: 'x' },
      } as FailedOperation;
      const failedDelete = {
        logicalId: 'Reader',
        changeType: 'DELETE',
        resourceType: r.resourceType,
        provisionedBy: 'sdk',
        physicalId: 'reader-old',
        previousState: structuredClone(r),
      } as FailedOperation;
      it.each([
        ['a left-as-is update, beside a failed re-create', [failedX, failedUpdate], [], false],
        ['a failed delete, beside a failed re-create', [failedX, failedDelete], [], true],
        ['a failed delete, beside a completed reversal', [failedDelete], [replacedX('x-old-1', 'x-new-2')], true],
      ] as const)('%s', async (_what, failed, ops, revertFailed) => {
        const journal: Journal = {
          segments: [{ ops: [...ops], failed: [...failed] }],
          state: {
            X: ops.length > 0 ? upstream('x-new-2', 'new') : upstream('x-old-1', 'old'),
            Reader: r,
          },
          revertFailed,
        };
        const shown = await agree(journal, 'Reader:reader-old', {
          recreatedId: 'x-fresh-3',
          movesTo: { Reader: 'reader-new' },
        });
        expect(namedMovedOff(shown, 'Reader')).toBe(true);
        // Moved by the failed pass itself, its skip row would say nothing is sent: the re-point
        // replaces it. A completed reversal moves it after that row, which the line then follows.
        if (ops.length === 0) expect(shown).not.toMatch(/- skip +Reader\b/);
      });

      it('past a row decided at run time, the false skip is not shown either', async () => {
        const runtimeY = replacedX('y-old-1', 'y-new-2', { logicalId: 'Y', oldResourceMaySurvive: 'deferred' });
        const journal: Journal = {
          segments: [{ ops: [], failed: [failedX, failedDelete] }, { ops: [runtimeY] }],
          state: { X: upstream('x-old-1', 'old'), Y: upstream('y-new-2', 'new'), Reader: r },
          revertFailed: true,
        };
        const shown = await planText(journal);
        expect(shown).not.toMatch(/- skip +Reader\b/);
        expect(shown).toMatch(/decided at run time\) Reader \(Custom::Reader\)[^\n]*moves off/);
      });
    });

    it("a provider's own delete-first update whose removed copy was re-created moves its readers", async () => {
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        replacementAttempt: 'old-delete-sent',
      } as unknown as FailedOperation;
      const journal: Journal = {
        segments: [{ ops: [], failed: [failedX] }],
        state: { X: upstream('x-fresh-3', 'old'), Reader: reader('reader-old', 'x-old-1') },
        revertFailed: true,
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'unused',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it('a skipped replacement whose record is now a custom resource is named with the custom type', async () => {
      const stale = {
        logicalId: 'Reader',
        changeType: 'UPDATE',
        resourceType: PLAIN_READER_TYPE,
        provisionedBy: 'sdk',
        physicalId: 'param-new',
        properties: { Target: 'x-new-2' },
        previousState: reader('param-old', 'x-old-1', PLAIN_READER_TYPE),
        wasReplaced: true,
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [replacedX('x-old-1', 'x-new-2'), stale] }],
        state: { X: upstream('x-new-2', 'new'), Reader: reader('reader-old', 'x-old-1') },
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
      });
      expect(namedMovedOff(shown, 'Reader')).toBe(true);
    });

    it("an older segment's failed reader under --revert-failed is named in its own segment", async () => {
      const r = reader('reader-old', 'x-old-1');
      const failedReader = {
        logicalId: 'Reader',
        changeType: 'UPDATE',
        resourceType: r.resourceType,
        provisionedBy: 'sdk',
        physicalId: 'reader-old',
        previousState: structuredClone(r),
        attemptedProperties: { ...r.properties, Extra: 'x' },
      } as FailedOperation;
      const journal: Journal = {
        segments: [{ ops: [], failed: [failedReader] }, { ops: [replacedX('x-old-1', 'x-new-2')] }],
        state: { X: upstream('x-new-2', 'new'), Reader: r },
        revertFailed: true,
      };
      const shown = await agree(journal, 'Reader:reader-old', {
        recreatedId: 'x-fresh-3',
        movesTo: { Reader: 'reader-new' },
      });
      const older = shown.slice(shown.indexOf('Segment 1/2'));
      expect(namedMovedOff(older, 'Reader')).toBe(true);
    });
  });

  describe('newer-reader checks a move decides on new main', () => {
    const a = (tag: string): ResourceState => ({ ...upstream('a-1', tag), dependencies: [] });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new' },
      previousState: a('old'),
    } as unknown as CompletedOperation;

    it("a newer record proven put back that a move may rewrite still decides the older segment's check", async () => {
      // K's newer op is proven restored and X's only op failed, so no newer id is left unproven;
      // X's re-create may still move K, whose rewritten record the run's check then reads.
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
      } as unknown as FailedOperation;
      const k = { ...reader('k-1', 'x-old-1', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const journal: Journal = {
        segments: [{ ops: [inPlaceA] }, { ops: [unchangedReader('K', k)], failed: [failedX] }],
        state: { X: upstream('x-old-1', 'old'), A: a('new'), K: k },
        revertFailed: true,
      };
      const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
      expect(older).toMatch(/^ {4}May be REFUSED at run time/m);
      expect(older).not.toMatch(/^ {4}REFUSED:/m);
    });

    it("a nested child's newer record proven put back that a move may rewrite still decides its check", async () => {
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
      } as unknown as FailedOperation;
      const k = { ...reader('k-1', 'x-old-1', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const segment = (timestamp: number, operations: CompletedOperation[], failed?: FailedOperation[]) => ({
        timestamp,
        runId: 'r1',
        operations,
        ...(failed !== undefined && { failedOperations: failed }),
        // The child's own failed deploy: its failed ops replay with the parent's revert of that run.
        reason: failed !== undefined ? 'no-rollback-failure' : 'nested-pending-parent',
        initialDeploy: false,
      });
      const lines = await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: {
              version: 10,
              stackName: 'P~C',
              region: 'us-east-1',
              outputs: {},
              lastModified: 0,
              resources: { X: upstream('x-old-1', 'old'), A: a('new'), K: k },
            },
          })),
          ...rollbackJournalFake({
            loadRollbackJournal: vi.fn().mockResolvedValue({
              segments: [segment(1, [inPlaceA]), segment(2, [unchangedReader('K', k)], [failedX])],
            }),
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      );
      expect(lines.join('\n')).toMatch(/^ {4}May be REFUSED at run time: Not rolling back this journal segment: K,/m);
    });

    it("a proof a removed segment's rollback saved, which a move may void, still decides the check", async () => {
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
      } as unknown as FailedOperation;
      const k = { ...reader('k-1', 'x-old-1', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const journal: Journal = {
        segments: [
          {
            ops: [inPlaceA],
            extra: { supersededLogicalIds: ['K'], restoredRecords: { K: restoredFingerprint(k) } },
          },
          { ops: [], failed: [failedX] },
        ],
        state: { X: upstream('x-old-1', 'old'), A: a('new'), K: k },
        revertFailed: true,
      };
      const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
      expect(older).toMatch(/^ {4}May be REFUSED at run time/m);
      expect(older).not.toMatch(/^ {4}REFUSED:/m);
    });

    it('a delete-first update already re-created under its own id moves nothing a proof reads', async () => {
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
        recreatedPhysicalId: 'x-old-1',
      } as unknown as FailedOperation;
      const k = { ...reader('k-1', 'x-old-1', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const shown = await planText({
        segments: [
          {
            ops: [inPlaceA],
            extra: { supersededLogicalIds: ['K'], restoredRecords: { K: restoredFingerprint(k) } },
          },
          { ops: [], failed: [failedX] },
        ],
        state: { X: upstream('x-old-1', 'old'), A: a('new'), K: k },
        revertFailed: true,
      });
      // The run skips the re-create as done: K's proof stands, as main's plan says.
      expect(shown).not.toContain('Not rolling back this journal segment');
    });

    it("a nested child's proof a replayed segment saved, which a move may void, still decides the check", async () => {
      const failedX = {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'x-old-1',
        previousState: upstream('x-old-1', 'old'),
        attemptedProperties: { Tag: 'new' },
        oldDeletedBeforeCreate: true,
      } as unknown as FailedOperation;
      const k = { ...reader('k-1', 'x-old-1', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const seg = (timestamp: number, extra: Record<string, unknown>) => ({
        timestamp,
        runId: 'r1',
        reason: 'nested-pending-parent',
        initialDeploy: false,
        operations: [],
        ...extra,
      });
      const lines = await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: {
              version: 10,
              stackName: 'P~C',
              region: 'us-east-1',
              outputs: {},
              lastModified: 0,
              resources: { X: upstream('x-old-1', 'old'), A: a('new'), K: k },
            },
          })),
          ...rollbackJournalFake({
            loadRollbackJournal: vi.fn().mockResolvedValue({
              segments: [
                seg(1, { operations: [inPlaceA] }),
                seg(2, {
                  operations: [unchangedReader('K', k)],
                  ownRestoredRecords: { K: restoredFingerprint(k) },
                  failedOperations: [failedX],
                  reason: 'no-rollback-failure',
                }),
              ],
            }),
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      );
      const shown = lines.join('\n');
      expect(shown).toMatch(/^ {4}May be REFUSED at run time/m);
      expect(shown).not.toMatch(/^ {4}REFUSED:/m);
    });

    it("a nested child's older segment whose own move may rewrite a newer proven record leaves the check to the run", async () => {
      // Every newer write is proven; only X's reversal, between K's proof and the checked segment,
      // may rewrite K's record, so the check is the run's.
      const k = { ...reader('k-1', 'x-new-2', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const x = upstream('x-new-2', 'new');
      const seg = (timestamp: number, extra: Record<string, unknown>) => ({
        timestamp,
        runId: 'r1',
        reason: 'nested-pending-parent',
        initialDeploy: false,
        operations: [],
        ...extra,
      });
      const lines = await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: {
              version: 10,
              stackName: 'P~C',
              region: 'us-east-1',
              outputs: {},
              lastModified: 0,
              resources: { A: a('new'), X: x, K: k },
            },
          })),
          ...rollbackJournalFake({
            loadRollbackJournal: vi.fn().mockResolvedValue({
              segments: [
                // Its only row is a skip: only a check the run decides shows it at its worst case.
                seg(1, {
                  operations: [
                    { logicalId: 'Z', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic', provisionedBy: 'sdk', physicalId: 'z-1' },
                  ],
                }),
                // The mover sits below the newer proof, and what its rollback puts back is proven too.
                seg(2, {
                  operations: [replacedX('x-old-1', 'x-new-2')],
                  ownRestoredRecords: { X: restoredFingerprint(upstream('x-old-1', 'old')) },
                }),
                seg(3, {
                  operations: [unchangedReader('K', k)],
                  ownRestoredRecords: { K: restoredFingerprint(k) },
                }),
              ],
            }),
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      );
      const shown = lines.join('\n');
      expect(shown).toMatch(/^ {4}May be REFUSED at run time: a resource this rollback may move/m);
      expect(shown).toMatch(/\(decided at run time\) Z \(/);
    });

    it("a nested child's checked segment's own move does not decide its newer check, which runs first", async () => {
      // K's newer record is proven and the check runs before X's reversal moves what K reads, so the
      // run asks nothing of the move: only K's re-point after it is the run's.
      const k = { ...reader('k-1', 'x-new-2', PLAIN_READER_TYPE), dependencies: ['X', 'A'] };
      const x = upstream('x-new-2', 'new');
      const seg = (timestamp: number, extra: Record<string, unknown>) => ({
        timestamp,
        runId: 'r1',
        reason: 'nested-pending-parent',
        initialDeploy: false,
        operations: [],
        ...extra,
      });
      const lines = await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: {
              version: 10,
              stackName: 'P~C',
              region: 'us-east-1',
              outputs: {},
              lastModified: 0,
              resources: { A: a('new'), X: x, K: k },
            },
          })),
          ...rollbackJournalFake({
            loadRollbackJournal: vi.fn().mockResolvedValue({
              segments: [
                seg(1, {
                  operations: [replacedX('x-old-1', 'x-new-2')],
                  ownRestoredRecords: { X: restoredFingerprint(upstream('x-old-1', 'old')) },
                }),
                seg(2, {
                  operations: [unchangedReader('K', k)],
                  ownRestoredRecords: { K: restoredFingerprint(k) },
                }),
              ],
            }),
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      );
      const shown = lines.join('\n');
      expect(shown).not.toMatch(/REFUSED/);
      expect(shown).toMatch(/- reverse-replace X \(/);
      expect(shown).toMatch(/\(decided at run time\) K \([^)]*\) — may be updated to read what the rollback restores for X/);
    });

    it('a sure refusal a move may still change shows as possible, with the rows past it', async () => {
      // T is never proven (a dynamic reference), so main stops; a dependency a nested revert puts
      // back is one the plan cannot pin, so the run decides the check.
      const t = {
        ...reader('t-1', 'x-old-1', PLAIN_READER_TYPE),
        properties: { Target: 'x', Secret: '{{resolve:secretsmanager:s}}' },
        dependencies: ['A'],
      };
      const journal: Journal = {
        segments: [
          { ops: [inPlaceA] },
          { ops: [unchangedReader('T', t)], previousDependencies: { T: ['A'] } },
        ],
        state: { A: a('new'), T: t },
      };
      const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
      expect(older).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: T,/);
      expect(older).toMatch(/A \(AWS::SNS::Topic\)/);
    });
  });

  describe("deletes the run's delete registry may hold (its own seeds, every gate)", () => {
    const topic = (physicalId: string, dependencies: string[] = []): ResourceState => ({
      ...upstream(physicalId, 'new'),
      dependencies,
    });
    const create = (logicalId: string, record: ResourceState): CompletedOperation =>
      ({
        logicalId,
        changeType: 'CREATE',
        resourceType: record.resourceType,
        provisionedBy: 'sdk',
        physicalId: record.physicalId,
        properties: record.properties,
      }) as unknown as CompletedOperation;

    it("a completed create whose record never landed holds what it reads, as the run's completed seed", async () => {
      const y = topic('y-1');
      const x = topic('x-1', ['Y']);
      const journal: Journal = {
        segments: [{ ops: [create('Y', y)] }, { ops: [create('X', x)] }],
        state: { Y: y },
      };
      expect(await planText(journal)).toMatch(/\(decided at run time\) Y \(/);
    });

    it("a revert a failed attempt's sent id may hold shows as the run's (the in-update gate)", async () => {
      const r = topic('r-1');
      const revertR = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: r.resourceType,
        provisionedBy: 'sdk',
        physicalId: 'r-1',
        properties: { Tag: 'new' },
        previousState: { ...r, properties: { Tag: 'old' } },
      } as unknown as CompletedOperation;
      const failedF = {
        logicalId: 'F',
        changeType: 'UPDATE',
        resourceType: 'AWS::Lambda::Function',
        provisionedBy: 'sdk',
        physicalId: 'f-1',
        previousState: { ...topic('f-1'), resourceType: 'AWS::Lambda::Function' },
        attemptedProperties: { Role: 'r-1' },
        acceptedWrite: true,
      } as unknown as FailedOperation;
      const journal: Journal = {
        segments: [{ ops: [revertR], failed: [failedF] }],
        state: { R: r, F: { ...topic('f-1'), resourceType: 'AWS::Lambda::Function' } },
      };
      expect(await planText(journal)).toMatch(/\(decided at run time\) R \(/);
    });

    const customRecord = (physicalId: string, dependencies: string[]): ResourceState =>
      ({
        physicalId,
        resourceType: READER_TYPE,
        properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', Name: physicalId },
        attributes: {},
        dependencies,
      }) as ResourceState;

    it("a custom resource's revert may queue the id it moves off, which holds a created delete it reads in the same pass", async () => {
      const y = topic('y-1');
      const c = customRecord('c-1', ['Y']);
      const revertC = {
        logicalId: 'C',
        changeType: 'UPDATE',
        resourceType: READER_TYPE,
        provisionedBy: 'sdk',
        physicalId: 'c-1',
        properties: c.properties,
        // Another bag than the record's, so the revert sends an update rather than skipping.
        previousState: { ...customRecord('c-1', []), properties: { ...c.properties, Name: 'c-old' } },
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [create('Y', y), revertC] }],
        state: { Y: y, C: c },
      };
      expect(await planText(journal)).toMatch(/\(decided at run time\) Y \([^)]*\) — may delete it/);
    });

    it("a copy a newer revert may keep under UpdateReplacePolicy: Retain and reading a custom resource holds its older moved-off delete", async () => {
      const r: ResourceState = { ...topic('r-1', ['C']), updateReplacePolicy: 'Retain' } as ResourceState;
      const revertR = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: r.resourceType,
        provisionedBy: 'sdk',
        physicalId: 'r-1',
        properties: { Tag: 'new' },
        previousState: { ...r, properties: { Tag: 'old' } },
      } as unknown as CompletedOperation;
      const c = customRecord('c-1', []);
      const revertC = {
        logicalId: 'C',
        changeType: 'UPDATE',
        resourceType: READER_TYPE,
        provisionedBy: 'sdk',
        physicalId: 'c-1',
        properties: c.properties,
        previousState: { ...customRecord('c-1', []), properties: { ...c.properties, Name: 'c-old' } },
      } as unknown as CompletedOperation;
      const journal: Journal = {
        segments: [{ ops: [revertC] }, { ops: [revertR] }],
        state: { R: r, C: c },
      };
      const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
      expect(older).toMatch(/\(decided at run time\) C \([^)]*\) — may revert it/);
    });

    it('a failed custom resource whose revert may move off its id holds, in the same pass, the failed create it reads', async () => {
      const old: ResourceState = {
        physicalId: 'f-1',
        resourceType: READER_TYPE,
        properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', Name: 'f-1' },
        attributes: {},
        dependencies: ['R'],
      } as ResourceState;
      const f = {
        logicalId: 'F',
        changeType: 'UPDATE',
        resourceType: READER_TYPE,
        provisionedBy: 'sdk',
        physicalId: 'f-1',
        previousState: old,
        attemptedProperties: { ...old.properties, Target: 'n-new' },
        acceptedWrite: true,
      } as unknown as FailedOperation;
      const r = {
        logicalId: 'R',
        changeType: 'CREATE',
        resourceType: PLAIN_READER_TYPE,
        provisionedBy: 'sdk',
        physicalId: 'n-new',
        physicalIdRecoveredFromError: true,
        attemptedProperties: { Type: 'String', Value: 'v' },
      } as unknown as FailedOperation;
      const journal: Journal = {
        segments: [{ ops: [], failed: [f, r] }],
        state: { F: structuredClone(old) },
        revertFailed: true,
      };
      const shown = await planText(journal);
      // The run replays the failed pass in reverse: each failed row is another's to hold.
      expect(shown).toMatch(/\(decided at run time\) R \(/);
      expect(shown).toMatch(/\(decided at run time\) F \(/);
    });
  });

  describe('once anything can seed the delete registry, every delete after it is the run\'s', () => {
    const T = PLAIN_READER_TYPE;
    const rec = (physicalId: string, dependencies: string[] = [], value = 'v'): ResourceState =>
      ({
        physicalId,
        resourceType: T,
        properties: { Type: 'String', Value: value },
        attributes: {},
        dependencies,
        provisionedBy: 'sdk',
      }) as ResourceState;
    const createOp = (logicalId: string, record: ResourceState): CompletedOperation =>
      ({
        logicalId,
        changeType: 'CREATE',
        resourceType: record.resourceType,
        provisionedBy: 'sdk',
        physicalId: record.physicalId,
        properties: record.properties,
      }) as unknown as CompletedOperation;
    const updateOp = (logicalId: string, now: ResourceState, before: ResourceState) =>
      ({
        logicalId,
        changeType: 'UPDATE',
        resourceType: now.resourceType,
        provisionedBy: 'sdk',
        physicalId: now.physicalId,
        properties: now.properties,
        previousState: before,
      }) as unknown as CompletedOperation;
    const failedUpdate = (logicalId: string, record: ResourceState): FailedOperation =>
      ({
        logicalId,
        changeType: 'UPDATE',
        resourceType: record.resourceType,
        provisionedBy: 'sdk',
        physicalId: record.physicalId,
        previousState: record,
        attemptedProperties: { ...record.properties, Value: 'attempted' },
      }) as unknown as FailedOperation;
    const decided = (shown: string, id: string): boolean =>
      new RegExp(`\\(decided at run time\\) ${id} \\(`).test(shown);

    const gateOff = async (journal: Journal): Promise<string> => {
      const spy = vi.spyOn(PlannedGate.prototype, 'held').mockReturnValue(new Set());
      try {
        return await planText(journal);
      } finally {
        spy.mockRestore();
      }
    };

    it('creates their own records still name seed nothing: the plan is the one with the gate off', async () => {
      const journal: Journal = {
        segments: [
          { ops: [createOp('Y', rec('y-1'))] },
          { ops: [createOp('W', rec('w-1')), createOp('X', rec('x-1', ['Y', 'W']))] },
        ],
        state: { Y: rec('y-1'), W: rec('w-1'), X: rec('x-1', ['Y', 'W']) },
      };
      const shown = await planText(journal);
      expect(shown).toBe(await gateOff(journal));
      expect(shown).not.toMatch(/decided at run time/);
      expect(shown).toMatch(/- delete +X \(/);
      expect(shown).toMatch(/- delete +W \(/);
      expect(shown).toMatch(/- delete +Y \(/);
    });

    it("a sure delete retires no seed: the run retires one only once it proves the copy", async () => {
      const now = rec('x-1', ['Y'], 'new');
      const journal: Journal = {
        segments: [
          { ops: [createOp('Y', rec('y-1'))] },
          { ops: [createOp('X', rec('x-1', ['Y'], 'old'))] },
          { ops: [updateOp('X', now, rec('x-1', ['Y'], 'old'))] },
        ],
        state: { Y: rec('y-1'), X: now },
      };
      const oldest = (await planText(journal)).split('Segment 1/3')[1] ?? '';
      expect(decided(oldest, 'Y')).toBe(true);
    });

    it("a failed re-create the run replays after the completed pass shows as the run's", async () => {
      const p = rec('p-2');
      const replaceP = {
        ...updateOp('P', p, rec('p-1')),
        wasReplaced: true,
      } as unknown as CompletedOperation;
      const late = {
        ...failedUpdate('L', rec('l-1', ['P'])),
        oldDeletedBeforeCreate: true,
      } as unknown as FailedOperation;
      const journal: Journal = {
        segments: [{ ops: [replaceP], failed: [late] }],
        state: { P: p, L: { ...rec('l-1', ['P']), properties: { Type: 'String', Value: 'attempted' } } },
      };
      const shown = await planText(journal);
      expect(shown).toMatch(/- recreate +L /);
      expect(shown).toMatch(/\(decided at run time\) L \([^)]*\) — may re-create/);
    });

    it("an in-place revert's partial replacement may leave its old copy, which holds an older delete it reads", async () => {
      const now = rec('f-1', ['X'], 'new');
      const journal: Journal = {
        segments: [{ ops: [createOp('X', rec('x-1'))] }, { ops: [updateOp('F', now, rec('f-1', ['X'], 'old'))] }],
        state: { X: rec('x-1'), F: now },
      };
      const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
      expect(decided(older, 'X')).toBe(true);
    });

    it("a listed copy holds an in-place revert's delete of the id it may move off", async () => {
      const now = rec('r-1', [], 'new');
      const journal: Journal = {
        segments: [{ ops: [updateOp('R', now, rec('r-1', [], 'old'))] }],
        state: { R: now },
        listed: [{ logicalId: 'Q', supersededAt: 0, state: rec('q-old', ['R']) }],
      };
      expect(decided(await planText(journal), 'R')).toBe(true);
    });

    it("a saved read naming no id still holds an in-place revert's old id", async () => {
      const now = rec('r-1', [], 'new');
      const journal: Journal = {
        segments: [
          {
            ops: [updateOp('R', now, rec('r-1', [], 'old'))],
            extra: {
              leftLiveReads: [
                {
                  logicalId: 'B',
                  physicalId: 'b-1',
                  readers: [],
                  leftBy: [{ logicalId: 'Saved', physicalId: 's-1', resourceType: T, reads: [] }],
                },
              ],
            },
          },
        ],
        state: { R: now },
      };
      expect(decided(await planText(journal), 'R')).toBe(true);
    });

    it("a failed op the run does not replay still seeds its attempt, so the segment's deletes are the run's", async () => {
      const journal: Journal = {
        segments: [{ ops: [createOp('Y', rec('y-1'))], failed: [failedUpdate('F', rec('f-1', ['Y']))] }],
        state: { Y: rec('y-1'), F: rec('f-1', ['Y']) },
      };
      const shown = await planText(journal);
      expect(shown).toMatch(/\(left as-is\) F /);
      expect(decided(shown, 'Y')).toBe(true);
    });

    it('a copy a DeletionPolicy: Retain create leaves holds an older custom resource\'s moved-off delete', async () => {
      const kept = { ...rec('d-1', ['C']), deletionPolicy: 'Retain' } as ResourceState;
      const c: ResourceState = {
        physicalId: 'c-1',
        resourceType: READER_TYPE,
        properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', Name: 'c-1' },
        attributes: {},
        dependencies: [],
      } as ResourceState;
      const journal: Journal = {
        segments: [
          { ops: [updateOp('C', c, { ...c, properties: { ...c.properties, Name: 'c-old' } })] },
          { ops: [createOp('D', kept)] },
        ],
        state: { C: c, D: kept },
      };
      const shown = await planText(journal);
      expect(shown).toMatch(/orphan|retain/i);
      expect(decided(shown.split('Segment 1/2')[1] ?? '', 'C')).toBe(true);
    });

    it("a nested child's failed ops hold each other's deletes", async () => {
      const lines = await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: {
              version: 10,
              stackName: 'P~C',
              region: 'us-east-1',
              outputs: {},
              lastModified: 0,
              resources: { F: rec('f-1', ['G']), G: rec('g-1', ['F']) },
            },
          })),
          ...rollbackJournalFake({
            loadRollbackJournal: vi.fn().mockResolvedValue({
              segments: [
                {
                  timestamp: 1,
                  runId: 'r1',
                  reason: 'no-rollback-failure',
                  initialDeploy: false,
                  operations: [],
                  failedOperations: [failedUpdate('F', rec('f-1', ['G'])), failedUpdate('G', rec('g-1', ['F']))],
                },
              ],
            }),
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      );
      const shown = lines.join('\n');
      expect(decided(shown, 'F')).toBe(true);
      expect(decided(shown, 'G')).toBe(true);
    });

    describe("the plan reads no child main's plan does not", () => {
      const stackRow = (logicalId: string, now: string, before: string): CompletedOperation =>
        ({
          logicalId,
          changeType: 'UPDATE',
          resourceType: 'AWS::CloudFormation::Stack',
          provisionedBy: 'sdk',
          physicalId: `${logicalId}-arn`,
          properties: { Parameters: { P: now } },
          previousState: {
            physicalId: `${logicalId}-arn`,
            resourceType: 'AWS::CloudFormation::Stack',
            provisionedBy: 'sdk',
            properties: { Parameters: { P: before } },
            attributes: {},
            dependencies: [],
          },
        }) as unknown as CompletedOperation;
      const journal = (): Journal => {
        const rev = stackRow('Rev', 'new', 'old');
        // Already put back: main's plan skips it and reads no child.
        const done = stackRow('Done', 'old', 'old');
        return {
          segments: [
            { ops: [rev, done], extra: { runId: 'r1' } },
            {
              ops: [createOp('G', rec('g-1'))],
              failed: [failedUpdate('F', rec('f-1'))],
              extra: { runId: 'r2' },
            },
          ],
          state: {
            Rev: { ...structuredClone(rev.previousState!), properties: { Parameters: { P: 'new' } } },
            Done: structuredClone(done.previousState!),
            G: rec('g-1'),
            F: rec('f-1'),
          },
        };
      };
      const backend = () => ({
        getState: vi.fn(async (_name: string) => null),
        loadRollbackJournal: vi.fn(async (_name: string) => null),
      });
      const reads = (b: ReturnType<typeof backend>): string[] =>
        [...b.getState.mock.calls, ...b.loadRollbackJournal.mock.calls].map((c) => String(c[0])).sort();

      it("a row past the gate reads only the children main's plan reads", async () => {
        const b = backend();
        const shown = await planText(journal(), b);
        expect(decided(shown, 'G')).toBe(true);
        expect(decided(shown, 'Done')).toBe(true);
        expect(shown).toContain(
          '(nested stack S~Done: its revert is decided at run time, so the plan does not preview it)'
        );
        // Main's plan reads Rev's child: the plan reads it too, and shows its rows at their worst case.
        expect(shown).toMatch(/\(decided at run time\) Rev \(/);
        expect(shown).toContain('(nested stack S~Rev: no journal record for this run');
        expect(reads(b)).toEqual(['S~Rev', 'S~Rev']);
      });

      it("a nested child's failed skip past a tail main's plan lacks reads no grandchild", async () => {
        const n = {
          logicalId: 'N',
          changeType: 'UPDATE',
          resourceType: 'AWS::CloudFormation::Stack',
          provisionedBy: 'sdk',
          physicalId: 'n-arn',
          previousState: {
            physicalId: 'n-arn',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: { Parameters: { P: 'same' } },
            attributes: {},
            dependencies: [],
          },
          // It sent what it had: nothing to revert.
          attemptedProperties: { Parameters: { P: 'same' } },
        } as unknown as FailedOperation;
        const getState = vi.fn(async (name: string) =>
          name === 'P~C'
            ? {
                state: {
                  version: 10,
                  stackName: 'P~C',
                  region: 'us-east-1',
                  outputs: {},
                  lastModified: 0,
                  // N's record is gone: its failed update is a skip.
                  resources: { F: rec('f-1') },
                },
              }
            : null
        );
        const lines = await previewNestedChildRevert(
          {
            getState,
            ...rollbackJournalFake({
              loadRollbackJournal: vi.fn(async (name: string) =>
                name === 'P~C'
                  ? {
                      segments: [
                        {
                          timestamp: 1,
                          runId: 'r1',
                          reason: 'no-rollback-failure',
                          initialDeploy: false,
                          operations: [],
                          failedOperations: [failedUpdate('F', rec('f-1')), n],
                        },
                      ],
                    }
                  : null
              ) as never,
            }),
          } as never,
          'P~C',
          'us-east-1',
          'r1',
          false,
          new Map(),
          new Map(),
          // A tail only this plan has: main's plan reads no child of a skipped row here.
          true,
          false
        );
        expect(lines.join('\n')).toContain(
          '(nested stack P~C~N: its revert is decided at run time, so the plan does not preview it)'
        );
        expect(getState.mock.calls.map((c) => c[0])).toEqual(['P~C']);
      });

      it("a nested child's completed skip past the gate reads no grandchild", async () => {
        const done = stackRow('Done', 'old', 'old');
        const getState = vi.fn(async (name: string) =>
          name === 'P~C'
            ? {
                state: {
                  version: 10,
                  stackName: 'P~C',
                  region: 'us-east-1',
                  outputs: {},
                  lastModified: 0,
                  resources: { F: rec('f-1'), G: rec('g-1'), Done: structuredClone(done.previousState!) },
                },
              }
            : null
        );
        const lines = await previewNestedChildRevert(
          {
            getState,
            ...rollbackJournalFake({
              loadRollbackJournal: vi.fn(async (name: string) =>
                name === 'P~C'
                  ? {
                      segments: [
                        {
                          timestamp: 1,
                          runId: 'r1',
                          reason: 'no-rollback-failure',
                          initialDeploy: false,
                          operations: [done],
                          // Each failed op's attempt may hold the other's revert: the pass is the run's.
                          failedOperations: [failedUpdate('F', rec('f-1')), failedUpdate('G', rec('g-1'))],
                        },
                      ],
                    }
                  : null
              ) as never,
            }),
          } as never,
          'P~C',
          'us-east-1',
          'r1',
          false
        );
        const shown = lines.join('\n');
        expect(decided(shown, 'Done')).toBe(true);
        expect(shown).toContain(
          '(nested stack P~C~Done: its revert is decided at run time, so the plan does not preview it)'
        );
        expect(getState.mock.calls.map((c) => c[0])).toEqual(['P~C']);
      });

      it("the overlay takes a row's child preview only when it names the same nested stack", () => {
        const tree = newVisit();
        const logger = {} as never;
        expect(new PlanWalk(true, tree, logger).descend('0|c|A', true, 'P~A')).toBeDefined();
        const overlay = new PlanWalk(false, tree, logger);
        expect(overlay.descend('0|c|A', true, 'P~A')?.visit.name).toBe('P~A');
        expect(overlay.descend('0|c|A', true, 'P~B')).toBeUndefined();
        expect(overlay.descend('0|c|B', true, 'P~B')).toBeUndefined();
      });

      it('keys each occurrence of a logical id in a segment phase apart', () => {
        const ops = ['A', 'B', 'A', 'A'].map((logicalId) => ({ op: { logicalId } }));
        expect(rowKeys('0|c', ops)).toEqual(['0|c|A#0', '0|c|B#0', '0|c|A#1', '0|c|A#2']);
        const tree = newVisit();
        const logger = {} as never;
        const main = new PlanWalk(true, tree, logger);
        const [a0, , a1] = rowKeys('0|c', ops);
        const first = main.descend(a0!, true, 'P~A')!.visit;
        const second = main.descend(a1!, true, 'P~A')!.visit;
        const overlay = new PlanWalk(false, tree, logger);
        expect(overlay.descend(a1!, true, 'P~A')?.visit).toBe(second);
        expect(overlay.descend(a0!, true, 'P~A')?.visit).toBe(first);
      });

      for (const order of ['revert,skip', 'skip,revert', 'revert,revert'] as const) {
        it(`a nested row journaled twice in one segment (${order}) shows each child preview main's plan shows, under its own row`, async () => {
          const n = stackRow('N', 'new', 'old');
          const other = order === 'revert,revert' ? stackRow('N', 'new', 'old') : stackRow('N', 'new', 'new');
          const ops = order === 'skip,revert' ? [other, n] : [n, other];
          const x = {
            logicalId: 'X',
            changeType: 'CREATE',
            resourceType: 'AWS::SNS::Topic',
            provisionedBy: 'sdk',
            physicalId: 'x-1',
            properties: {},
          } as unknown as CompletedOperation;
          const run = async (preview: typeof previewNestedChildRevert) => {
            let childReads = 0;
            const getState = vi.fn(async (name: string) =>
              name === 'P~C' || name === 'P~C~N'
                ? {
                    state: {
                      version: 10,
                      stackName: name,
                      region: 'us-east-1',
                      outputs: {},
                      lastModified: 0,
                      resources:
                        name === 'P~C'
                          ? { N: { ...structuredClone(n.previousState!), properties: { Parameters: { P: 'new' } } } }
                          : {
                              Y: {
                                physicalId: 'y-1',
                                resourceType: 'AWS::SNS::Topic',
                                provisionedBy: 'sdk',
                                properties: {},
                                attributes: {},
                                dependencies: [],
                              },
                              X: {
                                physicalId: 'x-1',
                                resourceType: 'AWS::SNS::Topic',
                                provisionedBy: 'sdk',
                                properties: {},
                                attributes: {},
                                dependencies: [],
                              },
                            },
                    },
                  }
                : null
            );
            const segment = (operations: CompletedOperation[]) => ({
              segments: [
                { timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations },
              ],
            });
            const backend = {
              getState,
              ...rollbackJournalFake({
                loadRollbackJournal: vi.fn(async (name: string) =>
                  name === 'P~C'
                    ? segment(ops)
                    : name === 'P~C~N'
                      ? // Each read of the child finds another journal: a subtree under the wrong row shows.
                        segment([childReads++ === 0 ? x : { ...x, logicalId: 'Y', physicalId: 'y-1' }])
                      : null
                ) as never,
              }),
            } as never;
            const lines = (await preview(backend, 'P~C', 'us-east-1', 'r1', false)).join('\n');
            return { lines, reads: getState.mock.calls.map((c) => c[0]) };
          };
          const ours = await run(previewNestedChildRevert);
          const mains = await run(mainPreviewNestedChildRevert as typeof previewNestedChildRevert);
          expect(mains.lines).toContain('nested stack P~C~N replays its own journal');
          if (order === 'revert,revert') expect(mains.lines).toMatch(/X [^\n]*\n[^\n]*revert +N[^\n]*\n[^\n]*\n[^\n]*Y /);
          expect(ours).toEqual(mains);
        });
      }

      it('a child previewed three times in one run shows and reads its grandchild only under the visit that reverts it', async () => {
        const n = stackRow('N', 'new', 'old');
        const getState = vi.fn(async (name: string) =>
          name === 'P~C'
            ? {
                state: {
                  version: 10,
                  stackName: 'P~C',
                  region: 'us-east-1',
                  outputs: {},
                  lastModified: 0,
                  resources: {
                    N: { ...structuredClone(n.previousState!), properties: { Parameters: { P: 'new' } } },
                  },
                },
              }
            : null
        );
        const backend = {
          getState,
          ...rollbackJournalFake({
            loadRollbackJournal: vi.fn(async (name: string) =>
              name === 'P~C'
                ? {
                    segments: [
                      { timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [n] },
                    ],
                  }
                : null
            ) as never,
          }),
        } as never;
        const childViews = new Map();
        const childMoves = new Map();
        const first = await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false, childViews, childMoves);
        // The visit that reverts N previews N's child, under N's row, and no later visit does.
        expect(first.join('\n')).toMatch(/revert +N \([^\n]*\n +\(nested stack P~C~N: /);
        const second = await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false, childViews, childMoves);
        // The second visit finds N reverted and skips it: main reads N's child once, on the first.
        expect(second.join('\n')).toMatch(/skip +N /);
        expect(second.join('\n')).not.toContain('P~C~N');
        const third = await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false, childViews, childMoves);
        expect(third.join('\n')).not.toContain('P~C~N');
        expect(getState.mock.calls.filter((c) => c[0] === 'P~C~N')).toHaveLength(1);
      });

      it("a nested child whose newer reader main's plan proves reads the grandchild main's plan reads", async () => {
        const n = stackRow('N', 'new', 'old');
        const k = { ...reader('k-1', 'a-1', PLAIN_READER_TYPE), dependencies: ['A'] };
        const getState = vi.fn(async (name: string) =>
          name === 'P~C'
            ? {
                state: {
                  version: 10,
                  stackName: 'P~C',
                  region: 'us-east-1',
                  outputs: {},
                  lastModified: 0,
                  resources: {
                    A: rec('a-1', [], 'new'),
                    K: k,
                    N: { ...structuredClone(n.previousState!), properties: { Parameters: { P: 'new' } } },
                  },
                },
              }
            : null
        );
        const seg = (timestamp: number, operations: CompletedOperation[]) => ({
          timestamp,
          runId: 'r1',
          reason: 'nested-pending-parent',
          initialDeploy: false,
          operations,
        });
        const lines = await previewNestedChildRevert(
          {
            getState,
            ...rollbackJournalFake({
              loadRollbackJournal: vi.fn(async (name: string) =>
                name === 'P~C'
                  ? {
                      segments: [
                        seg(1, [updateOp('A', rec('a-1', [], 'new'), rec('a-1', [], 'old')), n]),
                        seg(2, [unchangedReader('K', k)]),
                      ],
                    }
                  : null
              ) as never,
            }),
          } as never,
          'P~C',
          'us-east-1',
          'r1',
          false,
          new Map(),
          new Map(),
          // Only this plan is undecided: main's plan proves K and walks on into N's child.
          true,
          false
        );
        // The parent's undecided row moves nothing K reads: main's proof of K stands, as the run's does.
        expect(lines.join('\n')).not.toContain('Not rolling back this journal segment: K,');
        expect(getState.mock.calls.map((c) => c[0])).toEqual(['P~C', 'P~C~N']);
      });

      it("past where main's plan stops a nested child, an older parent segment reads no grandchild either", async () => {
        const n = stackRow('N', 'new', 'old');
        const k = { ...reader('k-1', 'a-1', PLAIN_READER_TYPE), dependencies: ['A'] };
        const getState = vi.fn(async (name: string) =>
          name === 'P~C'
            ? {
                state: {
                  version: 10,
                  stackName: 'P~C',
                  region: 'us-east-1',
                  outputs: {},
                  lastModified: 0,
                  resources: {
                    A: rec('a-1', [], 'new'),
                    K: k,
                    N: { ...structuredClone(n.previousState!), properties: { Parameters: { P: 'new' } } },
                  },
                },
              }
            : null
        );
        const seg = (timestamp: number, operations: CompletedOperation[]) => ({
          timestamp,
          runId: 'r1',
          reason: 'nested-pending-parent',
          initialDeploy: false,
          operations,
        });
        const childViews = new Map();
        const childMoves = new Map();
        const backend = {
            getState,
            ...rollbackJournalFake({
              loadRollbackJournal: vi.fn(async (name: string) =>
                name === 'P~C'
                  ? {
                      segments: [
                        seg(1, [updateOp('A', rec('a-1', [], 'new'), rec('a-1', [], 'old')), n]),
                        // A newer run's segment this revert does not replay, whose K no proof covers:
                        // main's plan refuses the older segment.
                        { ...seg(2, [updateOp('K', k, { ...k, properties: { ...k.properties, Value: 'before' } })]), runId: 'r2' },
                        // An older parent run's: main's view still has N at 'new', so main skips it.
                        { ...seg(0, [stackRow('N', 'old', 'new')]), runId: 'r0' },
                      ],
                    }
                  : null
              ) as never,
            }),
          } as never;
        // Only this plan walks on: main's stops at the older segment's refusal.
        // With nothing undecided above it, as main's plan, K's unproven newer update refuses.
        const asMain = await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false, new Map(), new Map(), false);
        expect(asMain.join('\n')).toMatch(/^ {4}REFUSED: Not rolling back this journal segment: K,/m);
        getState.mockClear();
        const first = await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false, childViews, childMoves, true, false);
        expect(first.join('\n')).toMatch(/^ {4}May be REFUSED at run time: Not rolling back this journal segment: K,/m);
        const older = await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r0', false, childViews, childMoves, false);
        expect(older.join('\n')).toMatch(/nested stack P~C~N: its revert is decided at run time/);
        expect(getState.mock.calls.map((c) => c[0])).toEqual(['P~C', 'P~C']);
      });

      it("a nested child's saved read from a segment its parent does not replay still seeds", async () => {
        const now = rec('r-1', [], 'new');
        const lines = await previewNestedChildRevert(
          {
            getState: vi.fn(async () => ({
              state: {
                version: 10,
                stackName: 'P~C',
                region: 'us-east-1',
                outputs: {},
                lastModified: 0,
                resources: { R: now },
              },
            })),
            ...rollbackJournalFake({
              loadRollbackJournal: vi.fn().mockResolvedValue({
                segments: [
                  {
                    timestamp: 1,
                    runId: 'r0',
                    reason: 'nested-pending-parent',
                    initialDeploy: false,
                    operations: [],
                    leftLiveReads: [
                      {
                        logicalId: 'B',
                        physicalId: 'b-1',
                        readers: [],
                        leftBy: [{ logicalId: 'Saved', physicalId: 's-1', resourceType: T, reads: [] }],
                      },
                    ],
                  },
                  {
                    timestamp: 2,
                    runId: 'r1',
                    reason: 'nested-pending-parent',
                    initialDeploy: false,
                    operations: [updateOp('R', now, rec('r-1', [], 'old'))],
                  },
                ],
              }),
            }),
          } as never,
          'P~C',
          'us-east-1',
          'r1',
          false
        );
        expect(decided(lines.join('\n'), 'R')).toBe(true);
      });

      it("past where main's plan stops, it reads no child", async () => {
        const rev = stackRow('Rev', 'new', 'old');
        const k = { ...reader('k-1', 'a-1', PLAIN_READER_TYPE), dependencies: ['A'] };
        const b = backend();
        const shown = await planText(
          {
            segments: [
              {
                ops: [updateOp('A', rec('a-1', [], 'new'), rec('a-1', [], 'old')), rev],
                extra: { runId: 'r1' },
              },
              {
                // K's newer op carries no previous record: a skip that leaves K reading A.
                ops: [
                  createOp('G', rec('g-1')),
                  { logicalId: 'K', changeType: 'UPDATE', resourceType: k.resourceType, provisionedBy: 'sdk', physicalId: 'k-1' } as CompletedOperation,
                ],
                failed: [failedUpdate('F', rec('f-1'))],
                extra: { runId: 'r2' },
              },
            ],
            state: {
              A: rec('a-1', [], 'new'),
              K: k,
              G: rec('g-1'),
              F: rec('f-1'),
              Rev: { ...structuredClone(rev.previousState!), properties: { Parameters: { P: 'new' } } },
            },
          },
          b
        );
        // Main's plan stops at this refusal; this one shows it as possible and walks on.
        expect(shown).toMatch(/^ {4}May be REFUSED at run time: Not rolling back this journal segment: K,/m);
        expect(shown).toContain(
          '(nested stack S~Rev: its revert is decided at run time, so the plan does not preview it)'
        );
        expect(reads(b)).toEqual([]);
      });

      it("past where main's plan stops, its failed pass reads no child either", async () => {
        const k = { ...reader('k-1', 'a-1', PLAIN_READER_TYPE), dependencies: ['A'] };
        const nRecord = { ...structuredClone(stackRow('N', 'old', 'old').previousState!) };
        const failedN = {
          logicalId: 'N',
          changeType: 'UPDATE',
          resourceType: 'AWS::CloudFormation::Stack',
          provisionedBy: 'sdk',
          physicalId: 'N-arn',
          previousState: nRecord,
          attemptedProperties: { Parameters: { P: 'new' } },
        } as unknown as FailedOperation;
        const b = backend();
        const shown = await planText(
          {
            segments: [
              {
                ops: [updateOp('A', rec('a-1', [], 'new'), rec('a-1', [], 'old'))],
                failed: [failedN],
                extra: { runId: 'r1' },
              },
              {
                ops: [
                  createOp('G', rec('g-1')),
                  { logicalId: 'K', changeType: 'UPDATE', resourceType: k.resourceType, provisionedBy: 'sdk', physicalId: 'k-1' } as CompletedOperation,
                ],
                failed: [failedUpdate('F', rec('f-1'))],
                extra: { runId: 'r2' },
              },
            ],
            state: { A: rec('a-1', [], 'new'), K: k, G: rec('g-1'), F: rec('f-1'), N: nRecord },
            revertFailed: true,
          },
          b
        );
        expect(shown).toMatch(/^ {4}May be REFUSED at run time/m);
        expect(shown).toMatch(/\(decided at run time\) N \(/);
        expect(reads(b)).toEqual([]);
      });

      it('two segments with one timestamp keep their own descents', async () => {
        const rev = stackRow('Rev', 'new', 'old');
        const again = stackRow('Rev', 'old', 'old');
        const b = backend();
        await planText(
          {
            segments: [
              { ops: [again], extra: { runId: 'r0', timestamp: 7 } },
              { ops: [rev], extra: { runId: 'r1', timestamp: 7 } },
            ],
            state: { Rev: { ...structuredClone(rev.previousState!), properties: { Parameters: { P: 'new' } } } },
          },
          b
        );
        // Only the newer segment's revert reads Rev's child; the older one skips it.
        expect(reads(b)).toEqual(['S~Rev', 'S~Rev']);
      });

      it("a child read that fails before its journal read settles reads each once", async () => {
        let settle: (v: null) => void = () => undefined;
        const getState = vi.fn(async () => {
          throw new Error('denied');
        });
        const loadRollbackJournal = vi.fn(() => new Promise<null>((resolve) => (settle = resolve)));
        const pending = previewNestedChildRevert({ getState, loadRollbackJournal } as never, 'P~C', 'us-east-1', 'r1', false);
        await new Promise((resolve) => setTimeout(resolve, 0));
        settle(null);
        const lines = await pending;
        expect(lines.join('\n')).toMatch(/could not preview its revert/);
        expect(getState).toHaveBeenCalledTimes(1);
        expect(loadRollbackJournal).toHaveBeenCalledTimes(1);
      });

      it("makes exactly the S3 reads the plan with the gate off makes, which are main's", async () => {
        const gated = backend();
        await planText(journal(), gated);
        const off = backend();
        const spy = vi.spyOn(PlannedGate.prototype, 'held').mockReturnValue(new Set());
        try {
          const shown = await planText(journal(), off);
          expect(shown).not.toMatch(/decided at run time/);
        } finally {
          spy.mockRestore();
        }
        expect(reads(gated)).toEqual(['S~Rev', 'S~Rev']);
        expect(reads(gated)).toEqual(reads(off));
      });
    });
  });

  describe('a newer rollback that puts a reader back clears the older segment it would stop', () => {
    const rec = (
      physicalId: string,
      resourceType: string,
      properties: Record<string, unknown>,
      dependencies: string[] = []
    ): ResourceState =>
      ({ physicalId, resourceType, provisionedBy: 'sdk', properties, attributes: {}, dependencies }) as ResourceState;
    const upd = (
      logicalId: string,
      resourceType: string,
      physicalId: string,
      before: Record<string, unknown>,
      after: Record<string, unknown>,
      dependencies: string[] = []
    ) =>
      ({
        logicalId,
        changeType: 'UPDATE',
        resourceType,
        provisionedBy: 'sdk',
        physicalId,
        properties: after,
        previousState: rec(physicalId, resourceType, before, dependencies),
      }) as unknown as CompletedOperation;
    const STACK = 'AWS::CloudFormation::Stack';
    const sub = (raw: boolean) => ({ TopicArn: 'topic-arn', RawMessageDelivery: raw });
    const child = {
      segments: [
        {
          timestamp: 1,
          runId: 'r1',
          reason: 'nested-pending-parent',
          initialDeploy: false,
          operations: [upd('Topic', 'AWS::SNS::Topic', 'topic-arn', { DisplayName: 'first' }, { DisplayName: 'second' })],
        },
        {
          timestamp: 2,
          runId: 'r2',
          reason: 'nested-pending-parent',
          initialDeploy: false,
          operations: [upd('Subscription', 'AWS::SNS::Subscription', 'sub-arn', sub(false), sub(true), ['Topic'])],
        },
      ],
    };
    const childState = {
      version: 10,
      stackName: 'S~Child',
      region: 'us-east-1',
      outputs: {},
      lastModified: 0,
      resources: {
        Topic: rec('topic-arn', 'AWS::SNS::Topic', { DisplayName: 'second' }),
        Subscription: rec('sub-arn', 'AWS::SNS::Subscription', sub(true), ['Topic']),
      },
    };
    // Each failed deploy's failed create seeds the run's delete registry: every row after it is the run's.
    const failing = {
      logicalId: 'FailingQueue',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
    } as unknown as FailedOperation;
    const childRow = (from: string, to: string) =>
      upd('Child', STACK, 'child-arn', { Parameters: { P: from } }, { Parameters: { P: to } });

    it('shows no newer-resource refusal the run does not make (#9601)', async () => {
      const backend = {
        getState: vi.fn(async (name: string) => (name === 'S~Child' ? { state: structuredClone(childState) } : null)),
        ...rollbackJournalFake({
          loadRollbackJournal: vi.fn(async (name: string) => (name === 'S~Child' ? structuredClone(child) : null)) as never,
        }),
      };
      const shown = await planText(
        {
          segments: [
            { ops: [childRow('a', 'b')], failed: [failing], extra: { runId: 'r1' } },
            { ops: [childRow('b', 'c')], failed: [failing], extra: { runId: 'r2' } },
          ],
          state: { Child: rec('child-arn', STACK, { Parameters: { P: 'c' } }) },
        },
        backend
      );
      // The gate leaves the child's rows to the run, and the run reverts both: the newer rollback
      // puts Subscription back before the older segment's check reads it.
      expect(shown).toMatch(/\(decided at run time\) Subscription /);
      expect(shown).toMatch(/- revert +Topic \(AWS::SNS::Topic\)/);
      expect(shown).not.toContain('Not rolling back this journal segment');
    });

    it("walks past a reader whose newer replacement orphan the run strips with no --revert-failed", async () => {
      const topic = (name: string) => ({ DisplayName: name });
      const failedUpdate = {
        logicalId: 'Subscription',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Subscription',
        provisionedBy: 'sdk',
        physicalId: 'sub-arn',
        previousState: rec('sub-arn', 'AWS::SNS::Subscription', sub(true), ['Topic']),
        attemptedProperties: sub(false),
      } as unknown as FailedOperation;
      const orphan = {
        logicalId: 'Subscription',
        changeType: 'CREATE',
        resourceType: 'AWS::SNS::Subscription',
        provisionedBy: 'sdk',
        physicalId: 'sub-orphan',
        physicalIdRecoveredFromError: true,
        replacedPhysicalId: 'sub-arn',
        replacedResourceType: 'AWS::SNS::Subscription',
      } as unknown as FailedOperation;
      const shown = await planText({
        segments: [
          { ops: [upd('Topic', 'AWS::SNS::Topic', 'topic-arn', topic('first'), topic('second'))] },
          { ops: [upd('Subscription', 'AWS::SNS::Subscription', 'sub-arn', sub(false), sub(true), ['Topic'])] },
          { ops: [], failed: [failedUpdate, orphan] },
        ],
        state: {
          Topic: rec('topic-arn', 'AWS::SNS::Topic', topic('second')),
          Subscription: rec('sub-arn', 'AWS::SNS::Subscription', sub(true), ['Topic']),
        },
      });
      // The run strips the orphan and its update before the pop, so the newer rollback's proof of
      // Subscription stands unless that save fails: the older segment's check is the run's.
      expect(shown).not.toMatch(/^ *REFUSED: /m);
      expect(shown).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: Subscription,/);
      expect(shown).toMatch(/- revert +Topic \(AWS::SNS::Topic\)/);
    });

    it('holds no proof in doubt for a newer failed update alone, which never makes its id newer', async () => {
      const failedUpdate = {
        logicalId: 'Subscription',
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Subscription',
        provisionedBy: 'sdk',
        physicalId: 'sub-arn',
        previousState: rec('sub-arn', 'AWS::SNS::Subscription', sub(true), ['Topic']),
        attemptedProperties: sub(false),
      } as unknown as FailedOperation;
      const shown = await planText({
        segments: [
          { ops: [upd('Topic', 'AWS::SNS::Topic', 'topic-arn', { DisplayName: 'a' }, { DisplayName: 'b' })] },
          { ops: [], failed: [failedUpdate] },
        ],
        state: {
          Topic: rec('topic-arn', 'AWS::SNS::Topic', { DisplayName: 'b' }),
          Subscription: rec('sub-arn', 'AWS::SNS::Subscription', sub(true), ['Topic']),
        },
        revertFailed: true,
      });
      expect(shown).not.toContain('Not rolling back this journal segment');
      expect(shown).toMatch(/- revert +Topic \(AWS::SNS::Topic\)/);
    });
  });
});
