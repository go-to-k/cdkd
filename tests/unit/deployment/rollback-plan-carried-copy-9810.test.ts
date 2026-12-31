/**
 * The plan of a rollback whose record holds a copy only an earlier run re-created: the run skips
 * an unvouched copy, keeps the segment journaled and goes no further; a vouched one is deleted.
 */
import { describe, it, expect } from 'vite-plus/test';
import { planText, type Journal } from './_repoint-plan-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const role = (physicalId: string, tag: string, roleId: string): ResourceState => ({
  physicalId,
  resourceType: 'AWS::IAM::Role',
  properties: { Description: tag },
  attributes: { RoleId: roleId },
  dependencies: [],
  provisionedBy: 'sdk',
});

const topic = (physicalId: string, tag: string): ResourceState => ({
  physicalId,
  resourceType: 'AWS::SNS::Topic',
  properties: { Tag: tag },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

const topicUpdate = (logicalId: string): CompletedOperation =>
  ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: 'AWS::SNS::Topic',
    provisionedBy: 'sdk',
    physicalId: `${logicalId}-1`,
    properties: { Tag: 'new' },
    previousState: topic(`${logicalId}-1`, 'old'),
  }) as unknown as CompletedOperation;

function journal(vouched: boolean, act: 'create' | 'update'): Journal {
  const op = (
    act === 'create'
      ? {
          logicalId: 'C',
          changeType: 'CREATE',
          resourceType: 'AWS::IAM::Role',
          provisionedBy: 'sdk',
          physicalId: 'c-0',
          properties: { Description: 'new' },
        }
      : {
          logicalId: 'C',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::Role',
          provisionedBy: 'sdk',
          physicalId: 'c-0',
          properties: { Description: 'new' },
          previousState: role('c-0', 'old', 'AROAORIGINAL'),
        }
  ) as unknown as CompletedOperation;
  return {
    segments: [
      { ops: [topicUpdate('O')] },
      {
        ops: [op],
        extra: {
          recreatedCopies: { C: { 'c-0': 'c-copy-1' } },
          ...(vouched && {
            recreatedLinks: { C: [{ from: 'c-0', to: 'c-copy-1', identity: 'AROACOPYONE' }] },
          }),
        },
      },
    ],
    state: { C: role('c-copy-1', 'new', 'AROACOPYONE'), O: topic('O-1', 'new') },
  };
}

const segmentOf = (shown: string, n: number): string =>
  shown.split(/\n(?=\s*Segment \d)/).find((b) => new RegExp(`^\\s*Segment ${n}\\b`).test(b)) ?? '';

