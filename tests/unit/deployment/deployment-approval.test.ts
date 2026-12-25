import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  approveLateReplacement,
  requireDeploymentApproval,
  requireOldCopiesApproval,
} from '../../../src/deployment/deployment-approval.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { renderApprovalRequest } from '../../../src/cli/commands/require-approval.js';

const NESTED = 'AWS::CloudFormation::Stack';
const rec = (resourceType = 'AWS::SQS::Queue'): ResourceState =>
  ({ physicalId: 'p', resourceType, properties: {} }) as ResourceState;
const change = (
  logicalId: string,
  changeType: ResourceChange['changeType'],
  resourceType = 'AWS::SQS::Queue'
): ResourceChange => ({ logicalId, changeType, resourceType, propertyChanges: [] });

function run(
  level: 'never' | 'any-change' | 'broadening' | 'destructive',
  changes: readonly ResourceChange[],
  approve: (r: DeploymentApprovalRequest) => Promise<boolean>,
  extra: {
    recreateTargetIds?: string[];
    records?: Record<string, ResourceState>;
    allowChange?: readonly string[];
    reportAllowed?: (message: string) => void;
  } = {}
): Promise<boolean> {
  return requireDeploymentApproval({
    options: {
      requireApproval: level,
      approveDeployment: approve,
      allowChange: extra.allowChange && new ChangeAllowance(extra.allowChange),
    },
    stackName: 'S',
    changes,
    records:
      extra.records ?? Object.fromEntries(changes.map((c) => [c.logicalId, rec(c.resourceType)])),
    template: { Resources: {} },
    recreateTargetIds: extra.recreateTargetIds,
    reportAllowed: extra.reportAllowed,
  });
}

