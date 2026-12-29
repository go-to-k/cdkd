/**
 * A delete-first reversal of A deletes A's new copy before re-creating the old one. An in-place
 * reader T whose revert fails stays on its new record, naming that copy: the reversal must not
 * delete it under a reader whose failure it already knows, and runs after T's revert unless T's
 * write needs A's re-create.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario, T_NEW, type Scenario } from './_listed-copy-readers-driver.js';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import { stillNamingNewCopy } from '../../../src/deployment/rollback-executor/delete-first-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/deployment/replacement-name-holder.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/replacement-name-holder.js')>();
  return {
    ...actual,
    reverseReplacementNewHoldsName: vi.fn(() => ({
      holds: true,
      known: true,
      diagnosis: 'the new resource holds the name',
    })),
  };
});

/** T updated in place reading A, its revert failing; A replaced delete-first. */
const issue = (extra: Partial<Scenario> = {}): Scenario => ({
  arm: 'create',
  source: 'loaded',
  shape: 'settled',
  automatic: false,
  targetSkip: 'restored',
  targetReadsReplaced: 'delete-first',
  targetRevertFails: true,
  ...extra,
});

/** As `cdkd rollback` replays two segments: T's update in the older one, beside A's. */
const segmented = (extra: Partial<Scenario> = {}): Partial<Scenario> => ({
  targetSkip: 'absent-baseline',
  segments: [['RA', 'A'], ['T']],
  olderTargetUpdate: true,
  unsharedSegments: true,
  ...extra,
});

type Run = Awaited<ReturnType<typeof runScenario>>;

function expectKeptForT(run: Run): void {
  expect(run.live.has('a-new')).toBe(true);
  expect(run.deleted).not.toContain('a-new');
  expect(run.state['A']?.physicalId).toBe('a-new');
  expect(run.state['T']?.physicalId).toBe(T_NEW);
  expect(run.warnings.join('\n')).toContain(
    'Not reversing the replacement of A yet: T did not revert and still uses its new resource (a-new), which this reversal deletes before re-creating the old one. State and the rollback journal keep the new resource; re-running `cdkd rollback` reverts it first, then reverses it.'
  );
  expect(run.result.failures).toBe(2);
}

