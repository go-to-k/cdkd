/**
 * go-to-k/cdkd#7324: a role or managed policy whose declared name the run's
 * stack-name prefix naming re-derives in the other form than the one it is
 * recorded under (`--prefix-user-supplied-names` dropped, or added) is renamed
 * by its update. The ENGINE replaces it create-first, as CloudFormation
 * replaces a renamed resource: the new copy is created, the readers follow it,
 * and the old copy is deleted only in the cleanup phase, after every other
 * change succeeded, or kept under `UpdateReplacePolicy: Retain`. Before, the
 * provider's `update()` created the new copy and deleted the old one inline.
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`,
 * `DagBuilder` and `IntrinsicFunctionResolver`, inside the `withSkipPrefix`
 * scope `cdkd deploy` sets; only the providers are doubles. The discriminator
 * is which provider method the role row reaches: `update()` (the provider's
 * own rename) or `create()` (the engine's replacement), and when the old id's
 * `delete()` is sent.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import { withSkipPrefix } from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';
import { createPrefixMigrationGate } from '../../../src/cli/commands/prefix-migration-check.js';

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

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'Pfx';
const REGION = 'us-east-1';
const ROLE_TYPE = 'AWS::IAM::Role';
const MP_TYPE = 'AWS::IAM::ManagedPolicy';
const PARAM_TYPE = 'AWS::SSM::Parameter';
const TRUST = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole' }] };
const DOC = (v: string) => ({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: v, Resource: '*' }] });
const PREFIXED_ROLE = `${STACK}-bh-role`;
const BARE_ROLE = 'bh-role';
const mpArn = (name: string) => `arn:aws:iam::123456789012:policy/${name}`;
const PREFIXED_MP = mpArn(`${STACK}-bh-mp`);
const BARE_MP = mpArn('bh-mp');
const TOKEN = 'tok-7324-distinctive';

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId,
    resourceType,
    properties,
    observedProperties: properties,
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
    ...extra,
  } as ResourceState;
}

const roleProps = (description: unknown) => ({
  RoleName: 'bh-role',
  AssumeRolePolicyDocument: TRUST,
  Description: description,
});
const mpProps = (action: string, roles: unknown[]) => ({
  ManagedPolicyName: 'bh-mp',
  PolicyDocument: DOC(action),
  Roles: roles,
});

/** As `--prefix-user-supplied-names` recorded it (`prefixed`), or the default naming. */
function priorState(prefixed: boolean, roleExtra: Partial<ResourceState> = {}): StackState {
  const roleId = prefixed ? PREFIXED_ROLE : BARE_ROLE;
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Role: rec(roleId, ROLE_TYPE, roleProps('d1'), [], roleExtra),
      Mp: rec(prefixed ? PREFIXED_MP : BARE_MP, MP_TYPE, mpProps('s3:GetObject', [roleId]), ['Role']),
      // An unrelated resource the deploy also updates: its update is one of
      // "the stack's other updates" the old copy's delete waits for.
      Other: rec('other', PARAM_TYPE, { Name: 'other', Type: 'String', Value: 'v1' }),
    },
    outputs: {},
    lastModified: 0,
  };
}

function template(opts: { description?: unknown; retain?: boolean; parameters?: unknown } = {}): CloudFormationTemplate {
  return {
    ...(opts.parameters !== undefined && { Parameters: opts.parameters }),
    Resources: {
      Role: {
        Type: ROLE_TYPE,
        Properties: roleProps(opts.description ?? 'd2'),
        ...(opts.retain === true && { UpdateReplacePolicy: 'Retain' }),
      },
      Mp: {
        Type: MP_TYPE,
        Properties: mpProps('s3:GetObject', [{ Ref: 'Role' }]),
        ...(opts.retain === true && { UpdateReplacePolicy: 'Retain' }),
      },
      Other: { Type: PARAM_TYPE, Properties: { Name: 'other', Type: 'String', Value: 'v2' } },
    },
  } as CloudFormationTemplate;
}

type Provider = Record<
  'create' | 'update' | 'delete' | 'getAttribute' | 'readCurrentState',
  ReturnType<typeof vi.fn>
>;