describe('requireDeploymentApproval', () => {
  let approve: ReturnType<typeof vi.fn<(r: DeploymentApprovalRequest) => Promise<boolean>>>;
  beforeEach(() => {
    approve = vi.fn(async () => true);
  });

  it('asks under destructive for a --recreate-via-* target, which the deploy replaces', async () => {
    await run('destructive', [change('Fn', 'UPDATE')], approve, { recreateTargetIds: ['Fn'] });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0].destructiveChanges).toEqual([
      {
        stackName: 'S',
        logicalId: 'Fn',
        resourceType: 'AWS::SQS::Queue',
        impact: 'WILL_REPLACE',
        // go-to-k/cdkd#6713: destroyed, then created.
        earlyDelete: 'recreate',
      },
    ]);
  });

  it('H-3 (go-to-k/cdkd#4705): an approver that answers without asking (--yes) reports that no one was asked', async () => {
    const yes = Object.assign(vi.fn(async () => true), { autoApproves: true as const });
    await expect(run('any-change', [change('Q', 'CREATE')], yes)).resolves.toBe(false);
    expect(yes).toHaveBeenCalledTimes(1);
    await expect(run('any-change', [change('Q', 'CREATE')], approve)).resolves.toBe(true);
  });

  describe('says whether an allowChange rule can help (go-to-k/cdkd#9118)', () => {
    const SERVERLESS = 'AWS::Serverless::Application';
    it.each([
      ['destructive', [change('Q', 'DELETE')], true],
      ['destructive', [change('N', 'DELETE', NESTED)], false],
      ['destructive', [change('N', 'DELETE', SERVERLESS)], false],
      ['destructive', [change('N', 'DELETE', NESTED), change('Q', 'DELETE')], true],
      ['destructive', [change('N', 'DELETE', NESTED), change('Q', 'CREATE')], false],
      ['any-change', [change('Q', 'CREATE')], true],
      ['any-change', [change('N', 'CREATE', NESTED)], false],
      ['any-change', [change('N', 'DELETE', NESTED), change('Q', 'UPDATE')], true],
    ] as const)('%s, case %#', async (level, changes, helps) => {
      await run(level, changes, approve);
      expect(approve.mock.calls[0]![0].allowChangeCanHelp === true).toBe(helps);
      // The real filter agrees: a rule for every type leaves fewer changes exactly when it helps.
      const { changes: left } = new ChangeAllowance(['**::**']).filter({
        check: level,
        changes: changes.filter((c) => level === 'any-change' || c.changeType !== 'CREATE'),
        records: Object.fromEntries(changes.map((c) => [c.logicalId, rec(c.resourceType)])),
      });
      const before = changes.filter((c) => level === 'any-change' || c.changeType !== 'CREATE');
      expect(left.length < before.length).toBe(helps);
    });

    it.each([
      ['destructive', NESTED, 'AWS::SQS::Queue'],
      ['any-change', NESTED, 'AWS::SQS::Queue'],
      ['destructive', 'AWS::SQS::Queue', NESTED],
    ] as const)('%s: not when the type changes from %s to %s', async (level, from, to) => {
      await run(level, [change('N', 'UPDATE', to)], approve, { records: { N: rec(from) } });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0]![0].allowChangeCanHelp).toBeUndefined();
    });

    it('does not when only an old copy is deleted', async () => {
      const state = { supersededResources: [{ logicalId: 'Q', state: rec() }], resources: {} };
      await requireOldCopiesApproval({
        options: { requireApproval: 'destructive', approveDeployment: approve },
        stackName: 'S',
        state: state as unknown as StackState,
      });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0]![0].allowChangeCanHelp).toBeUndefined();
    });
  });

  describe('broadening (go-to-k/cdkd#4601)', () => {
    const doc = (...actions: string[]) => ({
      Version: '2012-10-17',
      Statement: actions.map((Action) => ({ Effect: 'Allow', Action, Resource: '*' })),
    });
    const before = { PolicyName: 'P', Roles: ['r'], PolicyDocument: doc('s3:GetObject') };
    const policyUpdate = (after: unknown): ResourceChange => ({
      logicalId: 'Pol',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Policy',
      currentProperties: before,
      propertyChanges: [
        { path: 'PolicyDocument', oldValue: before.PolicyDocument, newValue: after, requiresReplacement: false },
      ],
    });
    const records = { Pol: { physicalId: 'p', resourceType: 'AWS::IAM::Policy', properties: before } as ResourceState };

    it('derives security changes after excluding only the allowed policy', async () => {
      const second = { ...policyUpdate(doc('s3:GetObject', 's3:DeleteObject')), logicalId: 'Other' };
      const reportAllowed = vi.fn();
      await requireDeploymentApproval({
        options: {
          requireApproval: 'broadening',
          approveDeployment: approve,
          allowChange: new ChangeAllowance(['broadening=S/Role/Policy']),
        },
        stackName: 'S',
        changes: [policyUpdate(doc('s3:GetObject', 's3:PutObject')), second],
        records: {
          Pol: { ...records.Pol, constructPath: 'S/Role/Policy/Resource' },
          Other: records.Pol,
        },
        template: { Resources: {} },
        reportAllowed,
      });
      const request = approve.mock.calls[0]![0];
      expect(request.securityChanges).toContain('s3:DeleteObject');
      expect(request.securityChanges).not.toContain('s3:PutObject');
      expect(request.allowChangeCanHelp).toBe(true);
      expect(request.allowedChanges).toContain('S/Role/Policy');
      expect(request.allowedChanges).not.toContain('s3:PutObject');
      expect(reportAllowed).not.toHaveBeenCalled();
    });

    it('reports an allowed broadening once and proceeds without asking', async () => {
      const reportAllowed = vi.fn();
      const result = await run(
        'broadening',
        [policyUpdate(doc('s3:GetObject', 's3:PutObject'))],
        approve,
        {
          allowChange: ['broadening=AWS::IAM::Policy'],
          records,
          reportAllowed,
        }
      );

      expect(result).toBe(false);
      expect(approve).not.toHaveBeenCalled();
      expect(reportAllowed).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          "S: AWS::IAM::Policy Pol (allowed by 'broadening=AWS::IAM::Policy')"
        )
      );
    });

    it('asks for a change that broadens a policy, handing the security table to the approver', async () => {
      await run('broadening', [policyUpdate(doc('s3:GetObject', 's3:PutObject'))], approve, { records });
      expect(approve).toHaveBeenCalledTimes(1);
      const request = approve.mock.calls[0]![0];
      expect(request.level).toBe('broadening');
      expect(request.securityChanges).toContain('s3:PutObject');
    });

    it('does not ask for a narrowing, a non-security change, or a destructive one', async () => {
      await run('broadening', [policyUpdate(doc())], approve, { records });
      await run('broadening', [change('Q', 'CREATE'), change('T', 'DELETE')], approve);
      await run('broadening', [change('Fn', 'UPDATE')], approve, { recreateTargetIds: ['Fn'] });
      expect(approve).not.toHaveBeenCalled();
    });
  });

  it('does not ask under destructive for a plain in-place update', async () => {
    await run('destructive', [change('Fn', 'UPDATE')], approve);
    expect(approve).not.toHaveBeenCalled();
  });

  describe('--allow-change', () => {
    const delay = { path: 'DelaySeconds', oldValue: 1, newValue: 2, requiresReplacement: false };
    const visibility = {
      path: 'VisibilityTimeout',
      oldValue: 2,
      newValue: 3,
      requiresReplacement: false,
    };
    const queueUpdate = { ...change('Q', 'UPDATE'), propertyChanges: [delay] };
    const records = { Q: { ...rec(), constructPath: 'S/Queue/Resource' } };

    it.each([
      [
        'on the same resource',
        [{ ...queueUpdate, propertyChanges: [delay, visibility] }],
        { update: 1, create: 0, delete: 0 },
      ],
      [
        'on a different resource',
        [queueUpdate, change('Other', 'CREATE')],
        { update: 0, create: 1, delete: 0 },
      ],
    ] satisfies [string, ResourceChange[], Record<string, number>][]) (
      'asks under any-change for an unallowed change %s',
      async (_label, changes, counts) => {
        const reportAllowed = vi.fn();
        await expect(
          run('any-change', changes, approve, {
            allowChange: ['any-change=S/Queue#DelaySeconds'],
            records,
            reportAllowed,
          })
        ).resolves.toBe(true);

        expect(approve).toHaveBeenCalledTimes(1);
        const request = approve.mock.calls[0]![0];
        expect(request.counts).toEqual(counts);
        const rendered = renderApprovalRequest(request);
        expect(rendered.match(/change\(s\) allowed by --allow-change/g)).toHaveLength(1);
        expect(rendered).toContain('S/Queue#DelaySeconds');
        expect(rendered).toContain(
          'Stack includes updates and "--require-approval" is set to \'any-change\'.'
        );
        expect(reportAllowed).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['any-change', 'destructive'],
      ['destructive', 'any-change'],
    ] as const)(
      'under %s, still asks about a deletion allowed only for %s',
      async (level, otherCheck) => {
        const reportAllowed = vi.fn();
        await expect(
          run(level, [change('Q', 'DELETE')], approve, {
            allowChange: [`${otherCheck}=S/Queue`],
            records,
            reportAllowed,
          })
        ).resolves.toBe(true);

        expect(approve).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            level,
            counts: { update: 0, create: 0, delete: 1 },
          })
        );
        expect(approve.mock.calls[0]![0].allowedChanges).toBeUndefined();
        expect(reportAllowed).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['only the queue is allowed', ['destructive=S/Queue'], true],
      [
        'all destructive changes are allowed',
        ['destructive=S/Queue', 'destructive=AWS::SNS::Topic'],
        false,
      ],
    ] as const)('checks destructive changes when %s', async (_label, rules, prompted) => {
      const reportAllowed = vi.fn();
      await expect(
        run(
          'destructive',
          [change('Q', 'DELETE'), change('Topic', 'DELETE', 'AWS::SNS::Topic')],
          approve,
          {
            allowChange: rules,
            records: { ...records, Topic: rec('AWS::SNS::Topic') },
            reportAllowed,
          }
        )
      ).resolves.toBe(prompted);

      if (prompted) {
        expect(approve).toHaveBeenCalledTimes(1);
        const request = approve.mock.calls[0]![0];
        expect(request.destructiveChanges).toMatchObject([{ logicalId: 'Topic' }]);
        expect(request.counts).toEqual({ create: 0, update: 0, delete: 1 });
        const rendered = renderApprovalRequest(request);
        expect(rendered).toContain('S: AWS::SNS::Topic Topic will be destroyed');
        expect(rendered).not.toContain('S/Queue Q will be destroyed');
        expect(rendered).toContain("S/Queue (allowed by 'destructive=S/Queue')");
        expect(reportAllowed).not.toHaveBeenCalled();
      } else {
        expect(approve).not.toHaveBeenCalled();
        expect(reportAllowed).toHaveBeenCalledTimes(1);
        expect(reportAllowed.mock.calls[0]![0]).toContain('2 change(s) allowed by --allow-change');
        expect(reportAllowed.mock.calls[0]![0]).toContain(
          "S/Queue (allowed by 'destructive=S/Queue')"
        );
        expect(reportAllowed.mock.calls[0]![0]).toContain(
          "S: AWS::SNS::Topic Topic (allowed by 'destructive=AWS::SNS::Topic')"
        );
      }
    });
  });

  it.each(['any-change', 'destructive'] as const)('under %s, a matching selector cannot excuse old copies', async (level) => {
    const reportAllowed = vi.fn();
    await requireDeploymentApproval({
      options: {
        requireApproval: level,
        approveDeployment: Object.assign(approve, { autoApproves: true }),
        allowChange: new ChangeAllowance(['AWS::SQS::Queue']),
      },
      stackName: 'S',
      changes: [change('Q', 'DELETE')],
      records: { Q: rec() },
      supersededResources: [{ logicalId: 'Q', supersededAt: 1, state: { ...rec(), physicalId: 'old' } }],
      template: { Resources: {} },
      reportAllowed,
    });
    expect(approve.mock.calls[0]![0].destructiveChanges).toMatchObject([{ logicalId: 'Q', oldCopy: true }]);
    expect(reportAllowed).toHaveBeenCalledTimes(1);
  });

  it('keeps approval for a deleted child whose contents have no engine to ask', async () => {
    await requireDeploymentApproval({
      options: {
        requireApproval: 'destructive',
        approveDeployment: approve,
        allowChange: new ChangeAllowance([NESTED]),
      },
      stackName: 'S',
      changes: [change('Child', 'DELETE', NESTED)],
      records: { Child: rec(NESTED) },
      template: { Resources: {} },
    });
    expect(approve.mock.calls[0]![0].destructiveChanges).toMatchObject([{ logicalId: 'Child' }]);
  });

  it('under any-change, leaves nested-stack updates to the child engines', async () => {
    await run('any-change', [change('Child', 'UPDATE', NESTED), change('Q', 'NO_CHANGE')], approve);
    expect(approve).not.toHaveBeenCalled();
  });

  it.each(['DeletionPolicy', 'UpdateReplacePolicy'] as const)(
    'asks the parent for a nested %s change beside a pre-approved update',
    async (attribute) => {
      const child = {
        ...change('Child', 'UPDATE', NESTED),
        attributeChanges: [{ attribute, oldValue: 'Retain', newValue: 'Delete' }],
      };
      const fn = {
        ...change('Fn', 'UPDATE', 'AWS::Lambda::Function'),
        propertyChanges: [{ path: 'Code', oldValue: 'v1', newValue: 'v2', requiresReplacement: false }],
      };
      await run('any-change', [fn, child], approve, { allowChange: ['AWS::Lambda::Function#Code'] });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0]![0].counts.update).toBe(1);
    }
  );

  it('asks on the child plan when a nested queue update has an unallowed property', async () => {
    const stackName = 'S~Child';
    const state: StackState = {
      stackName,
      region: 'us-east-1',
      version: 10,
      resources: { Q: { ...rec(), properties: { DelaySeconds: 1, VisibilityTimeout: 2 } } },
      outputs: {},
      lastModified: 0,
    };
    const template = {
      Resources: {
        Q: {
          Type: 'AWS::SQS::Queue',
          Properties: { DelaySeconds: 2, VisibilityTimeout: 3 },
          Metadata: { 'aws:cdk:path': 'S/Child/Queue/Resource' },
        },
      },
    };
    const options = {
      requireApproval: 'any-change' as const,
      approveDeployment: approve,
      allowChange: new ChangeAllowance(['S/Child/Queue#DelaySeconds']),
    };
    await expect(
      requireDeploymentApproval({
        options,
        stackName: 'S',
        changes: [change('Child', 'UPDATE', NESTED)],
        records: { Child: rec(NESTED) },
        template: { Resources: {} },
      })
    ).resolves.toBe(false);

    const changes = await new DiffCalculator().calculateDiff(state, template);
    await expect(
      requireDeploymentApproval({
        options,
        stackName,
        changes: changes.values(),
        records: state.resources,
        template,
      })
    ).resolves.toBe(true);

    expect(approve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        stackName,
        counts: { create: 0, update: 1, delete: 0 },
        allowedChanges: expect.stringContaining('S/Child/Queue#DelaySeconds'),
      })
    );
  });

  it.each([
    ['a nested-stack CREATE', [change('Child', 'CREATE', NESTED)]],
    ['a nested-stack DELETE', [change('Child', 'DELETE', NESTED)]],
    ['a nested update beside another change', [change('Child', 'UPDATE', NESTED), change('Q', 'UPDATE')]],
  ])('under any-change, asks for %s', async (_label, changes) => {
    await run('any-change', changes, approve);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('never asks under never, or with nothing to ask through', async () => {
    await run('never', [change('Q', 'DELETE')], approve);
    expect(approve).not.toHaveBeenCalled();
    await expect(
      requireDeploymentApproval({
        options: { requireApproval: 'destructive' },
        stackName: 'S',
        changes: [change('Q', 'DELETE')],
        records: { Q: rec() },
        template: { Resources: {} },
      })
    ).resolves.toBe(false);
  });

  it('marks a refusal to ask non-retryable, as it marks a decline', async () => {
    const refusal = new Error('stdin is not interactive');
    await expect(run('destructive', [change('Q', 'DELETE')], async () => Promise.reject(refusal))).rejects.toBe(refusal);
    expect(isMarkedNonRetryable(refusal)).toBe(true);
    const declined = await run('destructive', [change('Q', 'DELETE')], async () => false).catch((e: unknown) => e);
    expect(declined).toMatchObject({ code: 'DEPLOY_NOT_APPROVED' });
    expect(isMarkedNonRetryable(declined)).toBe(true);
  });

  describe('inside a nested-stack row', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("pauses the row's deadline while the question is open", async () => {
      let answer!: (v: boolean) => void;
      const onTimeout = vi.fn(() => new Error('row timed out'));
      const row = withResourceDeadline(
        () => run('destructive', [change('Q', 'DELETE')], () => new Promise((r) => (answer = r))),
        { warnAfterMs: 1_000, timeoutMs: 2_000, onTimeout }
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onTimeout).not.toHaveBeenCalled();
      answer(true);
      // go-to-k/cdkd#4705: `true` -- it asked, and was approved.
      await expect(row).resolves.toBe(true);
    });

    it('refuses without asking once the row already timed out', async () => {
      const asked = vi.fn(async () => true);
      let inner: Promise<boolean> | undefined;
      const row = withResourceDeadline(
        async () => {
          // The child's own diff outlived the row's deadline before it asked.
          await new Promise((r) => setTimeout(r, 5_000));
          inner = run('destructive', [change('Q', 'DELETE')], asked);
          return inner;
        },
        { warnAfterMs: 1_000, timeoutMs: 2_000, onTimeout: () => new Error('row timed out') }
      );
      const rowSettled = expect(row).rejects.toThrow('row timed out');
      await vi.advanceTimersByTimeAsync(5_000);
      await rowSettled;
      await expect(inner).rejects.toMatchObject({ code: 'DEPLOY_APPROVAL_AFTER_TIMEOUT' });
      expect(asked).not.toHaveBeenCalled();
    });
  });
});

