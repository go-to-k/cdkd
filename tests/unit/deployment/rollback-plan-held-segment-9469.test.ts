/**
 * The plan of a top-level segment a newer record reads for sure: past that hold the run, not the
 * plan, proves what the segment's unheld rows meet, so those rows show as decided at run time.
 */
import { describe, expect, it } from 'vite-plus/test';
import { planText, upstream, type Journal } from './_repoint-plan-harness.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const topic = (id: string, tag: string, dependencies: string[] = []): ResourceState => ({
  ...upstream(id, tag),
  dependencies,
});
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

/** A's segment, which T (a newer deploy's record) reads: A is held for sure. */
const heldSegment = (failed: FailedOperation[], state: Record<string, ResourceState>): Journal => ({
  segments: [{ ops: [inPlace('A', 'a-1')], failed, extra: { supersededLogicalIds: ['T'] } }],
  state: { A: topic('a-1', 'new'), T: topic('t-1', 'new', ['A']), ...state },
  revertFailed: true,
});

describe('the plan past a sure hold (#9469)', () => {
  it('labels an unrechecked mismatched failed create as decided at run time', async () => {
    // Its id came from the create's error, so main's plan would ask AWS whether x-1 is X's record.
    const x = {
      logicalId: 'X',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      physicalId: 'x-1',
      physicalIdRecoveredFromError: true,
    } as unknown as FailedOperation;
    const shown = await planText(heldSegment([x], { X: topic('x-2', 'new') }));
    expect(shown).toMatch(/^ {4}HELD A: /m);
    const lines = shown.split('\n');
    const label = lines.findIndex((line) => /^ {2}- \(decided at run time\) X \(/.test(line));
    expect(label).toBeGreaterThan(-1);
    // What the plan knows of the row stays shown below the label.
    expect(lines[label + 1]).toMatch(/^ {2}- \S+ +X \(AWS::SNS::Topic\)/);
  });

  it("says an unheld failed nested-stack row's child is not previewed", async () => {
    const child = {
      physicalId: 'arn:aws:cloudformation:us-east-1:1:stack/S-Child/1',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: { TemplateURL: 'https://example.com/old.json' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    } as ResourceState;
    const failed = {
      logicalId: 'Child',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      physicalId: child.physicalId,
      previousState: child,
      attemptedProperties: { TemplateURL: 'https://example.com/new.json' },
    } as unknown as FailedOperation;
    const shown = await planText(heldSegment([failed], { Child: child }));
    expect(shown).toMatch(/^ {4}HELD A: /m);
    expect(shown).toContain(
      '(nested stack S~Child: its revert is decided at run time, so the plan does not preview it)'
    );
  });

  it('keeps a reader that may yet settle off the sure line: its op is a shown row the run may hold', async () => {
    // T reads A and cannot settle; U reads B and carries an unsettled property the run may settle.
    const journal: Journal = {
      segments: [
        { ops: [inPlace('A', 'a-1'), inPlace('B', 'b-1')], extra: { supersededLogicalIds: ['T', 'U'] } },
      ],
      state: {
        A: topic('a-1', 'new'),
        B: topic('b-1', 'new'),
        T: topic('t-1', 'new', ['A']),
        U: { ...topic('u-1', 'new', ['B']), unsettledProperties: ['Tag'] },
      },
    };
    const shown = await planText(journal);
    const lines = shown.split('\n');
    expect(lines.filter((line) => /^ {4}HELD /.test(line))).toEqual([
      expect.stringMatching(/^ {4}HELD A: left as the newer deploy left them, because T, which a newer deploy wrote and its rollback left in state, reads A$/),
    ]);
    const may = lines.filter((line) => line.startsWith('    May be HELD at run time: '));
    expect(may).toHaveLength(1);
    expect(may[0]).toMatch(/^ {4}May be HELD at run time: B: left as the newer deploy left them, because .*U, which a newer deploy wrote and its rollback left in state, reads B/);
    expect(lines.some((line) => /^ {2}- revert +B \(/.test(line))).toBe(true);
    expect(lines.some((line) => /^ {2}- \S+ +A \(/.test(line))).toBe(false);
  });

  it('names why the closure holds each op, on the sure line and the possible line', async () => {
    // D's and C's reverts write old records reading A and B: each runs after the op it reads.
    const after = (logicalId: string, id: string, reads: string): CompletedOperation =>
      ({ ...inPlace(logicalId, id), previousState: topic(id, 'old', [reads]) }) as CompletedOperation;
    const journal: Journal = {
      segments: [
        {
          ops: [inPlace('A', 'a-1'), inPlace('B', 'b-1'), after('D', 'd-1', 'A'), after('C', 'c-1', 'B')],
          extra: { supersededLogicalIds: ['T', 'U'] },
        },
      ],
      state: {
        A: topic('a-1', 'new'),
        B: topic('b-1', 'new'),
        C: topic('c-1', 'new'),
        D: topic('d-1', 'new'),
        T: topic('t-1', 'new', ['A']),
        U: { ...topic('u-1', 'new', ['B']), unsettledProperties: ['Tag'] },
      },
    };
    const lines = (await planText(journal)).split('\n');
    expect(lines.filter((line) => /^ {4}HELD /.test(line))).toEqual([
      "    HELD A, D: left as the newer deploy left them, because T, which a newer deploy wrote and its rollback left in state, reads A. D comes after A in this rollback's order",
    ]);
    expect(lines.filter((line) => line.startsWith('    May be HELD at run time: '))).toEqual([
      expect.stringMatching(/^ {4}May be HELD at run time: B, C: left as the newer deploy left them, because .*U, which a newer deploy wrote and its rollback left in state, reads B\. C comes after B in this rollback's order/),
    ]);
  });

  it('shows an op naming the held op’s inline policy on the sure HELD line', async () => {
    const policy = (id: string, tag: string, roles: string[]): ResourceState => ({
      physicalId: id,
      resourceType: 'AWS::IAM::Policy',
      properties: { PolicyName: 'P', Roles: roles, PolicyDocument: { Tag: tag } },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const update = (logicalId: string, roles: string[]): CompletedOperation =>
      ({
        logicalId,
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::Policy',
        provisionedBy: 'sdk',
        physicalId: 'P',
        properties: policy('P', 'new', roles).properties,
        previousState: policy('P', 'old', roles),
      }) as unknown as CompletedOperation;
    const journal: Journal = {
      segments: [{ ops: [update('W', ['r']), update('X', ['r'])], extra: { supersededLogicalIds: ['T'] } }],
      state: { W: policy('P', 'new', ['r']), X: policy('P', 'new', ['r']), T: topic('t-1', 'new', ['W']) },
    };
    expect(await planText(journal)).toMatch(/^ {4}HELD W, X: /m);
  });

  it('says the run may hold more where the segment’s failed pass may move what its ops read', async () => {
    // F's old copy was deleted first: the failed pass re-creates it, which the run's order follows.
    const f = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      physicalId: 'f-2',
      oldDeletedBeforeCreate: true,
      previousState: topic('f-1', 'old'),
      attemptedProperties: { Tag: 'new' },
    } as unknown as FailedOperation;
    const shown = await planText(heldSegment([f], { F: topic('f-2', 'new') }));
    expect(shown).toMatch(/^ {4}HELD A: /m);
    expect(shown).toMatch(/May be HELD at run time: .*a resource this rollback may move/);
  });
});

