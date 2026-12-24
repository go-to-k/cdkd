/**
 * go-to-k/cdkd#7315 (a recurrence of #7081 and #4383): an in-place UPDATE row
 * that ends with the resource under a NEW physical id moves the readers the
 * diff called NO_CHANGE, whoever replaced it — the update-failure fallback, or
 * a provider `update()` that re-creates the resource itself (the IAM role the
 * `--prefix-user-supplied-names` migration renames). A reader whose reading
 * property is create-only is replaced, as for a planned replacement.
 *
 * The class's input space is walked as a matrix: every route an in-place row
 * can replace through × every reader shape. A route added later that skips the
 * seam fails here on a case no single instance covered.
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`,
 * `DagBuilder` and `IntrinsicFunctionResolver`; only the providers are doubles.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ccUpdateUnsupportedRejection } from '../_cc-unsupported-action.js';
import { markReplacedFromInPlaceRow } from '../../../src/deployment/deploy-engine/update-in-place/replaced-readers-mark.js';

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

// The real mark, spied on, so a test can read what the seam passes it.
vi.mock(
  '../../../src/deployment/deploy-engine/update-in-place/replaced-readers-mark.js',
  async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/deployment/deploy-engine/update-in-place/replaced-readers-mark.js')>();
    return { markReplacedFromInPlaceRow: vi.fn(actual.markReplacedFromInPlaceRow) };
  }
);

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'update-replaced-readers-stack';
const REGION = 'us-east-1';
const ROLE_TYPE = 'AWS::IAM::Role';
// The replaced resource's type, an axis of the matrix below: the mechanism
// must not key on the IAM role the issue found it on.
const REPLACED_TYPES = [ROLE_TYPE, 'AWS::SQS::Queue', 'AWS::Lambda::Function'] as const;
let replacedType: string = ROLE_TYPE;
const MP_TYPE = 'AWS::IAM::ManagedPolicy';
const PERMISSION_TYPE = 'AWS::Lambda::Permission';
const PARAM_TYPE = 'AWS::SSM::Parameter';
const OLD_ID = `${STACK}-bh-role`;
const NEW_ID = 'bh-role';
const arnOf = (id: string): string => `arn:aws:iam::123456789012:role/${id}`;
// Each replaced type's bag at version 'd1' / 'd2': only a MUTABLE property
// changes, so the plan runs the row in place.
const replacedProps = (version: string): Record<string, unknown> => {
  switch (replacedType) {
    case 'AWS::SQS::Queue':
      return { VisibilityTimeout: version === 'd1' ? 30 : 60 };
    case 'AWS::Lambda::Function':
      return { Runtime: 'nodejs22.x', Description: version };
    default:
      return { RoleName: 'bh-role', AssumeRolePolicyDocument: {}, Description: version };
  }
};
const MP_PROPS = { ManagedPolicyName: 'bh-mp', PolicyDocument: { Version: '2012-10-17' } };
const PERMISSION_PROPS = { Action: 'lambda:InvokeFunction', Principal: 'sns.amazonaws.com' };

function template(description = 'd2'): CloudFormationTemplate {
  return {
    Resources: {
      Role: { Type: replacedType, Properties: replacedProps(description) },
      // The issue's reader: a managed policy attached through a mutable `Roles`.
      Mp: { Type: MP_TYPE, Properties: { ...MP_PROPS, Roles: [{ Ref: 'Role' }] } },
      AttParam: {
        Type: PARAM_TYPE,
        Properties: { Name: 'att', Type: 'String', Value: { 'Fn::GetAtt': ['Role', 'Arn'] } },
      },
      // `FunctionName` is create-only on a permission: the reader is replaced.
      Perm: {
        Type: PERMISSION_TYPE,
        Properties: { ...PERMISSION_PROPS, FunctionName: { Ref: 'Role' } },
      },
    },
  };
}

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[],
  attributes: Record<string, unknown> = {}
): ResourceState {
  return {
    physicalId,
    resourceType,
    properties,
    observedProperties: properties,
    attributes,
    dependencies,
    provisionedBy: 'sdk',
  } as ResourceState;
}

function priorState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Role: rec(OLD_ID, replacedType, replacedProps('d1'), [], { Arn: arnOf(OLD_ID) }),
      Mp: rec('arn:aws:iam::123456789012:policy/bh-mp', MP_TYPE, { ...MP_PROPS, Roles: [OLD_ID] }, [
        'Role',
      ]),
      AttParam: rec('att', PARAM_TYPE, { Name: 'att', Type: 'String', Value: arnOf(OLD_ID) }, [
        'Role',
      ]),
      Perm: rec('stack-Perm-OLD', PERMISSION_TYPE, { ...PERMISSION_PROPS, FunctionName: OLD_ID }, [
        'Role',
      ]),
    },
    outputs: {},
    lastModified: 0,
  };
}

type Provider = Record<'create' | 'update' | 'delete' | 'getAttribute', ReturnType<typeof vi.fn>>;

/** How the role's in-place UPDATE row reaches a new physical id. */
interface Route {
  readonly name: string;
  readonly options: Record<string, unknown>;
  readonly roleUpdate: (physicalId: string) => Promise<unknown>;
}