describe('plan of a copy only an earlier rollback run re-created', () => {
  it('an unvouched copy of a CREATE: the plan shows the skip and that the run stops there', async () => {
      const shown = await planText(journal(false, 'create'));
      expect(segmentOf(shown, 2)).toMatch(/^\s*- skip\s+C \(/m);
      expect(segmentOf(shown, 2)).toMatch(
        /^ *STOPS here: the run skips C on a copy only an earlier run re-created/m
      );
      // The older segment the run never reaches is the run's to decide, never a sure revert.
      expect(segmentOf(shown, 1)).toMatch(/decided at run time/);
  });

  it('a vouched copy of a CREATE: the plan deletes it and the walk goes on', async () => {
    const shown = await planText(journal(true, 'create'));
    expect(segmentOf(shown, 2)).toMatch(/^\s*- delete\S*\s+C \(/m);
    expect(shown).not.toMatch(/STOPS here|May stop here/);
    expect(segmentOf(shown, 1)).not.toMatch(/decided at run time/);
    expect(segmentOf(shown, 1)).toMatch(/^\s*- revert\s+O \(/m);
  });

  it('a reversal of a copy an earlier run vouched on: the plan says the run may stop there', async () => {
    const shown = await planText({
      segments: [
        { ops: [topicUpdate('O')] },
        {
          ops: [
            {
              logicalId: 'C',
              changeType: 'UPDATE',
              resourceType: 'AWS::IAM::Role',
              provisionedBy: 'sdk',
              physicalId: 'c-new',
              wasReplaced: true,
              properties: { Description: 'new' },
              previousState: role('c-old', 'old', 'AROAOLD'),
            } as unknown as CompletedOperation,
          ],
          extra: {
            recreatedCopies: { C: { 'c-new': 'c-copy-1' } },
            recreatedLinks: { C: [{ from: 'c-new', to: 'c-copy-1', identity: 'AROACOPYONE' }] },
          },
        },
      ],
      state: { C: role('c-copy-1', 'new', 'AROACOPYONE'), O: topic('O-1', 'new') },
    });
    expect(segmentOf(shown, 2)).toMatch(/^\s*- reverse-replace\s+C \(/m);
    expect(segmentOf(shown, 2)).toMatch(/^ *May stop here at run time: if the run skips C /m);
    expect(segmentOf(shown, 1)).toMatch(/decided at run time/);
  });
});

describe('an in-place revert on a copy only an earlier run re-created (#9445)', () => {
  it('vouched: the run reads its identity first, so the plan says it may stop there', async () => {
    const shown = await planText(journal(true, 'update'));
    expect(segmentOf(shown, 2)).toMatch(/^\s*- revert\s+C \(/m);
    expect(segmentOf(shown, 2)).toMatch(/^ *May stop here at run time: if the run skips C /m);
    expect(segmentOf(shown, 1)).toMatch(/decided at run time/);
  });

  it('unvouched: no revert is planned, and none of its stops', async () => {
    const shown = await planText(journal(false, 'update'));
    expect(segmentOf(shown, 2)).not.toMatch(/^\s*- revert\s+C \(/m);
    expect(segmentOf(shown, 2)).not.toMatch(/May stop here at run time: if the run skips C /);
  });

  it('a vouched policy-only step reads the identity too', async () => {
    const j = journal(true, 'update');
    const op = j.segments[1]!.ops[0] as unknown as Record<string, unknown>;
    op['previousState'] = { ...role('c-0', 'new', 'AROAORIGINAL'), deletionPolicy: 'Retain' };
    const shown = await planText(j);
    expect(segmentOf(shown, 2)).toMatch(/^\s*- revert\s+C \(.*\[DeletionPolicy \/ UpdateReplacePolicy only/m);
    expect(segmentOf(shown, 2)).toMatch(/May stop here at run time: if the run skips C /);
  });
});

describe('a re-adoption of a kept old copy', () => {
  it('reads no identity: the plan shows no stop', async () => {
    const shown = await planText({
      segments: [
        { ops: [topicUpdate('O')] },
        {
          ops: [
            {
              logicalId: 'C',
              changeType: 'UPDATE',
              resourceType: 'AWS::IAM::Role',
              provisionedBy: 'sdk',
              physicalId: 'c-new',
              wasReplaced: true,
              oldResourceRetained: true,
              properties: { Description: 'new' },
              previousState: role('c-old', 'old', 'AROAOLD'),
            } as unknown as CompletedOperation,
          ],
          extra: {
            recreatedCopies: { C: { 'c-new': 'c-copy-1' } },
            recreatedLinks: { C: [{ from: 'c-new', to: 'c-copy-1', identity: 'AROACOPYONE' }] },
          },
        },
      ],
      state: { C: role('c-copy-1', 'new', 'AROACOPYONE'), O: topic('O-1', 'new') },
    });
    expect(segmentOf(shown, 2)).toMatch(/re-adopt/);
    expect(shown).not.toMatch(/STOPS here|May stop here/);
  });
});

describe('a nested stack\'s stop reaches only its own parent', () => {
  it('a sibling, and the stopped stack\'s own older segments, take no stop', async () => {
    const { linkStop, noteChildStop, takeChildStop } = await import(
      '../../../src/cli/commands/rollback/preview-link-stops.js'
    );
    takeChildStop();
    const none = { sure: [], may: [] };
    const lines: string[] = [];
    noteChildStop('S~A', 'sure');
    expect(linkStop('S~B', none, false, false, (l) => lines.push(l))).toBeUndefined();
    expect(linkStop('S~A', none, false, false, (l) => lines.push(l))).toBeUndefined();
    expect(lines).toEqual([]);
    expect(linkStop('S', none, false, false, (l) => lines.push(l))).toBe('sure');
    expect(lines).toEqual([
      "    STOPS here: a nested stack's revert above stops, so this segment fails and no older one is rolled back",
    ]);
    expect(linkStop('S', none, false, false, (l) => lines.push(l))).toBeUndefined();
  });
});
