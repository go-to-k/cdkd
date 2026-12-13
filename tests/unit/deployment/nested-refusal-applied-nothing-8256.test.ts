/**
 * go-to-k/cdkd#8256: a nested child that throws before writing a rollback
 * journal segment of its own (a declined or refused `--require-approval`
 * question, a parameter constraint, a plan refusal) applied nothing its
 * parent's `AWS::CloudFormation::Stack` row can revert. The row must be
 * journaled as a refusal that applied nothing, and `--revert-failed` must
 * plan nothing for it: its revert replays a child segment never written.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  isRefusedBeforeApplying,
  markRefusedBeforeApplying,
  markStackBoundary,
  noteChildProgress,
  withChildJournalProbe,
} from '../../../src/deployment/prior-attempt-scope.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { settleJournalAfterCleanRollback } from '../../../src/deployment/deploy-engine/rollback/settle.js';
import { writeRollbackJournalSegment } from '../../../src/deployment/deploy-engine/rollback/journal-write.js';
import type { RollbackDeps } from '../../../src/deployment/deploy-engine/rollback/deps.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { DeploymentNotApprovedError, ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceState } from '../../../src/types/state.js';

const NESTED = 'AWS::CloudFormation::Stack';
const ROW = 'ChildNestedStackResource';
const CHILD = `Parent~${ROW}`;

/** The parent row's error, as the deploy engine wraps a provider failure. */
const rowError = (cause: unknown): ProvisioningError =>
  new ProvisioningError(`Failed to update resource ${ROW}`, NESTED, ROW, undefined, cause as Error);