const replacedResult = (extra: Record<string, unknown> = {}) =>
  Promise.resolve({ physicalId: NEW_ID, wasReplaced: true, attributes: { Arn: arnOf(NEW_ID) }, ...extra });

const ROUTES: readonly Route[] = [
  {
    name: "a provider update() re-creating under a new id (the IAM role's rename)",
    options: {},
    roleUpdate: () => replacedResult(),
  },
  {
    name: 'a provider update() leaving the old id for the cleanup phase',
    options: {},
    roleUpdate: () => replacedResult({ oldPhysicalIdLeftForCleanup: true }),
  },
  {
    name: "the --replace fallback after a provider's update refusal (#7081)",
    options: { replace: true },
    roleUpdate: () =>
      Promise.reject(new ResourceUpdateNotSupportedError(replacedType, 'Role', 'cannot change')),
  },
  {
    name: "Cloud Control's no-flag UnsupportedActionException fallback (#7081)",
    options: {},
    roleUpdate: (physicalId) => Promise.reject(ccUpdateUnsupportedRejection(replacedType, 'Role', physicalId)),
  },
];

describe('DeployEngine - NO_CHANGE readers of an in-place UPDATE that replaced under a new id', () => {
  let sdk: Provider;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    replacedType = ROLE_TYPE;
    sdk = {
      create: vi.fn((logicalId: string) =>
        Promise.resolve(
          logicalId === 'Role'
            ? { physicalId: NEW_ID, attributes: { Arn: arnOf(NEW_ID) } }
            : { physicalId: `stack-${logicalId}-NEW`, attributes: {} }
        )
      ),
      update: vi.fn((_logicalId: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: priorState(), etag: 'etag-old' }),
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
  });

  const roleUpdates = (impl: (physicalId: string) => Promise<unknown>): void => {
    sdk.update.mockImplementation((logicalId: string, physicalId: string) =>
      logicalId === 'Role' ? impl(physicalId) : Promise.resolve({ physicalId, wasReplaced: false })
    );
  };

  function makeEngine(
    options: Record<string, unknown> = {},
    diffCalculator: DiffCalculator = new DiffCalculator()
  ): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      diffCalculator,
      {
        getProvider: vi.fn().mockReturnValue(sdk),
        getProviderFor: vi.fn().mockReturnValue({ provider: sdk, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, ...options } as never,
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

  function saved(id: string): ResourceState | undefined {
    const calls = stateBackend.saveState.mock.calls;
    return (calls[calls.length - 1]?.[2] as StackState | undefined)?.resources[id];
  }

  const callsFor = (fn: ReturnType<typeof vi.fn>, id: string): unknown[][] =>
    fn.mock.calls.filter((c) => c[0] === id);

  const sentProps = (fn: ReturnType<typeof vi.fn>, id: string, at: number) =>
    callsFor(fn, id)[0]?.[at] as Record<string, unknown> | undefined;

  describe.each(REPLACED_TYPES.flatMap((type) => ROUTES.map((route) => ({ type, route }))))(
    '$type via $route.name',
    ({ type, route }) => {
    beforeEach(() => {
      replacedType = type;
      // Built after the type is set: a record of another type is a Type change.
      stateBackend['getState']!.mockResolvedValue({ state: priorState(), etag: 'etag-old' });
      roleUpdates(route.roleUpdate);
    });

    // The premise: the plan ran the role row in place (its provider update()
    // was called: a planned replacement never calls it), and it ended on a
    // new id.
    const inPlaceRowEndedOnNewId = (): void => {
      expect(callsFor(sdk.update, 'Role').length).toBeGreaterThanOrEqual(1);
      expect(saved('Role')?.physicalId).toBe(NEW_ID);
    };

    it('updates the mutable Ref reader (the managed policy) to the new id', async () => {
      const result = await makeEngine(route.options).deploy(STACK, template());

      inPlaceRowEndedOnNewId();
      expect(callsFor(sdk.update, 'Mp')).toHaveLength(1);
      expect(sentProps(sdk.update, 'Mp', 3)?.['Roles']).toEqual([NEW_ID]);
      expect(saved('Mp')?.properties?.['Roles']).toEqual([NEW_ID]);
      expect(result.unchanged).toBe(0);
    });

    it('updates the mutable Fn::GetAtt reader to the new attribute', async () => {
      await makeEngine(route.options).deploy(STACK, template());
      inPlaceRowEndedOnNewId();
      expect(callsFor(sdk.update, 'AttParam')).toHaveLength(1);
      expect(sentProps(sdk.update, 'AttParam', 3)?.['Value']).toBe(arnOf(NEW_ID));
      expect(saved('AttParam')?.properties?.['Value']).toBe(arnOf(NEW_ID));
    });

    it('replaces the reader whose create-only property holds the reference', async () => {
      await makeEngine(route.options).deploy(STACK, template());
      inPlaceRowEndedOnNewId();
      expect(callsFor(sdk.update, 'Perm')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Perm')).toHaveLength(1);
      expect(sentProps(sdk.create, 'Perm', 2)?.['FunctionName']).toBe(NEW_ID);
      expect(saved('Perm')?.physicalId).toBe('stack-Perm-NEW');
      expect(saved('Perm')?.properties?.['FunctionName']).toBe(NEW_ID);
    });
    }
  );

  it("names the update, not only the fallback, in the reader's line", async () => {
    roleUpdates(() => replacedResult());
    await makeEngine().deploy(STACK, template());
    const lines = (getLogger().info as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('Mp reads Role'))).toEqual([
      expect.stringContaining('which its in-place update replaced: updating it'),
    ]);
  });

  it('promotes nothing, and loads nothing more, when the update kept the id', async () => {
    const diff = new DiffCalculator();
    const load = vi.spyOn(diff, 'loadSyntheticCreateOnlyPaths');
    await makeEngine({}, diff).deploy(STACK, template());

    expect(saved('Role')?.physicalId).toBe(OLD_ID);
    for (const id of ['Mp', 'AttParam', 'Perm']) {
      expect(callsFor(sdk.create, id), id).toHaveLength(0);
      expect(callsFor(sdk.update, id), id).toHaveLength(0);
    }
    // The plan's own load only: an ordinary update adds no work.
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('hands the mark the old record and the RESOLVED new properties (its equal-id arm compares them)', async () => {
    roleUpdates(() => replacedResult());
    // An intrinsic, so the raw template bag and the resolved one differ.
    const t = template('d2');
    t.Resources['Role']!.Properties!['Description'] = { 'Fn::Join': ['', ['d', '2']] };
    await makeEngine().deploy(STACK, t);

    const calls = vi.mocked(markReplacedFromInPlaceRow).mock.calls.filter((c) => c[1].logicalId === 'Role');
    expect(calls).toHaveLength(1);
    const input = calls[0]![1];
    expect(input.resourceType).toBe(ROLE_TYPE);
    expect(input.newPhysicalId).toBe(NEW_ID);
    expect(input.oldRecord.physicalId).toBe(OLD_ID);
    expect(input.oldRecord.properties?.['Description']).toBe('d1');
    expect(input.resolvedProperties?.['Description']).toBe('d2');
  });

  it('loads nothing more when every reader of the replaced resource is a CREATE', async () => {
    roleUpdates(() => replacedResult());
    const t = template();
    t.Resources = { Role: t.Resources['Role']!, Mp: t.Resources['Mp']! };
    const state = priorState();
    state.resources = { Role: state.resources['Role']! };
    stateBackend['getState']!.mockResolvedValue({ state, etag: 'etag-old' });
    const diff = new DiffCalculator();
    const load = vi.spyOn(diff, 'loadSyntheticCreateOnlyPaths');

    await makeEngine({}, diff).deploy(STACK, t);

    expect(saved('Role')?.physicalId).toBe(NEW_ID);
    expect(callsFor(sdk.create, 'Mp')).toHaveLength(1);
    expect(sentProps(sdk.create, 'Mp', 2)?.['Roles']).toEqual([NEW_ID]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('promotes nothing when the provider answers wasReplaced under the same id', async () => {
    roleUpdates((physicalId) =>
      Promise.resolve({ physicalId, wasReplaced: true, attributes: { Arn: arnOf(physicalId) } })
    );
    const diff = new DiffCalculator();
    const load = vi.spyOn(diff, 'loadSyntheticCreateOnlyPaths');
    await makeEngine({}, diff).deploy(STACK, template());
    expect(saved('Role')?.physicalId).toBe(OLD_ID);
    for (const id of ['Mp', 'AttParam', 'Perm']) {
      expect(callsFor(sdk.create, id), id).toHaveLength(0);
      expect(callsFor(sdk.update, id), id).toHaveLength(0);
    }
    // Nor does it run the promotion passes: the plan's own load only.
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('journals a promoted reader, so a later failure reverts it', async () => {
    // `Sib` reads the promoted parameter, changes on its own, and fails.
    const t = template();
    t.Resources['Sib'] = {
      Type: PARAM_TYPE,
      Properties: {
        Name: 'sib',
        Type: 'String',
        Value: { 'Fn::Join': ['', [{ Ref: 'AttParam' }, '-v2']] },
      },
    };
    const state = priorState();
    state.resources['Sib'] = rec('sib', PARAM_TYPE, { Name: 'sib', Type: 'String', Value: 'att-v1' }, [
      'AttParam',
    ]);
    stateBackend['getState']!.mockResolvedValue({ state, etag: 'etag-old' });
    sdk.update.mockImplementation((logicalId: string, physicalId: string) =>
      logicalId === 'Role'
        ? physicalId === OLD_ID
          ? replacedResult()
          : // The rollback's in-place revert of the role, at the new id,
            // renames it back.
            Promise.resolve({ physicalId: OLD_ID, wasReplaced: true, attributes: { Arn: arnOf(OLD_ID) } })
        : logicalId === 'Sib'
          ? Promise.reject(new Error('sib failed'))
          : Promise.resolve({ physicalId, wasReplaced: false })
    );

    await expect(makeEngine().deploy(STACK, t)).rejects.toThrow();

    const mpUpdates = callsFor(sdk.update, 'Mp');
    expect(mpUpdates).toHaveLength(2);
    expect((mpUpdates[0]![3] as Record<string, unknown>)['Roles']).toEqual([NEW_ID]);
    // The rollback's revert sends the recorded value back.
    expect((mpUpdates[1]![3] as Record<string, unknown>)['Roles']).toEqual([OLD_ID]);
    expect(saved('Mp')?.properties?.['Roles']).toEqual([OLD_ID]);
    const attUpdates = callsFor(sdk.update, 'AttParam');
    expect((attUpdates[attUpdates.length - 1]![3] as Record<string, unknown>)['Value']).toBe(
      arnOf(OLD_ID)
    );
  });
});
