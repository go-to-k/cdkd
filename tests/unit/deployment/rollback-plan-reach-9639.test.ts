/**
 * go-to-k/cdkd#9639: a move decides only the rows it reaches. A row no moved value reaches keeps
 * what the plan knows of it; a row it reaches still shows its worst case.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  PLAIN_READER_TYPE,
  planText,
  reader,
  repointLine,
  replacedX,
  unchangedReader,
  upstream,
  type Journal,
} from './_repoint-plan-harness.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const topic = (id: string, tag: string): ResourceState => ({ ...upstream(id, tag), dependencies: [] });

const arn = (n: number) => `arn:aws:batch:us-east-1:1:job-definition/jd:${n}`;
const jobDef = (n: number): ResourceState => ({
  physicalId: 'jd',
  resourceType: 'AWS::Batch::JobDefinition',
  properties: { Revision: n },
  attributes: { JobDefinitionArn: arn(n) },
  dependencies: [],
  provisionedBy: 'sdk',
});
/** An in-place revert minting a new revision: it moves its readers, and deletes nothing. */
const revertG = {
  logicalId: 'G',
  changeType: 'UPDATE',
  resourceType: 'AWS::Batch::JobDefinition',
  provisionedBy: 'sdk',
  physicalId: 'jd',
  properties: { Revision: 2 },
  previousState: jobDef(1),
} as unknown as CompletedOperation;

const inPlace = (logicalId: string, id: string): CompletedOperation =>
  ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: 'AWS::SNS::Topic',
    provisionedBy: 'sdk',
    physicalId: id,
    properties: { Tag: 'new' },
    previousState: topic(id, 'old'),
  }) as unknown as CompletedOperation;

const undecided = (shown: string, id: string): boolean =>
  new RegExp(`decided at run time\\) ${id} \\(`).test(shown);

describe('a move decides only the rows it reaches (#9639)', () => {
  it("an older segment's row no moved value reaches keeps what the plan knows of it", async () => {
    const same = topic('same-1', 'new');
    const journal: Journal = {
      segments: [{ ops: [unchangedReader('Same', same)] }, { ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: {
        X: upstream('x-new-2', 'new'),
        Param: reader('param-1', 'x-old-1', PLAIN_READER_TYPE),
        Same: same,
      },
    };
    const shown = await planText(journal);
    expect(repointLine(shown, 'Param')).toContain('restores for X');
    expect(shown).toMatch(/- skip +Same \([^)]*\) — already reverted/);
    expect(undecided(shown, 'Same')).toBe(false);
  });

  it("a newer revert minting a revision leaves its own id to the run's newer-reader check", async () => {
    // The revert answers a new revision, so the run cannot prove G put back: G stays newer, and it
    // reads D, which the older segment changes.
    const withD = (n: number): ResourceState => ({ ...jobDef(n), dependencies: ['D'] });
    const revert = {
      ...revertG,
      previousState: withD(1),
    } as unknown as CompletedOperation;
    const journal: Journal = {
      segments: [{ ops: [inPlace('D', 'd-1')] }, { ops: [revert] }],
      state: { G: withD(2), D: topic('d-1', 'new') },
    };
    const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
    expect(older).toMatch(/^ {4}(May be REFUSED at run time|REFUSED):/m);
  });

  it('a custom reader outside the journal that a move reaches leaves the older check to the run', async () => {
    // Its update may answer another physical id; a copy a policy keeps then reads P, which the older
    // segment changes, and that copy is checked whether or not the reader is a newer resource.
    const journal: Journal = {
      segments: [{ ops: [inPlace('P', 'p-1')] }, { ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: {
        X: upstream('x-new-2', 'new'),
        P: topic('p-1', 'new'),
        R: { ...reader('r-1', 'x-old-1'), dependencies: ['X', 'P'] },
      },
    };
    const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
    expect(older).toMatch(/^ {4}(May be REFUSED at run time|REFUSED):/m);
  });

  it("a failed custom resource's own move, with no reader, leaves the older check to the run", async () => {
    // Its revert may answer another physical id; a copy a policy keeps then reads D, which the
    // older segment changes, though no newer id is left.
    const x = (tag: string): ResourceState => ({
      ...reader('x-1', 'd-1'),
      dependencies: ['D'],
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', Tag: tag },
    });
    const failedX = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'Custom::Reader',
      provisionedBy: 'sdk',
      physicalId: 'x-1',
      previousState: x('old'),
      attemptedProperties: x('new').properties,
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [{ ops: [inPlace('D', 'd-1')] }, { ops: [], failed: [failedX] }],
      state: { X: x('new'), D: topic('d-1', 'new') },
      revertFailed: true,
    };
    const older = (await planText(journal)).split('Segment 1/2')[1] ?? '';
    expect(older).toMatch(/^ {4}(May be REFUSED at run time|REFUSED):/m);
  });

  it("an older segment's row a replacement's move reaches still shows its worst case", async () => {
    const param = reader('param-1', 'x-old-1', PLAIN_READER_TYPE);
    const journal: Journal = {
      segments: [{ ops: [unchangedReader('Param', param)] }, { ops: [replacedX('x-old-1', 'x-new-2')] }],
      state: { X: upstream('x-new-2', 'new'), Param: param },
    };
    const shown = await planText(journal);
    expect(undecided(shown.slice(shown.indexOf('Segment 1/2')), 'Param')).toBe(true);
  });
});