describe('DeployEngine - a prefix rename is replaced create-first by the engine (#7324)', () => {
  let sdk: Provider;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let approve: ReturnType<typeof vi.fn<(r: DeploymentApprovalRequest) => Promise<boolean>>>;
  /** The layer every routing decision answers. */
  let route: 'sdk' | 'cc-api';

  beforeEach(() => {
    vi.clearAllMocks();
    sdk = {
      create: vi.fn((logicalId: string) =>
        Promise.resolve(
          logicalId === 'Role'
            ? { physicalId: BARE_ROLE, attributes: { Arn: `arn:aws:iam::123456789012:role/${BARE_ROLE}` } }
            : logicalId === 'Mp'
              ? { physicalId: BARE_MP, attributes: {} }
              : { physicalId: `${logicalId}-new`, attributes: {} }
        )
      ),
      update: vi.fn((_logicalId: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(() => Promise.resolve({ Description: TOKEN })),
    };
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: priorState(true), etag: 'etag-old' }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    };
    approve = vi.fn().mockResolvedValue(true);
    route = 'sdk';
  });

  function makeEngine(options: Record<string, unknown> = {}): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(sdk),
        getProviderFor: vi.fn(() => ({ provider: sdk, provisionedBy: route })),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, captureObservedState: false, ...options } as never,
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  const callsFor = (fn: ReturnType<typeof vi.fn>, id: string): unknown[][] =>
    fn.mock.calls.filter((c) => c[0] === id);
  /** The call order of `delete(<physicalId>)`, or `undefined` when none was sent. */
  const deleteOrderOf = (physicalId: string): number | undefined => {
    const i = sdk.delete.mock.calls.findIndex((c) => c[1] === physicalId);
    return i < 0 ? undefined : sdk.delete.mock.invocationCallOrder[i];
  };
  const lastOrder = (fn: ReturnType<typeof vi.fn>, id: string): number => {
    const orders = fn.mock.calls
      .map((c, i) => (c[0] === id ? fn.mock.invocationCallOrder[i]! : -1))
      .filter((o) => o >= 0);
    return Math.max(...orders);
  };
  function saved(id: string): ResourceState | undefined {
    const calls = stateBackend['saveState']!.mock.calls;
    return (calls[calls.length - 1]?.[2] as StackState | undefined)?.resources[id];
  }
  const deploy = (skipPrefix: boolean, tpl: CloudFormationTemplate, options = {}) =>
    withSkipPrefix(skipPrefix, () => makeEngine(options).deploy(STACK, tpl));

  it('creates the role under the new name, never calls its update(), and deletes the old one after the other updates', async () => {
    await deploy(true, template());

    expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
    expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    expect(saved('Role')?.physicalId).toBe(BARE_ROLE);
    // The reader follows the new role.
    expect(saved('Mp')?.properties?.['Roles']).toEqual([BARE_ROLE]);
    // The old role's delete is the cleanup phase's: after the stack's other
    // updates (the unrelated parameter, the reader) succeeded.
    const oldDelete = deleteOrderOf(PREFIXED_ROLE);
    expect(oldDelete).toBeDefined();
    expect(oldDelete!).toBeGreaterThan(lastOrder(sdk.update, 'Other'));
    expect(oldDelete!).toBeGreaterThan(lastOrder(sdk.create, 'Role'));
    // The engine says why it replaces a role whose declared name is unchanged.
    expect(vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]))).toContain(
      `Replacing Role (${ROLE_TYPE}) - its name drops the stack-name prefix an earlier --prefix-user-supplied-names deploy gave it`
    );
  });

  it('keeps the old role and the old policy under UpdateReplacePolicy: Retain', async () => {
    await deploy(true, template({ retain: true }));

    expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
    expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    expect(saved('Role')?.physicalId).toBe(BARE_ROLE);
    expect(deleteOrderOf(PREFIXED_ROLE)).toBeUndefined();
    expect(deleteOrderOf(PREFIXED_MP)).toBeUndefined();
  });

  it('a deploy that fails after the rename never deletes the old role', async () => {
    sdk.update.mockImplementation((logicalId: string, physicalId: string) =>
      logicalId === 'Other'
        ? Promise.reject(new Error('Other update refused'))
        : Promise.resolve({ physicalId, wasReplaced: false })
    );
    // `Other` after the role: it reads it, so the role is replaced first.
    const tpl = template();
    (tpl.Resources['Other']!.Properties as Record<string, unknown>)['Value'] = {
      'Fn::Join': ['', ['v2-', { Ref: 'Role' }]],
    };
    await expect(deploy(true, tpl)).rejects.toThrow();

    expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
    expect(deleteOrderOf(PREFIXED_ROLE)).toBeUndefined();
    // The rollback deleted the new copy instead.
    expect(deleteOrderOf(BARE_ROLE)).toBeDefined();
  });

  it('replaces a renamed managed policy the same way, by the name in its ARN', async () => {
    const tpl = template({ description: 'd1' });
    (tpl.Resources['Mp']!.Properties as Record<string, unknown>)['PolicyDocument'] = DOC('s3:PutObject');
    await deploy(true, tpl);

    expect(callsFor(sdk.update, 'Mp')).toHaveLength(0);
    expect(callsFor(sdk.create, 'Mp')).toHaveLength(1);
    expect(saved('Mp')?.physicalId).toBe(BARE_MP);
    const oldDelete = deleteOrderOf(PREFIXED_MP);
    expect(oldDelete).toBeDefined();
    expect(oldDelete!).toBeGreaterThan(lastOrder(sdk.update, 'Other'));
  });

  it('a run that keeps the prefix replaces a role recorded under the bare name the same way', async () => {
    stateBackend['getState']!.mockResolvedValue({ state: priorState(false), etag: 'etag-old' });
    sdk.create.mockImplementation((logicalId: string) =>
      Promise.resolve({ physicalId: logicalId === 'Role' ? PREFIXED_ROLE : `${logicalId}-new`, attributes: {} })
    );
    await deploy(false, template());

    expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
    expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    expect(saved('Role')?.physicalId).toBe(PREFIXED_ROLE);
    expect(deleteOrderOf(BARE_ROLE)!).toBeGreaterThan(lastOrder(sdk.update, 'Other'));
  });

  it('NEGATIVE CONTROL: a role already under the name the run derives is updated in place', async () => {
    stateBackend['getState']!.mockResolvedValue({ state: priorState(false), etag: 'etag-old' });
    await deploy(true, template());

    expect(callsFor(sdk.update, 'Role')).toHaveLength(1);
    expect(callsFor(sdk.create, 'Role')).toHaveLength(0);
    expect(sdk.delete).not.toHaveBeenCalled();
  });

  describe('a pending rename whose only change is a NoEcho promotion (#7324 review of #7326)', () => {
    const parameters = { Token: { Type: 'String', NoEcho: true, Default: TOKEN } };
    const noEchoOnly = () => {
      // The record holds the mask where the NoEcho value went; nothing else moves.
      stateBackend['getState']!.mockResolvedValue({
        state: priorState(true, {
          properties: roleProps('***'),
          observedProperties: roleProps('***'),
          noEchoLeaves: [['Description']],
        } as Partial<ResourceState>),
        etag: 'etag-old',
      });
      const tpl = template({ description: { Ref: 'Token' }, parameters });
      (tpl.Resources['Other']!.Properties as Record<string, unknown>)['Value'] = 'v1';
      return tpl;
    };

    it('is no plan row (the promotion recurs every deploy): an unchanged deploy is not asked about', async () => {
      await deploy(true, noEchoOnly(), { approveDeployment: approve, requireApproval: 'destructive' });

      expect(approve).not.toHaveBeenCalled();
      expect(callsFor(sdk.create, 'Role')).toHaveLength(0);
    });

    it('the value moved: asked about late, then replaced create-first', async () => {
      sdk.readCurrentState.mockResolvedValue({ Description: 'an older token' });
      await deploy(true, noEchoOnly(), { approveDeployment: approve, requireApproval: 'destructive' });

      expect(approve.mock.calls[0]![0].destructiveChanges.map((d) => [d.logicalId, d.impact])).toEqual([
        ['Role', 'WILL_REPLACE'],
      ]);
      expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    });

    it("the value moved: the deploy's prefix-migration warning lists it, late", async () => {
      sdk.readCurrentState.mockResolvedValue({ Description: 'an older token' });
      const gate = createPrefixMigrationGate({ stackName: STACK, skipPrefix: true, yes: true })!;
      await deploy(true, noEchoOnly(), {
        onCurrentStateLoaded: gate.stateLoaded,
        onDestructivePlan: gate.destructivePlan,
      });

      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((line) => line.includes(`- Role (${ROLE_TYPE}): from ${PREFIXED_ROLE} to ${BARE_ROLE}`))).toBe(true);
    });

    it('AWS holds the value: nothing is sent, so nothing is renamed', async () => {
      await deploy(true, noEchoOnly());

      expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(0);
      expect(sdk.delete).not.toHaveBeenCalled();
    });

    it('the value moved: the update the deploy sends is the engine replacement, not update()', async () => {
      sdk.readCurrentState.mockResolvedValue({ Description: 'an older token' });
      await deploy(true, noEchoOnly());

      expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
      expect(saved('Role')?.physicalId).toBe(BARE_ROLE);
      expect(deleteOrderOf(PREFIXED_ROLE)).toBeDefined();
    });
  });
  describe('a role recorded on Cloud Control that this update returns to its SDK provider', () => {
    beforeEach(() => {
      stateBackend['getState']!.mockResolvedValue({
        state: priorState(true, { provisionedBy: 'cc-api' }),
        etag: 'etag-old',
      });
    });

    it('is not in the plan (Cloud Control never renames), and is replaced create-first after the late question', async () => {
      await deploy(true, template(), { approveDeployment: approve, requireApproval: 'destructive' });

      // One late question per replacement the plan could not show: the role,
      // then the policy, promoted once the role was replaced.
      expect(
        approve.mock.calls.map((c) => c[0].destructiveChanges.map((d) => [d.logicalId, d.impact]))
      ).toEqual([[['Role', 'WILL_REPLACE']], [['Mp', 'WILL_REPLACE']]]);
      expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
      expect(deleteOrderOf(PREFIXED_ROLE)!).toBeGreaterThan(lastOrder(sdk.update, 'Other'));
      // The plan promoted no reader of it: the deploy does, and the policy
      // (a pending rename itself) is replaced onto the new role.
      expect(saved('Mp')?.properties?.['Roles']).toEqual([BARE_ROLE]);
      expect(callsFor(sdk.update, 'Mp')).toHaveLength(0);
    });

    it('declined, sends nothing for the role: any update would rename it', async () => {
      approve.mockResolvedValue(false);
      await expect(
        deploy(true, template(), { approveDeployment: approve, requireApproval: 'destructive' })
      ).rejects.toThrow();

      expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(0);
      expect(deleteOrderOf(PREFIXED_ROLE)).toBeUndefined();
    });

    it('one already replaced for a create-only change is asked about once, at the plan', async () => {
      const tpl = template();
      (tpl.Resources['Role']!.Properties as Record<string, unknown>)['Path'] = '/moved/';
      await deploy(true, tpl, { approveDeployment: approve, requireApproval: 'destructive' });

      expect(
        approve.mock.calls.filter((c) => c[0].destructiveChanges.some((d) => d.logicalId === 'Role'))
      ).toHaveLength(1);
      expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    });

    it('NEGATIVE CONTROL: an update that stays on Cloud Control is sent in place (it does not rename)', async () => {
      route = 'cc-api';
      await deploy(true, template());

      expect(callsFor(sdk.update, 'Role')).toHaveLength(1);
      expect(callsFor(sdk.create, 'Role')).toHaveLength(0);
      expect(sdk.delete).not.toHaveBeenCalled();
    });
  });

  it('a reader the deploy promotes only when an in-place update replaced what it reads is replaced too', async () => {
    const QUEUE_TYPE = 'AWS::SQS::Queue';
    const oldQueueArn = 'arn:aws:sqs:us-east-1:123456789012:q-old';
    const newQueueArn = 'arn:aws:sqs:us-east-1:123456789012:q-new';
    stateBackend['getState']!.mockResolvedValue({
      state: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        region: REGION,
        stackName: STACK,
        resources: {
          Queue: rec('q-old-url', QUEUE_TYPE, { VisibilityTimeout: 30 }, [], { attributes: { Arn: oldQueueArn } }),
          Role: rec(PREFIXED_ROLE, ROLE_TYPE, roleProps(oldQueueArn), ['Queue']),
        },
        outputs: {},
        lastModified: 0,
      },
      etag: 'etag-old',
    });
    sdk.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      if (logicalId !== 'Queue') return { physicalId, wasReplaced: false };
      const { ResourceUpdateNotSupportedError } = await import('../../../src/utils/error-handler.js');
      throw new ResourceUpdateNotSupportedError(QUEUE_TYPE, 'Queue', 'cannot change');
    });
    sdk.create.mockImplementation((logicalId: string) =>
      Promise.resolve(
        logicalId === 'Queue'
          ? { physicalId: 'q-new-url', attributes: { Arn: newQueueArn } }
          : { physicalId: BARE_ROLE, attributes: {} }
      )
    );
    const tpl = {
      Resources: {
        Queue: { Type: QUEUE_TYPE, Properties: { VisibilityTimeout: 60 } },
        Role: { Type: ROLE_TYPE, Properties: roleProps({ 'Fn::GetAtt': ['Queue', 'Arn'] }) },
      },
    } as unknown as CloudFormationTemplate;
    await deploy(true, tpl, { replace: true, approveDeployment: approve, requireApproval: 'destructive' });

    // The premise: the plan left the role unchanged, the queue's update was
    // replaced by the fallback.
    expect(callsFor(sdk.create, 'Queue')).toHaveLength(1);
    expect(callsFor(sdk.update, 'Role')).toHaveLength(0);
    expect(callsFor(sdk.create, 'Role')).toHaveLength(1);
    expect(saved('Role')?.physicalId).toBe(BARE_ROLE);
    expect(saved('Role')?.properties?.['Description']).toBe(newQueueArn);
    // The plan could not show it, so the late question asks about it.
    expect(
      approve.mock.calls.flatMap((c) => c[0].destructiveChanges.map((d) => [d.logicalId, d.impact]))
    ).toContainEqual(['Role', 'WILL_REPLACE']);
  });
});