describe('the replacements that need no question later (go-to-k/cdkd#9171)', () => {
  const row = (certain: boolean) => ({
    path: 'QueueName',
    oldValue: 'a',
    newValue: 'b',
    requiresReplacement: true,
    ...(!certain && { inPlacePropagated: true as const }),
  });

  it.each([
    { certain: true, rule: undefined, oldCopy: false, listed: ['Q'] },
    { certain: false, rule: undefined, oldCopy: false, listed: ['Q'] },
    { certain: true, rule: 'AWS::SQS::Queue#QueueName', oldCopy: false, listed: ['Q'] },
    { certain: false, rule: 'AWS::SQS::Queue#QueueName', oldCopy: false, listed: [] },
    { certain: true, rule: 'AWS::SQS::Queue', oldCopy: false, listed: ['Q'] },
    { certain: false, rule: 'AWS::SQS::Queue', oldCopy: false, listed: ['Q'] },
    { certain: true, rule: 'AWS::SQS::Queue', oldCopy: true, listed: ['Q'] },
  ])('certain $certain, rule $rule, old copy $oldCopy: $listed', async (c) => {
    const leaveForLater = vi.fn();
    await requireDeploymentApproval({
      options: {
        requireApproval: 'destructive',
        approveDeployment: async () => true,
        allowChange: c.rule === undefined ? undefined : new ChangeAllowance([c.rule]),
      },
      stackName: 'S',
      changes: [{ ...change('Q', 'UPDATE'), propertyChanges: [row(c.certain)] }],
      records: { Q: rec() },
      ...(c.oldCopy && {
        supersededResources: [
          { logicalId: 'Q', supersededAt: 1, state: { ...rec(), physicalId: 'old' } },
        ],
      }),
      template: { Resources: {} },
      leaveForLater,
    });
    expect([...(leaveForLater.mock.calls[0]![1] as Set<string>)]).toEqual(c.listed);
  });
});