describe("a delete-first reversal keeps the new copy a failed reader's record names (#9465)", () => {
  it("one segment: T's old record reads nothing, so its revert runs first and its failure holds A", async () => {
    const run = await runScenario(issue({ targetOldReadsNothing: true }));
    expect(run.steps.indexOf('T:all')).toBeLessThan(run.steps.indexOf('A:all'));
    expectKeptForT(run);
  });

  it('two segments: the older segment reverts T before A', async () => {
    const run = await runScenario(issue(segmented({ targetOldReadsNothing: true })));
    expectKeptForT(run);
  });

  it('a create-first reversal whose re-create collides keeps it the same way', async () => {
    const run = await runScenario(
      issue({ targetReadsReplaced: 'renamed', targetOldReadsNothing: true, recreateCollides: true })
    );
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.warnings.join('\n')).toContain(
      'Not reversing the replacement of A yet: T did not revert and still uses its new resource (a-new)'
    );
  });

  it('controls: a reader whose revert succeeds lets A go', async () => {
    for (const extra of [{ targetOldReadsNothing: true }, {}]) {
      const run = await runScenario(issue({ ...extra, targetRevertFails: false }));
      expect(run.deleted).toContain('a-new');
      expect(run.state['A']?.physicalId).toBe('a-old-2');
      expect(run.result.failures).toBe(0);
    }
  });

  it("a reader whose revert AWS refuses for good (a lost copy) holds A for good", async () => {
    const run = await runScenario(issue({ targetSkip: 'lost-copy', targetRevertFails: false }));
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.warnings.join('\n')).toContain(
      "Rollback: not reversing the replacement of A: T, whose previous configuration names a copy lost before this deploy, still uses its new resource (a-new), which this reversal cannot keep, so it is left as the deploy made it."
    );
  });

  it('a one-step create-first reversal keeps the new copy listed for a failed reader', async () => {
    const run = await runScenario(
      issue({ targetReadsReplaced: 'renamed', renamedOneStep: true, targetOldReadsNothing: true })
    );
    expect(run.steps).toEqual(['T:all', 'A:all']);
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
    expect(run.saved.supersededResources?.map((e) => e.state.physicalId)).toEqual(['a-new']);
    expect(run.warnings.join('\n')).toContain(
      'the new resource (a-new) was not deleted: T, whose copy stays after its rollback step failed, still uses it.'
    );
  });

  it('a one-step create-first reversal whose new copy cannot be listed refuses up front', async () => {
    const run = await runScenario(
      issue({
        targetReadsReplaced: 'renamed',
        renamedOneStep: true,
        unlistableRead: true,
        targetOldReadsNothing: true,
      })
    );
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.touched.filter((id) => id === 'A')).toEqual([]);
    expect(run.warnings.join('\n')).toContain(
      'Not reversing the replacement of A yet: T did not revert and still uses its new resource (a-new), which this reversal cannot keep.'
    );
  });

  it('a one-step create-first reversal keeps the new copy listed for a lost-copy reader', async () => {
    const run = await runScenario(
      issue({
        targetReadsReplaced: 'renamed',
        renamedOneStep: true,
        targetSkip: 'lost-copy',
        targetRevertFails: false,
      })
    );
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.saved.supersededResources?.map((e) => e.state.physicalId)).toEqual(['a-new']);
    expect(run.warnings.join('\n')).toContain(
      'the new resource (a-new) was not deleted: T, whose previous configuration names a copy lost before this deploy, still uses it.'
    );
  });

  it('a nested child revert names no --orphan for A', async () => {
    const run = await runScenario(
      issue({ targetOldReadsNothing: true, targetRevertFails: 'invalid', nested: true })
    );
    expect(run.live.has('a-new')).toBe(true);
    expect(run.warnings.join('\n')).toContain('Not reversing the replacement of A yet');
    expect(run.warnings.join('\n')).not.toContain('With --orphan, name A too');
  });

  it('an invalid-request refusal names --orphan for A too', async () => {
    const run = await runScenario(
      issue({ targetOldReadsNothing: true, targetRevertFails: 'invalid' })
    );
    expect(run.live.has('a-new')).toBe(true);
    expect(run.warnings.join('\n')).toContain(
      'With --orphan, name A too: this reversal cannot keep its new resource beside the old one.'
    );
  });

  it("control: a failed reader whose record no longer names A does not hold it", async () => {
    const run = await runScenario(
      issue({ targetOldReadsNothing: true, targetReadsNothing: true })
    );
    expect(run.deleted).toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
    expect(run.result.failures).toBe(1);
  });
});

describe("a reader whose revert needs A's re-create runs after it and is warned of (#9465)", () => {
  for (const seg of [false, true]) {
    it(`${seg ? 'two segments' : 'one segment'}: T's old record reads A`, async () => {
      const run = await runScenario(issue(seg ? segmented() : {}));
      // T's write names A's re-created copy, which needs the new one deleted first.
      expect(run.deleted).toContain('a-new');
      expect(run.state['A']?.physicalId).toBe('a-old-2');
      expect(run.state['T']?.physicalId).toBe(T_NEW);
      expect(run.warnings).toContain(
        "  Rollback: T may still name a copy of A that no longer exists: this rollback deleted the new one to re-create the old one. Re-running `cdkd rollback` retries its revert, or `cdkd deploy S` re-converges it."
      );
      expect(run.result.failures).toBe(1);
    });
  }

  it('no warning when the revert succeeds', async () => {
    const run = await runScenario(issue({ targetRevertFails: false }));
    expect(run.warnings.join('\n')).not.toContain('may still name a copy');
  });

  for (const nested of [{ nested: true }, { nestedChildStack: 'Parent-Child' }]) {
    it(`a nested child's rollback names the top-level deploy (${Object.keys(nested)[0]})`, async () => {
      const run = await runScenario(issue(nested));
      expect(run.warnings.join('\n')).toContain(
        'or a deploy of the top-level stack re-converges it.'
      );
    });
  }
});