describe('withChildJournalProbe (go-to-k/cdkd#8256)', () => {
  const thrown = () => new Error('the child failed');
  const run = (steps: Array<Parameters<typeof noteChildProgress>[1]>) =>
    withChildJournalProbe(CHILD, async () => {
      for (const step of steps) noteChildProgress(CHILD, step);
      throw thrown();
    });

  it.each<[string, Array<Parameters<typeof noteChildProgress>[1]>, boolean]>([
    ['threw before executing any resource', [], true],
    ['threw while executing, nothing journaled (a failed final save)', ['executing'], false],
    ['wrote a segment it kept (--no-rollback, a partial rollback)', ['executing', 'written'], false],
    ['rolled itself back cleanly and popped its segment', ['executing', 'written', 'popped'], true],
    ['popped its segment and kept a failed-only one', ['executing', 'written', 'popped', 'written'], false],
    ['wrote two segments and popped one', ['executing', 'written', 'written', 'popped'], false],
  ])('a child that %s: leftNothing is %s', async (_name, steps, leftNothing) => {
    expect(await run(steps)).toMatchObject({ leftNothing });
  });

  it("a grandchild's progress is its own probe's, and another stack's is not the child's", async () => {
    let inner: unknown;
    const outer = await withChildJournalProbe(CHILD, async () => {
      inner = await withChildJournalProbe(`${CHILD}~Grand`, async () => {
        noteChildProgress(`${CHILD}~Grand`, 'executing');
        throw thrown();
      });
      noteChildProgress('Parent', 'executing');
      throw thrown();
    });
    expect(inner).toMatchObject({ leftNothing: false });
    expect(outer).toMatchObject({ leftNothing: true });
  });

  it('the journal writer notes every segment it sends, and no empty one', async () => {
    // Every read of the deps throws: the note must precede anything the write reads.
    const deps = new Proxy({} as RollbackDeps, {
      get() {
        throw new Error('deps read');
      },
    });
    const op = { logicalId: 'Q', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue' };
    const writing = await withChildJournalProbe(CHILD, async () => {
      await writeRollbackJournalSegment(deps, CHILD, [op as never], [], 'no-rollback-failure', false).catch(
        () => undefined
      );
      throw thrown();
    });
    expect(writing).toMatchObject({ leftNothing: false });
    const empty = await withChildJournalProbe(CHILD, async () => {
      await writeRollbackJournalSegment(deps, CHILD, [], [], 'no-rollback-failure', false);
      throw thrown();
    });
    expect(empty).toMatchObject({ leftNothing: true });
  });

  it("a clean rollback's settle notes the segment it popped, and not one it failed to pop", async () => {
    const depsPopping = (pop: () => Promise<void>) =>
      ({
        stateBackend: { popRollbackJournalSegment: vi.fn(pop) },
        stackRegion: 'us-east-1',
        logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
      }) as unknown as RollbackDeps;
    const settled = (deps: RollbackDeps) =>
      withChildJournalProbe(CHILD, async () => {
        noteChildProgress(CHILD, 'executing');
        noteChildProgress(CHILD, 'written');
        await settleJournalAfterCleanRollback(deps, CHILD, [], false);
        throw thrown();
      });
    expect(await settled(depsPopping(async () => undefined))).toMatchObject({ leftNothing: true });
    expect(
      await settled(
        depsPopping(async () => {
          throw new Error('S3 down');
        })
      )
    ).toMatchObject({ leftNothing: false });
  });

  it('a deploy notes its resource execution before anything it runs can throw', async () => {
    const engine = new Proxy({} as DeployEngine, {
      get() {
        throw new Error('engine read');
      },
    });
    const outcome = await withChildJournalProbe(CHILD, async () => {
      await (executeDeployment as (...a: unknown[]) => Promise<unknown>)(
        engine,
        { Resources: {} },
        { resources: {} },
        new Map(),
        {},
        [],
        CHILD,
        { Resources: {} }
      );
    });
    expect(outcome).toMatchObject({ leftNothing: false });
  });

  it('passes a result through', async () => {
    await expect(withChildJournalProbe(CHILD, async () => 7)).resolves.toEqual({ result: 7 });
  });
});

describe("the child stack boundary decides the parent row's verdict (go-to-k/cdkd#8256)", () => {
  // Every shape a child can throw: the verdict reads none of it.
  const SHAPES: Array<[string, () => unknown]> = [
    ['a declined approval', () => new DeploymentNotApprovedError('not approved')],
    ['a plain refusal', () => new Error('Parameter Env must be one of AllowedValues')],
    ['a refused-marked error', () => markRefusedBeforeApplying(new Error('refused'))],
    [
      'a child row error sharing the parent row id (overrideLogicalId)',
      () =>
        new ProvisioningError(
          `Failed to update resource ${ROW}`,
          NESTED,
          ROW,
          undefined,
          markRefusedBeforeApplying(new DeploymentNotApprovedError('grandchild declined'))
        ),
    ],
    ['a child row error naming another id', () => new ProvisioningError('x', 'AWS::SQS::Queue', 'Q')],
    ['a non-Error-like cause chain end', () => new Error('wrapped', { cause: 'text' })],
  ];
  for (const [shape, make] of SHAPES) {
    it(`${shape}: refused when the child left nothing to revert, applied otherwise`, () => {
      expect(isRefusedBeforeApplying(rowError(markStackBoundary(make(), true)), ROW)).toBe(true);
      expect(isRefusedBeforeApplying(rowError(markStackBoundary(make(), false)), ROW)).toBe(false);
    });
  }
});

describe('--revert-failed plans nothing for a nested row that applied nothing (go-to-k/cdkd#8256)', () => {
  const previousState = { physicalId: 'arn:nested', resourceType: NESTED, properties: {} } as ResourceState;
  const queue = { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } as ResourceState;
  const state = { [ROW]: previousState, Q: queue };
  const op = (over: Partial<FailedOperation>): FailedOperation =>
    ({
      logicalId: ROW,
      changeType: 'UPDATE',
      resourceType: NESTED,
      physicalId: 'arn:nested',
      previousState,
      ...over,
    }) as FailedOperation;

  it('skips a refused nested row (no attempted bag)', () => {
    expect(classifyFailedOp(op({}), state)).toBe('skip-failed-noop');
  });

  it('still reverts a nested row whose child deploy ran (attempted bag journaled)', () => {
    expect(classifyFailedOp(op({ attemptedProperties: { TemplateURL: 'x' } }), state)).toBe(
      'revert-failed-update'
    );
  });

  it('leaves a non-nested refused UPDATE as it was', () => {
    expect(
      classifyFailedOp(
        op({ logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q', previousState: queue }),
        state
      )
    ).toBe('revert-failed-update');
  });
});