describe('approveLateReplacement (go-to-k/cdkd#4656)', () => {
  const replacement: ResourceChange = {
    logicalId: 'Q',
    changeType: 'UPDATE',
    resourceType: 'AWS::SQS::Queue',
    propertyChanges: [
      { path: 'QueueName', oldValue: '***', newValue: '***', requiresReplacement: true },
    ],
  };
  const late = (
    level: 'never' | 'any-change' | 'broadening' | 'destructive',
    approve?: (r: DeploymentApprovalRequest) => Promise<boolean>
  ): Promise<boolean> =>
    approveLateReplacement({
      options: { requireApproval: level, ...(approve && { approveDeployment: approve }) },
      stackName: 'S',
      change: replacement,
      records: { Q: rec('AWS::SQS::Queue') },
      template: { Resources: {} },
    });

  it('asks nothing under never or without an approver', async () => {
    const approve = vi.fn(async () => false);
    await expect(late('never', approve)).resolves.toBe(true);
    // go-to-k/cdkd#4601: a replacement changes no permission.
    await expect(late('broadening', approve)).resolves.toBe(true);
    await expect(late('destructive')).resolves.toBe(true);
    expect(approve).not.toHaveBeenCalled();
  });

  it('requires approval for a replacement unknown when the allowance was applied', async () => {
    const options = {
      requireApproval: 'destructive' as const,
      allowChange: new ChangeAllowance(['AWS::SQS::Queue']),
      approveDeployment: vi.fn(async () => false),
    };
    await expect(approveLateReplacement({
      options,
      stackName: 'S',
      change: replacement,
      records: { Q: rec() },
      template: { Resources: {} },
    })).resolves.toBe(false);
    expect(options.approveDeployment).toHaveBeenCalledTimes(1);
  });

  it('names the replacement as a destructive change, and answers what the operator answered', async () => {
    const approve = vi.fn(async (_r: DeploymentApprovalRequest) => false);
    await expect(late('any-change', approve)).resolves.toBe(false);
    expect(approve.mock.calls[0]![0].destructiveChanges.map((c) => c.logicalId)).toEqual(['Q']);
    await expect(late('destructive', async () => true)).resolves.toBe(true);
  });

  it('turns a refusal to ask into false, never a throw', async () => {
    await expect(
      late('destructive', () => Promise.reject(new Error('stdin is not interactive')))
    ).resolves.toBe(false);
  });

  it('F-2 (go-to-k/cdkd#4705): onAsked runs after an answered question, and never when nothing asked', async () => {
    const run = (level: 'never' | 'destructive', approve?: () => Promise<boolean>) => {
      const onAsked = vi.fn();
      return approveLateReplacement({
        options: { requireApproval: level, ...(approve && { approveDeployment: approve }) },
        stackName: 'S',
        change: replacement,
        records: { Q: rec('AWS::SQS::Queue') },
        template: { Resources: {} },
        onAsked,
      }).then(() => onAsked);
    };
    await expect(run('destructive', async () => true)).resolves.toHaveBeenCalledTimes(1);
    await expect(run('destructive', async () => false)).resolves.toHaveBeenCalledTimes(1);
    await expect(run('never', async () => true)).resolves.not.toHaveBeenCalled();
    await expect(run('destructive', () => Promise.reject(new Error('no tty')))).resolves.not.toHaveBeenCalled();
  });

  it('H-3: onAsked never runs for an approver that answers without asking (--yes)', async () => {
    const onAsked = vi.fn();
    await approveLateReplacement({
      options: {
        requireApproval: 'destructive',
        approveDeployment: Object.assign(async () => true, { autoApproves: true as const }),
      },
      stackName: 'S',
      change: replacement,
      records: { Q: rec('AWS::SQS::Queue') },
      template: { Resources: {} },
      onAsked,
    });
    expect(onAsked).not.toHaveBeenCalled();
  });

  describe('inside a resource deadline', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('pauses the deadline while the question is open', async () => {
      let answer!: (v: boolean) => void;
      const onTimeout = vi.fn(() => new Error('row timed out'));
      const row = withResourceDeadline(
        () => late('destructive', () => new Promise((r) => (answer = r))),
        { warnAfterMs: 1_000, timeoutMs: 2_000, onTimeout }
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onTimeout).not.toHaveBeenCalled();
      answer(true);
      await expect(row).resolves.toBe(true);
    });

    it('answers false without asking once the deadline already passed', async () => {
      const asked = vi.fn(async () => true);
      let inner: Promise<boolean> | undefined;
      const row = withResourceDeadline(
        async () => {
          await new Promise((r) => setTimeout(r, 5_000));
          inner = late('destructive', asked);
          return inner;
        },
        { warnAfterMs: 1_000, timeoutMs: 2_000, onTimeout: () => new Error('row timed out') }
      );
      const rowSettled = expect(row).rejects.toThrow('row timed out');
      await vi.advanceTimersByTimeAsync(5_000);
      await rowSettled;
      await expect(inner).resolves.toBe(false);
      expect(asked).not.toHaveBeenCalled();
    });
  });
});