const sdk = (physicalId: string, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType: 'AWS::SNS::Topic',
  properties: { DisplayName: physicalId },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

describe('the delete-first reversal is ordered after a reader the plan would otherwise put later', () => {
  // The forward deploy completed A, then T (reads A's new copy only), then R (reads A in both
  // records). R's revert needs A's re-create, and the base order alone left T after both.
  const ops: CompletedOperation[] = [
    {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-new',
      previousState: sdk('a-old'),
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    },
    {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 't-1',
      previousState: { ...sdk('t-1'), properties: { DisplayName: 't-before' } },
    },
    {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'r-1',
      previousState: { ...sdk('r-1', ['A']), properties: { DisplayName: 'r-before' } },
    },
  ];
  const state: Record<string, ResourceState> = {
    A: sdk('a-new'),
    T: sdk('t-1', ['A']),
    R: sdk('r-1', ['A']),
  };

  it("T's revert runs before A; R's after", () => {
    const steps = replaySteps(ops, structuredClone(state)).map((s) => s.op.logicalId);
    expect(steps.indexOf('T')).toBeLessThan(steps.indexOf('A'));
    expect(steps.indexOf('A')).toBeLessThan(steps.indexOf('R'));
  });

  it('a dependent step that leaves no copy behind is not moved ahead of A', () => {
    // C's CREATE was replaced by a later attempt: its record is not this op's, so the replay skips it.
    const withSkipped: CompletedOperation[] = [
      ops[0]!,
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: 'c-1',
      },
    ];
    const steps = replaySteps(withSkipped, {
      A: sdk('a-new'),
      C: sdk('c-later', ['A']),
    }).map((s) => s.op.logicalId);
    expect(steps).toEqual(['A', 'C']);
  });
});

describe('only a reversal that cannot keep its new copy waits for its readers', () => {
  it('an op already reversed (its record back on the old copy) keeps its place', () => {
    const steps = replaySteps(
      [
        {
          logicalId: 'A',
          changeType: 'UPDATE',
          resourceType: 'AWS::SNS::Topic',
          provisionedBy: 'sdk',
          physicalId: 'a-new',
          previousState: sdk('a-old'),
          oldResourceRetained: false,
          oldDeletedBeforeCreate: true,
        },
        {
          logicalId: 'D',
          changeType: 'CREATE',
          resourceType: 'AWS::SNS::Topic',
          provisionedBy: 'sdk',
          physicalId: 'd-1',
        },
      ],
      { A: sdk('a-old'), D: sdk('d-1', ['A']) }
    ).map((s) => s.op.logicalId);
    expect(steps).toEqual(['A', 'D']);
  });

  it("a split re-create of a copy no entry can list waits for a reader's revert that does not need it (#9531)", () => {
    const unlistable = (physicalId: string, dependencies: string[] = []): ResourceState => ({
      ...sdk(physicalId, dependencies),
      resourceType: 'Custom::Unlistable',
      noEchoLeaves: [['DisplayName']],
    });
    const update = (logicalId: string, physicalId: string, previousState: ResourceState) => ({
      logicalId,
      changeType: 'UPDATE' as const,
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk' as const,
      physicalId,
      previousState,
    });
    const steps = replaySteps(
      [
        {
          ...update('A', 'a-new', unlistable('a-old')),
          resourceType: 'Custom::Unlistable',
          oldResourceRetained: false,
        },
        update('T', 't-1', { ...sdk('t-1'), properties: { DisplayName: 't-before' } }),
        update('R', 'r-1', { ...sdk('r-1', ['A']), properties: { DisplayName: 'r-before' } }),
      ],
      { A: unlistable('a-new'), T: sdk('t-1', ['A']), R: sdk('r-1', ['A']) }
    ).map((s) => `${s.op.logicalId}:${s.part}`);
    expect(steps).toEqual(['T:all', 'A:recreate', 'R:all', 'A:delete-new']);
  });
});

describe('which failed readers hold the new copy', () => {
  it('only those whose current record still names it', () => {
    const s = {
      op: { logicalId: 'A' },
      stateResources: { T: sdk('t-1', ['A']), U: sdk('u-1', ['B']), V: sdk('v-1') },
    } as unknown as Parameters<typeof stillNamingNewCopy>[0];
    expect(stillNamingNewCopy(s, ['T', 'U', 'V', 'W'])).toEqual(['T']);
  });
});
