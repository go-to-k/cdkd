/**
 * `cdkd deploy --require-approval` in the engine (go-to-k/cdkd#4429, AWS CDK
 * CLI parity with aws/aws-cdk-cli#2021): the approval is asked on the diff the
 * deploy executes, after the dry-run return and before any provider call, and
 * a decline changes nothing. Harness: `deploy-engine-type-change-nested-guard.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isSoftAbort } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

const STACK_NAME = 'MyStack';

function record(extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'pid',
    resourceType: 'AWS::SQS::Queue',
    properties: { Marker: 'old' },
    attributes: {},
    dependencies: [],
    ...extra,
  } as ResourceState;
}

/** An in-place UPDATE of `Kept`, plus whatever `extra` rows the case adds. */
function arrange(
  mocks: { getState: ReturnType<typeof vi.fn>; calculateDiff: ReturnType<typeof vi.fn> },
  resources: Record<string, ResourceState>,
  changes: ResourceChange[],
  outputs: Record<string, string> = {},
  exportNames?: string[]
): CloudFormationTemplate {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName: STACK_NAME,
    resources,
    outputs,
    ...(exportNames && { exportNames }),
    lastModified: 0,
  };
  mocks.getState.mockResolvedValue({ state, etag: 'etag-old' });
  mocks.calculateDiff.mockResolvedValue(new Map(changes.map((c) => [c.logicalId, c])));
  return {
    Resources: {
      Kept: {
        Type: 'AWS::SQS::Queue',
        Properties: { Marker: 'new' },
        Metadata: { 'aws:cdk:path': 'MyStack/Kept/Resource' },
      },
    },
  } as CloudFormationTemplate;
}

const inPlaceUpdate: ResourceChange = {
  logicalId: 'Kept',
  changeType: 'UPDATE',
  resourceType: 'AWS::SQS::Queue',
  currentProperties: { Marker: 'old' },
  desiredProperties: { Marker: 'new' },
  propertyChanges: [{ path: 'Marker', oldValue: 'old', newValue: 'new', requiresReplacement: false }],
};

const deletion: ResourceChange = {
  logicalId: 'Gone',
  changeType: 'DELETE',
  resourceType: 'AWS::SQS::Queue',
  currentProperties: { Marker: 'old' },
};

