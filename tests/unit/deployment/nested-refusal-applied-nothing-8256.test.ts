/**
 * go-to-k/cdkd#8256: a nested child that refuses before changing anything (a
 * declined or refused `--require-approval` question, a plan refusal) fails its
 * parent's `AWS::CloudFormation::Stack` row. The row must be journaled as a
 * refusal that applied nothing, and `--revert-failed` must plan nothing for it:
 * its revert replays a child journal segment the refusal never wrote.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  requireDeploymentApproval,
  requireOldCopiesApproval,
  requireOutputsOnlyApproval,
} from '../../../src/deployment/deployment-approval.js';
import {
  isRefusedBeforeApplying,
  markRefusedBeforeApplying,
  refusingBeforeApplying,
} from '../../../src/deployment/prior-attempt-scope.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { DeploymentNotApprovedError, ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const NESTED = 'AWS::CloudFormation::Stack';
const ROW = 'ChildNestedStackResource';

type Approver = (r: DeploymentApprovalRequest) => Promise<boolean>;

/** How the operator's side ends the question: every way it refuses. */
const REFUSALS: Array<[string, Approver]> = [
  ['a "no"', async () => false],
  [
    'a refusal to ask (no terminal)',
    async () => {
      throw new Error('stdin is not interactive');
    },
  ],
];

const oldCopyState: Pick<StackState, 'supersededResources' | 'resources'> = {
  resources: {},
  supersededResources: [
    {
      logicalId: 'Q',
      supersededAt: 1,
      state: { physicalId: 'old-q', resourceType: 'AWS::SQS::Queue', properties: {} },
    },
  ],
};

/** Every exported question, as a nested child engine asks it. */
const QUESTIONS: Array<[string, (approve: Approver) => Promise<unknown>]> = [
  [
    'requireDeploymentApproval',
    (approve) =>
      requireDeploymentApproval({
        options: { requireApproval: 'any-change', approveDeployment: approve },
        stackName: `Parent~${ROW}`,
        changes: [{ logicalId: 'R', changeType: 'UPDATE', resourceType: 'AWS::IAM::Role', propertyChanges: [] }],
        records: { R: { physicalId: 'r', resourceType: 'AWS::IAM::Role', properties: {} } as ResourceState },
        template: { Resources: {} },
      }),
  ],
  [
    'requireOldCopiesApproval',
    (approve) =>
      requireOldCopiesApproval({
        options: { requireApproval: 'destructive', approveDeployment: approve },
        stackName: `Parent~${ROW}`,
        state: oldCopyState,
      }),
  ],
  [
    'requireOutputsOnlyApproval',
    (approve) =>
      requireOutputsOnlyApproval({
        options: { requireApproval: 'any-change', approveDeployment: approve },
        stackName: `Parent~${ROW}`,
      }),
  ],
];

/** The parent row's error, as the deploy engine wraps a provider failure. */
const rowError = (cause: unknown): ProvisioningError =>
  new ProvisioningError(`Failed to update resource ${ROW}`, NESTED, ROW, undefined, cause as Error);

describe('every refusal of a nested child question reads as applied-nothing on the parent row (go-to-k/cdkd#8256)', () => {
  for (const [question, ask] of QUESTIONS) {
    for (const [refusal, approve] of REFUSALS) {
      it(`${question}: ${refusal}`, async () => {
        const error = await ask(approve).then(
          () => undefined,
          (e: unknown) => e
        );
        expect(error).toBeInstanceOf(Error);
        expect(isRefusedBeforeApplying(rowError(error), ROW)).toBe(true);
      });
    }
    it(`${question}: a question after the row's deadline expired`, async () => {
      vi.useFakeTimers();
      try {
        let inner: Promise<unknown> | undefined;
        const row = withResourceDeadline(
          async () => {
            await new Promise((r) => setTimeout(r, 5_000));
            inner = ask(async () => true);
            return inner;
          },
          { warnAfterMs: 1_000, timeoutMs: 2_000, onTimeout: () => new Error('row timed out') }
        );
        const rowSettled = expect(row).rejects.toThrow('row timed out');
        await vi.advanceTimersByTimeAsync(5_000);
        await rowSettled;
        const error = await inner!.then(
          () => undefined,
          (e: unknown) => e
        );
        expect(error).toMatchObject({ code: 'DEPLOY_APPROVAL_AFTER_TIMEOUT' });
        expect(isRefusedBeforeApplying(rowError(error), ROW)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("a grandchild's refusal never marks the row above its child", () => {
    const decline = markRefusedBeforeApplying(new DeploymentNotApprovedError('not approved'));
    const childRowError = new ProvisioningError(
      'Failed to update resource GrandchildRow',
      NESTED,
      'GrandchildRow',
      undefined,
      decline
    );
    expect(isRefusedBeforeApplying(rowError(childRowError), ROW)).toBe(false);
  });
});

describe('refusingBeforeApplying', () => {
  it('passes a result through and marks what the step throws', async () => {
    await expect(refusingBeforeApplying(async (n: number) => n + 1)(1)).resolves.toBe(2);
    const thrown = new Error('refused');
    const error = await refusingBeforeApplying(async () => {
      throw thrown;
    })().catch((e: unknown) => e);
    expect(error).toBe(thrown);
    expect(isRefusedBeforeApplying(error, 'Any')).toBe(true);
  });

  it('rethrows a non-Error unchanged', async () => {
    await expect(
      refusingBeforeApplying(async () => {
        throw 'text';
      })()
    ).rejects.toBe('text');
  });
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