describe('DeployEngine --require-approval', () => {
  let mockStateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn>; listStacks: ReturnType<typeof vi.fn> };
  let mockDiffCalculator: {
    calculateDiff: ReturnType<typeof vi.fn>;
    hasChanges: ReturnType<typeof vi.fn>;
    filterByType: ReturnType<typeof vi.fn>;
  };
  let provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    getAttribute: ReturnType<typeof vi.fn>;
  };
  let approve: ReturnType<typeof vi.fn<(r: DeploymentApprovalRequest) => Promise<boolean>>>;
  let releaseLock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDiffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'new-pid', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'pid' }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
    mockStateBackend = {
      getState: vi.fn(),
      listStacks: vi.fn().mockResolvedValue([]),
      saveState: vi.fn().mockResolvedValue('etag-new'),
    };
    approve = vi.fn();
    releaseLock = vi.fn().mockResolvedValue(undefined);
  });

  function makeEngine(options: Record<string, unknown>) {
    return new DeployEngine(
      mockStateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        listRetiringExports: vi.fn().mockResolvedValue(undefined),
        releaseLock,
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      mockDiffCalculator as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, approveDeployment: approve, ...options } as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  const mocks = () => ({
    getState: mockStateBackend.getState,
    calculateDiff: mockDiffCalculator.calculateDiff,
  });

  describe('--allow-change', () => {
    const allowance = () => new ChangeAllowance(['MyStack/Kept#Marker']);

    it('prints an allowed update once and executes it even with no prompt', async () => {
      const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate], { Name: 'pid' });
      const engine = makeEngine({ requireApproval: 'any-change', allowChange: allowance() });
      vi.mocked(engine.resolver.resolve).mockImplementation(async (value) =>
        (value as { Ref?: unknown } | null)?.Ref === 'Kept' ? 'pid' : value
      );
      await engine.deploy(
        STACK_NAME, { ...template, Outputs: { Name: { Value: { Ref: 'Kept' } } } }
      );
      expect(approve).not.toHaveBeenCalled();
      expect(provider.update).toHaveBeenCalled();
      const receipts = vi.mocked(getLogger().info).mock.calls.filter(
        ([line]) => String(line).includes('allowed by --allow-change')
      );
      expect(receipts).toHaveLength(1);
      expect(receipts[0]![0]).toContain('--require-approval=any-change');
      expect(receipts[0]![0]).toContain('MyStack/Kept#Marker');
    });

    it('keeps the destructive-plan guard and the actual delete', async () => {
      const guard = vi.fn(async () => undefined);
      const template = arrange(mocks(), { Kept: record(), Gone: record({ physicalId: 'gone' }) }, [
        inPlaceUpdate, deletion,
      ]);
      await makeEngine({
        requireApproval: 'destructive',
        allowChange: new ChangeAllowance(['AWS::SQS::Queue']),
        onDestructivePlan: guard,
      }).deploy(STACK_NAME, template);
      expect(guard).toHaveBeenCalledWith(STACK_NAME, [expect.objectContaining({ logicalId: 'Gone' })]);
      expect(approve).not.toHaveBeenCalled();
      expect(provider.delete).toHaveBeenCalled();
    });

    async function expectOutputsApproval(
      engine: DeployEngine,
      template: CloudFormationTemplate,
      selector: string
    ): Promise<void> {
      approve.mockResolvedValue(false);
      await expect(engine.deploy(STACK_NAME, template)).rejects.toMatchObject({
        code: 'DEPLOY_NOT_APPROVED',
      });
      expect(approve.mock.calls[0]![0]).toMatchObject({
        outputsMayChange: true,
        allowedChanges: expect.stringContaining(selector),
      });
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.update).not.toHaveBeenCalled();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(mockStateBackend.saveState).not.toHaveBeenCalled();
    }

    const dynamic = '{{resolve:secretsmanager:approval-test:SecretString:key}}';
    it.each([
      ['changed value', { Value: 'new-output-value' }, { Name: 'same' }],
      ['changed export set', { Value: 'same', Export: { Name: 'Name' } }, { Name: 'same' }],
      ['value known only after apply', { Value: { 'Fn::GetAtt': ['Kept', 'Marker'] } }, { Name: 'same' }],
      // A failed preview produces an empty bag, equal to the old one.
      ['unresolved new output', { Value: { Ref: 'Unknown' } }, {}],
      ['unchanged dynamic reference', { Value: dynamic }, { Name: dynamic }],
    ] as const)('any-change still asks about Outputs (%s)', async (_label, output, stored) => {
      const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate], stored, []);
      const engine = makeEngine({ requireApproval: 'any-change', allowChange: allowance() });
      vi.mocked(engine.resolver.resolve).mockImplementation(async (value) => {
        const expression = value as Record<string, unknown> | null;
        if (expression?.['Ref'] === 'Unknown') throw new Error('unresolved-output-value');
        return expression?.['Fn::GetAtt'] ? 'same' : value;
      });
      await expectOutputsApproval(engine, { ...template, Outputs: { Name: output } }, 'MyStack/Kept#Marker');
      expect(JSON.stringify(approve.mock.calls)).not.toMatch(/new-output-value|unresolved-output-value|approval-test/);
    });

    it('asks when a NoEcho reference makes an existing export alias disappear', async () => {
      const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate],
        { Name: 'same', PublishedName: 'same' }, ['PublishedName']);
      const engine = makeEngine({ requireApproval: 'any-change', allowChange: allowance() });
      vi.mocked(engine.resolver.resolve).mockImplementation(async (value) =>
        (value as { Ref?: string })?.Ref === 'PrivateName' ? 'PublishedName' : value);
      await expectOutputsApproval(engine, {
        ...template,
        Parameters: { PrivateName: { Type: 'String', NoEcho: true, Default: 'PublishedName' } },
        Outputs: { Name: { Value: 'same', Export: { Name: { Ref: 'PrivateName' } as unknown as string } } },
      }, 'MyStack/Kept#Marker');
    });

    it('ignores an uncertain output whose condition is false', async () => {
      const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate]);
      const engine = makeEngine({ requireApproval: 'any-change', allowChange: allowance() });
      vi.mocked(engine.resolver.evaluateConditions).mockResolvedValue({ Publish: false });
      await engine.deploy(STACK_NAME, {
        ...template,
        Conditions: { Publish: { 'Fn::Equals': ['yes', 'no'] } },
        Outputs: { Name: { Value: dynamic, Condition: 'Publish' } },
      });
      expect(approve).not.toHaveBeenCalled();
      expect(provider.update).toHaveBeenCalled();
    });

    it.each([
      ['a replacement', 'AWS::SQS::Queue', true],
      ['an in-place custom resource update', 'Custom::Example', false],
      ['an in-place CloudFormation custom resource update', 'AWS::CloudFormation::CustomResource', false],
    ] as const)('does not trust the old Ref for %s', async (_label, resourceType, replacing) => {
      const path = replacing ? 'QueueName' : 'Marker';
      const stable = replacing ? {} : { ServiceToken: 'service-token' };
      const currentProperties = { ...stable, [path]: 'old' };
      const desiredProperties = { ...stable, [path]: 'new' };
      const change: ResourceChange = {
        ...inPlaceUpdate,
        resourceType,
        currentProperties,
        desiredProperties,
        propertyChanges: [{ path, oldValue: 'old', newValue: 'new', requiresReplacement: replacing }],
      };
      arrange(mocks(), { Kept: record({ resourceType, properties: currentProperties }) }, [change], { Name: 'pid' }, []);
      const engine = makeEngine({
        requireApproval: 'any-change',
        allowChange: new ChangeAllowance([resourceType]),
        forceStatefulRecreation: true,
      });
      vi.mocked(engine.resolver.resolve).mockImplementation(async (value) =>
        (value as { Ref?: unknown } | null)?.Ref === 'Kept' ? 'pid' : value
      );
      await expectOutputsApproval(engine, {
        Resources: { Kept: { Type: resourceType, Properties: desiredProperties } },
        Outputs: { Name: { Value: { Ref: 'Kept' } } },
      }, resourceType);
    });

    it.each(['PublicIp', { Ref: 'Attribute' }])('asks about an associated instance attribute (%j)', async (attribute) => {
      const instance = 'AWS::EC2::Instance';
      const association = 'AWS::EC2::EIPAssociation';
      const ip = '192.0.2.1';
      const properties = { InstanceId: { Ref: 'Instance' }, AllocationId: 'eipalloc-example' };
      arrange(mocks(), {
        Instance: record({ resourceType: instance, properties: {}, attributes: { PublicIp: ip } }),
      }, [
        { logicalId: 'Instance', resourceType: instance, changeType: 'NO_CHANGE' },
        { logicalId: 'Binding', resourceType: association, changeType: 'CREATE', desiredProperties: properties },
      ], { Address: ip }, []);
      const engine = makeEngine({
        requireApproval: 'any-change',
        allowChange: new ChangeAllowance([association]),
      });
      vi.mocked(engine.resolver.resolve).mockImplementation(async (value) =>
        (value as Record<string, unknown> | null)?.['Fn::GetAtt'] ? ip : value
      );
      await expectOutputsApproval(engine, {
        Resources: {
          Instance: { Type: instance },
          Binding: { Type: association, Properties: properties },
        },
        Parameters: { Attribute: { Type: 'String', Default: 'PublicIp' } },
        Outputs: { Address: { Value: { 'Fn::GetAtt': ['Instance', attribute] } } },
      }, association);
    });
  });

  it('destructive: does not ask for an in-place update', async () => {
    const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate]);
    await makeEngine({ requireApproval: 'destructive' }).deploy(STACK_NAME, template);
    expect(approve).not.toHaveBeenCalled();
  });

  it('destructive: asks for a deletion with the classified changes, and deploys on yes', async () => {
    approve.mockResolvedValue(true);
    const template = arrange(
      mocks(),
      { Kept: record(), Gone: record({ physicalId: 'gone', deletionPolicy: 'Retain' }) },
      [inPlaceUpdate, deletion]
    );
    await makeEngine({ requireApproval: 'destructive' }).deploy(STACK_NAME, template);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toEqual({
      stackName: STACK_NAME,
      level: 'destructive',
      allowChangeCanHelp: true,
      // go-to-k/cdkd#7005: the `Retain` removal is orphaned, not deleted.
      counts: { create: 0, update: 1, delete: 0, orphan: 1 },
      destructiveChanges: [
        {
          stackName: STACK_NAME,
          logicalId: 'Gone',
          resourceType: 'AWS::SQS::Queue',
          impact: 'WILL_ORPHAN',
        },
      ],
    });
    expect(mockStateBackend.saveState).toHaveBeenCalled();
  });

  it('a decline refuses before any provider call or state write', async () => {
    approve.mockResolvedValue(false);
    const template = arrange(mocks(), { Kept: record(), Gone: record({ physicalId: 'gone' }) }, [
      inPlaceUpdate,
      deletion,
    ]);
    const err = await makeEngine({ requireApproval: 'destructive' })
      .deploy(STACK_NAME, template)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(err).toMatchObject({ code: 'DEPLOY_NOT_APPROVED' });
    // go-to-k/cdkd#5136: printed as a soft abort, not a red failure.
    expect(isSoftAbort(err)).toBe(true);
    expect((err as Error).message).toBe(
      'Deployment of stack MyStack was not approved (--require-approval=destructive). Nothing was changed.'
    );
    expect(isMarkedNonRetryable(err)).toBe(true);
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(mockStateBackend.saveState).not.toHaveBeenCalled();
    // The stack lock is released on the way out.
    expect(releaseLock).toHaveBeenCalledWith(STACK_NAME, 'us-east-1');
  });

  it('any-change: asks for an in-place update too', async () => {
    approve.mockResolvedValue(true);
    const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate]);
    await makeEngine({ requireApproval: 'any-change' }).deploy(STACK_NAME, template);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toMatchObject({
      level: 'any-change',
      destructiveChanges: [],
    });
  });

  it('broadening (go-to-k/cdkd#4601): does not ask for an update that grants nothing', async () => {
    const template = arrange(mocks(), { Kept: record(), Gone: record({ physicalId: 'gone' }) }, [
      inPlaceUpdate,
      deletion,
    ]);
    await makeEngine({ requireApproval: 'broadening' }).deploy(STACK_NAME, template);
    expect(approve).not.toHaveBeenCalled();
    expect(provider.update).toHaveBeenCalled();
  });

  it('broadening: asks for a new ingress rule, and a decline changes nothing', async () => {
    approve.mockResolvedValue(false);
    const before = { GroupDescription: 'sg', SecurityGroupIngress: [] };
    const sgUpdate: ResourceChange = {
      logicalId: 'Kept',
      changeType: 'UPDATE',
      resourceType: 'AWS::EC2::SecurityGroup',
      currentProperties: before,
      propertyChanges: [
        {
          path: 'SecurityGroupIngress',
          oldValue: [],
          newValue: [{ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 22, ToPort: 22 }],
          requiresReplacement: false,
        },
      ],
    };
    const template = arrange(
      mocks(),
      { Kept: record({ resourceType: 'AWS::EC2::SecurityGroup', properties: before }) },
      [sgUpdate]
    );
    const err = await makeEngine({ requireApproval: 'broadening' })
      .deploy(STACK_NAME, template)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toMatchObject({ level: 'broadening' });
    expect(approve.mock.calls[0]![0].securityChanges).toContain('Everyone (IPv4)');
    expect(err).toMatchObject({ code: 'DEPLOY_NOT_APPROVED' });
    expect(provider.update).not.toHaveBeenCalled();
    expect(mockStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('destructive: asks for an in-place update of a --recreate-via-* target', async () => {
    approve.mockResolvedValue(true);
    const template = arrange(mocks(), { Kept: record() }, [inPlaceUpdate]);
    await makeEngine({
      requireApproval: 'destructive',
      recreateTargets: { stackName: STACK_NAME, viaCcApi: new Set(['Kept']), viaSdkProvider: new Set() },
    })
      .deploy(STACK_NAME, template)
      .catch(() => undefined);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0].destructiveChanges).toMatchObject([
      { logicalId: 'Kept', impact: 'WILL_REPLACE' },
    ]);
  });

  describe('an Outputs-only change (no resource change)', () => {
    function arrangeOutputs(): CloudFormationTemplate {
      const template = arrange(mocks(), { Kept: record() }, []);
      mockStateBackend.getState.mockResolvedValue({
        state: {
          version: STATE_SCHEMA_VERSION_CURRENT,
          region: 'us-east-1',
          stackName: STACK_NAME,
          resources: { Kept: record() },
          outputs: { Url: 'old' },
          lastModified: 0,
        },
        etag: 'etag-old',
      });
      mockDiffCalculator.hasChanges.mockReturnValue(false);
      return { ...template, Outputs: { Url: { Value: 'new' } } } as CloudFormationTemplate;
    }

    it('any-change: asks before the outputs are written, and a decline writes nothing', async () => {
      approve.mockResolvedValue(false);
      const err = await makeEngine({ requireApproval: 'any-change' })
        .deploy(STACK_NAME, arrangeOutputs())
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0]![0]).toEqual({
        stackName: STACK_NAME,
        level: 'any-change',
        counts: { create: 0, update: 0, delete: 0 },
        destructiveChanges: [],
        outputsOnly: true,
      });
      expect(err).toMatchObject({ code: 'DEPLOY_NOT_APPROVED' });
      // go-to-k/cdkd#5136: printed as a soft abort, not a red failure.
      expect(isSoftAbort(err)).toBe(true);
      // A retried decline would ask again.
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(mockStateBackend.saveState).not.toHaveBeenCalled();
      expect(releaseLock).toHaveBeenCalled();
    });

    function loadOutputs(outputs: Record<string, string>, exportNames?: string[]): void {
      mockStateBackend.getState.mockResolvedValue({
        state: {
          version: STATE_SCHEMA_VERSION_CURRENT,
          region: 'us-east-1',
          stackName: STACK_NAME,
          resources: { Kept: record() },
          outputs,
          ...(exportNames && { exportNames }),
          lastModified: 0,
        },
        etag: 'etag-old',
      });
    }

    it('any-change: does not ask for the export-list backfill of a record written before v9', async () => {
      const template = arrangeOutputs();
      // Unchanged output, no `exportNames` on the record: the no-change path
      // backfills the list (a save) though the user changed nothing.
      loadOutputs({ Url: 'new' });
      await makeEngine({ requireApproval: 'any-change' }).deploy(STACK_NAME, template);
      expect(approve).not.toHaveBeenCalled();
      expect(mockStateBackend.saveState).toHaveBeenCalledTimes(1);
    });

    it('any-change: asks when a v9 record\'s export set changes with equal values', async () => {
      approve.mockResolvedValue(true);
      const template = arrangeOutputs();
      // The bag already holds the alias key, so the values are equal and only
      // the recorded export set (`[]`) differs.
      loadOutputs({ Url: 'new', 'shared-url': 'new' }, []);
      await makeEngine({ requireApproval: 'any-change' }).deploy(STACK_NAME, {
        ...template,
        Outputs: { Url: { Value: 'new', Export: { Name: 'shared-url' } } },
      } as CloudFormationTemplate);
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0]![0]).toMatchObject({ outputsOnly: true });
    });

    it('never asks under --dry-run, which writes nothing', async () => {
      await makeEngine({ requireApproval: 'any-change', dryRun: true }).deploy(
        STACK_NAME,
        arrangeOutputs()
      );
      expect(approve).not.toHaveBeenCalled();
      expect(mockStateBackend.saveState).not.toHaveBeenCalled();
    });

    it('any-change: writes the outputs once approved', async () => {
      approve.mockResolvedValue(true);
      await makeEngine({ requireApproval: 'any-change' }).deploy(STACK_NAME, arrangeOutputs());
      expect(approve).toHaveBeenCalledTimes(1);
      const saved = mockStateBackend.saveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.outputs).toEqual({ Url: 'new' });
    });

    it('destructive: does not ask, since no resource is touched', async () => {
      await makeEngine({ requireApproval: 'destructive' }).deploy(STACK_NAME, arrangeOutputs());
      expect(approve).not.toHaveBeenCalled();
      expect(mockStateBackend.saveState).toHaveBeenCalled();
    });
  });

  it('never asks under --dry-run', async () => {
    const template = arrange(mocks(), { Kept: record(), Gone: record({ physicalId: 'gone' }) }, [
      deletion,
    ]);
    await makeEngine({ requireApproval: 'destructive', dryRun: true }).deploy(
      STACK_NAME,
      template
    );
    expect(approve).not.toHaveBeenCalled();
  });

  it('never asks without a level, or when nothing changed', async () => {
    const template = arrange(mocks(), { Kept: record(), Gone: record({ physicalId: 'gone' }) }, [
      deletion,
    ]);
    await makeEngine({}).deploy(STACK_NAME, template);
    expect(approve).not.toHaveBeenCalled();

    mockDiffCalculator.hasChanges.mockReturnValue(false);
    arrange(mocks(), { Kept: record() }, []);
    await makeEngine({ requireApproval: 'any-change' }).deploy(STACK_NAME, template);
    expect(approve).not.toHaveBeenCalled();
  });
});
