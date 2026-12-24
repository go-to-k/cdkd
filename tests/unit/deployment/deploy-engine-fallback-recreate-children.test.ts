/**
 * go-to-k/cdkd#4444 (scaffold shared with the #4411 file): a parent the
 * update-failure FALLBACK re-creates under the same id (an in-place UPDATE the
 * provider refuses with `ResourceUpdateNotSupportedError`, then `--replace`'s
 * delete + create) takes its children along, yet the diff never promoted them:
 * they are `NO_CHANGE` rows the engine dispatches as soon as the parent
 * completes.
 *
 * The shape: a fixed-name Lambda function whose `Runtime` update is refused,
 * so the fallback deletes it and creates it again under the same name, and its
 * `AWS::Lambda::Permission`. Deleting the function deletes its resource-based
 * policy, so the permission is gone, while its `FunctionName` resolves to
 * exactly what the record holds: the diff called it unchanged and state kept a
 * permission AWS no longer had.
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

const STACK = 'fallback-recreate-children-stack';
const REGION = 'us-east-1';
const FN_TYPE = 'AWS::Lambda::Function';
const PERMISSION_TYPE = 'AWS::Lambda::Permission';
const PARAM_TYPE = 'AWS::SSM::Parameter';
const FN_PROPS = { FunctionName: 'my-fn', Runtime: 'nodejs22.x' };
const PERMISSION_PROPS = {
  Action: 'lambda:InvokeFunction',
  FunctionName: 'my-fn',
  Principal: 'sns.amazonaws.com',
};
const PERMISSION_ID = 'stack-Perm-ABC';

function template(): CloudFormationTemplate {
  return {
    Resources: {
      Fn: {
        Type: FN_TYPE,
        Properties: { ...FN_PROPS },
      },
      Perm: {
        Type: PERMISSION_TYPE,
        Properties: { ...PERMISSION_PROPS, FunctionName: { Ref: 'Fn' } },
      },
      // Reads the function too, but is not stored inside it: a parameter's
      // value survives the function's delete.
      Param: {
        Type: PARAM_TYPE,
        Properties: { Name: 'p', Type: 'String', Value: { Ref: 'Fn' } },
      },
    },
  };
}

function priorState(): StackState {
  const rec = (
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    dependencies: string[]
  ): ResourceState =>
    ({
      physicalId,
      resourceType,
      properties,
      observedProperties: properties,
      attributes: {},
      dependencies,
      provisionedBy: 'sdk',
    }) as ResourceState;
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Fn: rec('my-fn', FN_TYPE, FN_PROPS, []),
      Perm: rec(PERMISSION_ID, PERMISSION_TYPE, PERMISSION_PROPS, ['Fn']),
      Param: rec('p', PARAM_TYPE, { Name: 'p', Type: 'String', Value: 'my-fn' }, ['Fn']),
    },
    outputs: {},
    lastModified: 0,
  };
}

type Provider = Record<'create' | 'update' | 'delete' | 'getAttribute', ReturnType<typeof vi.fn>>;

function makeProvider(): Provider {
  return {
    create: vi.fn((logicalId: string) =>
      Promise.resolve(
        logicalId === 'Fn'
          ? // A fixed name: the recreated function keeps its id.
            { physicalId: 'my-fn', attributes: {} }
          : { physicalId: `${logicalId}-new`, attributes: {} }
      )
    ),
    update: vi.fn((_logicalId: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false })
    ),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
  };
}

describe('DeployEngine - children of a fallback same-id re-create (go-to-k/cdkd#4444)', () => {
  let sdk: Provider;
  let cc: Provider;
  let stateBackend: Record<
    | 'getState'
    | 'saveState'
    | 'appendRollbackJournalSegment'
    | 'deleteRollbackJournal'
    | 'loadRollbackJournal'
    | 'markRollbackJournalSuperseded'
    | 'popRollbackJournalSegment'
    | 'purgeRollbackJournalVersions'
    | 'rollbackJournalReadAbsent'
    | 'warmConnections',
    ReturnType<typeof vi.fn>
  >;

  beforeEach(() => {
    vi.clearAllMocks();
    sdk = makeProvider();
    cc = makeProvider();
    // The function's in-place update is refused, so `--replace` re-creates it.
    sdk.update.mockImplementation((logicalId: string, physicalId: string) =>
      logicalId === 'Fn'
        ? Promise.reject(new ResourceUpdateNotSupportedError(FN_TYPE, 'Fn', 'Runtime cannot change'))
        : Promise.resolve({ physicalId, wasReplaced: false })
    );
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
        getProviderFor: vi.fn().mockReturnValue({ provider: sdk, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, replace: true, ...options } as never,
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

  /** The function's Runtime moves (an in-place row); nothing reading it does. */
  function changedTemplate(): CloudFormationTemplate {
    const t = template();
    t.Resources['Fn']!.Properties = { ...FN_PROPS, Runtime: 'nodejs24.x' };
    return t;
  }

  it('re-creates the NO_CHANGE permission the fallback re-create took with it, and deletes nothing of it', async () => {
    await makeEngine().deploy(STACK, changedTemplate());

    // The fallback: delete the function, create it under the same name.
    expect(callsFor(sdk.delete, 'Fn')).toHaveLength(1);
    expect(callsFor(sdk.create, 'Fn')).toHaveLength(1);
    expect(saved('Fn')?.physicalId).toBe('my-fn');

    const created = callsFor(sdk.create, 'Perm');
    expect(created).toHaveLength(1);
    expect((created[0]![2] as Record<string, unknown>)['FunctionName']).toBe('my-fn');
    expect(callsFor(sdk.delete, 'Perm')).toHaveLength(0);
    expect(saved('Perm')?.physicalId).toBe('Perm-new');
    // A reader that is not stored inside the function is left alone.
    for (const fn of [sdk.create, sdk.update, sdk.delete]) {
      expect(callsFor(fn, 'Param')).toHaveLength(0);
    }
  });

  it('names the re-created parent as the reason the child is replaced, never an empty property list', async () => {
    await makeEngine().deploy(STACK, changedTemplate());

    const lines = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
    const permLine = lines.find((l) => l.startsWith('Replacing Perm '));
    expect(permLine).toBe(
      'Replacing Perm (AWS::Lambda::Permission) - stored in Fn, which was re-created under the same id'
    );
    expect(lines.filter((l) => /immutable properties changed: *$/.test(l))).toEqual([]);
  });

  it('dispatches nothing extra without --replace (no fallback re-create happened)', async () => {
    await expect(makeEngine({ replace: false }).deploy(STACK, changedTemplate())).rejects.toThrow();
    expect(callsFor(sdk.create, 'Perm')).toHaveLength(0);
  });

  it('counts each child re-created after the fallback as an update', async () => {
    const result = await makeEngine().deploy(STACK, changedTemplate());
    // Fn (fallback) and Perm (its child); Param is unchanged.
    expect(result.updated).toBe(2);
    expect(result.unchanged).toBe(1);
  });

  it('follows grandchildren: a permission on an alias the fallback re-create took along', async () => {
    const aliasArn = 'arn:aws:lambda:us-east-1:123456789012:function:my-fn:live';
    const aliasProps = { FunctionName: 'my-fn', FunctionVersion: '$LATEST', Name: 'live' };
    const state = priorState();
    state.resources['Alias'] = {
      physicalId: aliasArn,
      resourceType: 'AWS::Lambda::Alias',
      properties: aliasProps,
      attributes: {},
      dependencies: ['Fn'],
      provisionedBy: 'sdk',
    } as ResourceState;
    state.resources['AliasPerm'] = {
      physicalId: 'stack-AliasPerm-X',
      resourceType: PERMISSION_TYPE,
      properties: { ...PERMISSION_PROPS, FunctionName: aliasArn },
      attributes: {},
      dependencies: ['Alias'],
      provisionedBy: 'sdk',
    } as ResourceState;
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    sdk.create.mockImplementation((logicalId: string) =>
      Promise.resolve({
        physicalId: logicalId === 'Fn' ? 'my-fn' : logicalId === 'Alias' ? aliasArn : `${logicalId}-new`,
        attributes: {},
      })
    );
    const t = changedTemplate();
    t.Resources['Alias'] = {
      Type: 'AWS::Lambda::Alias',
      Properties: { ...aliasProps, FunctionName: { Ref: 'Fn' } },
    };
    t.Resources['AliasPerm'] = {
      Type: PERMISSION_TYPE,
      Properties: { ...PERMISSION_PROPS, FunctionName: { Ref: 'Alias' } },
    };

    await makeEngine().deploy(STACK, t);

    for (const id of ['Perm', 'Alias', 'AliasPerm']) {
      expect(callsFor(sdk.create, id), id).toHaveLength(1);
      expect(callsFor(sdk.delete, id), id).toHaveLength(0);
    }
  });

  /**
   * `Sib` reads the function and is scheduled after it; its update fails. The
   * permission went with the function, so it must be restored right after the
   * function, not after every other node.
   */
  function failingSiblingTemplate(): CloudFormationTemplate {
    const t = changedTemplate();
    t.Resources['Sib'] = {
      Type: PARAM_TYPE,
      Properties: { Name: 'sib', Type: 'String', Value: { 'Fn::Join': ['', [{ Ref: 'Fn' }, '-v2']] } },
    };
    return t;
  }

  function withSibling(): void {
    const state = priorState();
    const props = { Name: 'sib', Type: 'String', Value: 'my-fn-v1' };
    state.resources['Sib'] = {
      physicalId: 'sib',
      resourceType: PARAM_TYPE,
      properties: props,
      observedProperties: props,
      attributes: {},
      dependencies: ['Fn'],
      provisionedBy: 'sdk',
    } as ResourceState;
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    sdk.update.mockImplementation((logicalId: string, physicalId: string) =>
      logicalId === 'Fn'
        ? Promise.reject(new ResourceUpdateNotSupportedError(FN_TYPE, 'Fn', 'Runtime cannot change'))
        : logicalId === 'Sib'
          ? Promise.reject(new Error('ValidationException: forced sibling failure'))
          : Promise.resolve({ physicalId, wasReplaced: false })
    );
  }

  it('restores the child right after the parent, so a later sibling failure does not leave it missing', async () => {
    withSibling();

    await expect(makeEngine({ noRollback: true }).deploy(STACK, failingSiblingTemplate())).rejects.toThrow('Failed to update resource Sib');

    expect(callsFor(sdk.update, 'Sib')).toHaveLength(1);
    expect(callsFor(sdk.create, 'Perm')).toHaveLength(1);
    expect(callsFor(sdk.delete, 'Perm')).toHaveLength(0);
    // The failed deploy keeps the record of the child it re-created.
    expect(saved('Perm')?.physicalId).toBe('Perm-new');
  });

  it('makes a pending reader of the child wait for its re-create, and resolve its new id', async () => {
    const state = priorState();
    const props = { Name: 'reader', Type: 'String', Value: 'my-fn/stack-Perm-ABC/v1' };
    state.resources['Reader'] = {
      physicalId: 'reader',
      resourceType: PARAM_TYPE,
      properties: props,
      observedProperties: props,
      attributes: {},
      dependencies: ['Fn', 'Perm'],
      provisionedBy: 'sdk',
    } as ResourceState;
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    const t = changedTemplate();
    // Reads the function (so it waits for it) and the permission.
    t.Resources['Reader'] = {
      Type: PARAM_TYPE,
      Properties: {
        Name: 'reader',
        Type: 'String',
        Value: { 'Fn::Join': ['/', [{ Ref: 'Fn' }, { Ref: 'Perm' }, 'v2']] },
      },
    };

    await makeEngine().deploy(STACK, t);

    const updated = callsFor(sdk.update, 'Reader');
    expect(updated).toHaveLength(1);
    expect((updated[0]![3] as Record<string, unknown>)['Value']).toBe('my-fn/Perm-new/v2');
  });

  it('fails the deploy when the child\'s re-create is rejected, journals it as an UPDATE, and deletes nothing', async () => {
    sdk.create.mockImplementation((logicalId: string) =>
      logicalId === 'Perm'
        ? Promise.reject(
            Object.assign(new Error('The policy is malformed'), { name: 'InvalidParameterValueException' })
          )
        : Promise.resolve({ physicalId: logicalId === 'Fn' ? 'my-fn' : `${logicalId}-new`, attributes: {} })
    );

    await expect(makeEngine({ noRollback: true }).deploy(STACK, changedTemplate())).rejects.toThrow('Failed to update resource Perm');

    const segments = stateBackend.appendRollbackJournalSegment.mock.calls.map(
      (c) => c[2] as { failedOperations: Array<{ logicalId: string; changeType: string }> }
    );
    const failed = segments.flatMap((seg) => seg.failedOperations);
    expect(failed.map((op) => [op.logicalId, op.changeType])).toEqual([['Perm', 'UPDATE']]);
    // Only the fallback's own delete of the old function, nothing after it.
    expect(callsFor(sdk.delete, 'Fn')).toHaveLength(1);
    expect(callsFor(sdk.delete, 'Perm')).toHaveLength(0);
  });

  it('replaces no lost child under a NEW physical id: its readers move to the new resource instead (go-to-k/cdkd#7081)', async () => {
    sdk.create.mockImplementation((logicalId: string) =>
      Promise.resolve({ physicalId: logicalId === 'Fn' ? 'my-fn-2' : `${logicalId}-new`, attributes: {} })
    );

    await makeEngine().deploy(STACK, changedTemplate());

    expect(saved('Fn')?.physicalId).toBe('my-fn-2');
    // Not a lost child (nothing was re-created under its parent's id), but a
    // reader whose create-only `FunctionName` names the new function: replaced.
    const created = callsFor(sdk.create, 'Perm');
    expect(created).toHaveLength(1);
    expect((created[0]![2] as Record<string, unknown>)['FunctionName']).toBe('my-fn-2');
    expect(callsFor(sdk.delete, 'Perm').map((c) => c[1])).toEqual([PERMISSION_ID]);
    // The parameter's mutable `Value` is updated in place.
    expect(callsFor(sdk.update, 'Param')).toHaveLength(1);
    expect(saved('Param')?.properties?.['Value']).toBe('my-fn-2');
  });

  it("is seen as WRITTEN by the failed-deploy path (go-to-k/cdkd#4443), so its record is kept, not forgotten", async () => {
    withSibling();

    await expect(
      makeEngine({ noRollback: true }).deploy(STACK, failingSiblingTemplate())
    ).rejects.toThrow('Failed to update resource Sib');

    // Once re-created, every later state write -- the failure path's included
    // -- keeps the permission's new record.
    const saves = stateBackend.saveState.mock.calls.map((c) => (c[2] as StackState).resources);
    const first = saves.findIndex((resources) => resources['Perm']?.physicalId === 'Perm-new');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(saves.length - first).toBeGreaterThan(1);
    for (const resources of saves.slice(first)) {
      expect(resources['Perm']?.physicalId).toBe('Perm-new');
    }
    const warned = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.some((line) => line.includes('Perm') && line.includes('record is dropped'))).toBe(false);
  });

  describe('a lost child that comes back under a new physical id', () => {
    const V1 = 'arn:aws:lambda:us-east-1:123456789012:function:my-fn:1';
    const V2 = 'arn:aws:lambda:us-east-1:123456789012:function:my-fn:2';
    const READER_FN_PROPS = { FunctionName: 'reader', Runtime: 'nodejs22.x' };

    const rec = (
      physicalId: string,
      resourceType: string,
      properties: Record<string, unknown>,
      dependencies: string[],
      attributes: Record<string, unknown> = {}
    ): ResourceState =>
      ({
        physicalId,
        resourceType,
        properties,
        observedProperties: properties,
        attributes,
        dependencies,
        provisionedBy: 'sdk',
      }) as ResourceState;

    /** `Ver` is stored in `Fn`; `VParam` and `ReaderFn` read it and are otherwise unchanged. */
    function withVersion(extra: (state: StackState, t: CloudFormationTemplate) => void = () => {}): CloudFormationTemplate {
      const state = priorState();
      state.resources['Ver'] = rec(V1, 'AWS::Lambda::Version', { FunctionName: 'my-fn' }, ['Fn'], { Version: '1' });
      state.resources['VParam'] = rec('vp', PARAM_TYPE, { Name: 'vp', Type: 'String', Value: V1 }, ['Ver']);
      state.resources['ReaderFn'] = rec(
        'reader',
        FN_TYPE,
        { ...READER_FN_PROPS, Environment: { Variables: { VERSION: V1 } } },
        ['Ver']
      );
      const t = changedTemplate();
      t.Resources['Ver'] = { Type: 'AWS::Lambda::Version', Properties: { FunctionName: { Ref: 'Fn' } } };
      t.Resources['VParam'] = { Type: PARAM_TYPE, Properties: { Name: 'vp', Type: 'String', Value: { Ref: 'Ver' } } };
      t.Resources['ReaderFn'] = {
        Type: FN_TYPE,
        Properties: { ...READER_FN_PROPS, Environment: { Variables: { VERSION: { Ref: 'Ver' } } } },
      };
      extra(state, t);
      stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
      sdk.create.mockImplementation((logicalId: string) =>
        Promise.resolve(
          logicalId === 'Fn'
            ? { physicalId: 'my-fn', attributes: {} }
            : logicalId === 'Ver'
              ? { physicalId: V2, attributes: { Version: '2' } }
              : { physicalId: `${logicalId}-new`, attributes: {} }
        )
      );
      return t;
    }

    it('updates the unchanged readers of a re-published version with its new ARN, in AWS and in state', async () => {
      const t = withVersion();

      await makeEngine().deploy(STACK, t);

      expect(callsFor(sdk.create, 'Ver')).toHaveLength(1);
      expect(callsFor(sdk.delete, 'Ver')).toHaveLength(0);
      expect(saved('Ver')?.physicalId).toBe(V2);
      const param = callsFor(sdk.update, 'VParam');
      expect(param).toHaveLength(1);
      expect((param[0]![3] as Record<string, unknown>)['Value']).toBe(V2);
      expect(saved('VParam')?.properties?.['Value']).toBe(V2);
      const reader = callsFor(sdk.update, 'ReaderFn');
      expect(reader).toHaveLength(1);
      expect((reader[0]![3] as Record<string, unknown>)['Environment']).toEqual({
        Variables: { VERSION: V2 },
      });
      expect(saved('ReaderFn')?.properties?.['Environment']).toEqual({
        Variables: { VERSION: V2 },
      });
    });

    /** `Chained` reads VParam's Value attribute, which moves with VParam's Value property. */
    function addChained(state: StackState, template: CloudFormationTemplate): void {
      state.resources['Chained'] = rec('chained', PARAM_TYPE, { Name: 'chained', Type: 'String', Value: V1 }, ['VParam']);
      template.Resources['Chained'] = {
        Type: PARAM_TYPE,
        Properties: { Name: 'chained', Type: 'String', Value: { 'Fn::GetAtt': ['VParam', 'Value'] } },
      };
    }

    /**
     * AWS answers VParam's Value with what its update last wrote, so a reader sees the new value
     * only when it resolves after VParam's update.
     */
    function trackVParamValue(): () => string {
      let vpValue = V1;
      sdk.update.mockImplementation((logicalId: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
        if (logicalId === 'Fn') return Promise.reject(new ResourceUpdateNotSupportedError(FN_TYPE, 'Fn', 'Runtime cannot change'));
        if (logicalId === 'VParam') vpValue = String(props['Value']);
        return Promise.resolve({ physicalId, wasReplaced: false });
      });
      sdk.getAttribute.mockImplementation((physicalId: string, _type: string, attr: string) =>
        Promise.resolve(physicalId === 'vp' && attr === 'Value' ? vpValue : undefined)
      );
      return () => vpValue;
    }

    it('follows the chain: a reader of the promoted reader is updated with the new value too', async () => {
      const t = withVersion(addChained);
      const vpValue = trackVParamValue();

      await makeEngine().deploy(STACK, t);

      expect(vpValue()).toBe(V2);
      const chained = callsFor(sdk.update, 'Chained');
      expect(chained).toHaveLength(1);
      expect((chained[0]![3] as Record<string, unknown>)['Value']).toBe(V2);
      expect(saved('Chained')?.properties?.['Value']).toBe(V2);
    });

    it('updates a reader the plan already updates once, and a reader that is itself a lost child is only re-created', async () => {
      const t = withVersion((state, template) => {
        state.resources['Joined'] = rec('joined', PARAM_TYPE, { Name: 'joined', Type: 'String', Value: `${V1}-v1` }, ['Ver']);
        template.Resources['Joined'] = {
          Type: PARAM_TYPE,
          Properties: { Name: 'joined', Type: 'String', Value: { 'Fn::Join': ['-', [{ Ref: 'Ver' }, 'v2']] } },
        };
        const aliasArn = 'arn:aws:lambda:us-east-1:123456789012:function:my-fn:live';
        state.resources['Alias'] = rec(
          aliasArn,
          'AWS::Lambda::Alias',
          { FunctionName: 'my-fn', FunctionVersion: '1', Name: 'live' },
          ['Fn', 'Ver']
        );
        template.Resources['Alias'] = {
          Type: 'AWS::Lambda::Alias',
          Properties: { FunctionName: { Ref: 'Fn' }, FunctionVersion: { 'Fn::GetAtt': ['Ver', 'Version'] }, Name: 'live' },
        };
      });

      await makeEngine().deploy(STACK, t);

      const joined = callsFor(sdk.update, 'Joined');
      expect(joined).toHaveLength(1);
      expect((joined[0]![3] as Record<string, unknown>)['Value']).toBe(`${V2}-v2`);
      const alias = callsFor(sdk.create, 'Alias');
      expect(alias).toHaveLength(1);
      expect((alias[0]![2] as Record<string, unknown>)['FunctionVersion']).toBe('2');
      expect(callsFor(sdk.update, 'Alias')).toHaveLength(0);
      expect(callsFor(sdk.delete, 'Alias')).toHaveLength(0);
    });

    it('updates once a reader the plan already promoted, when the parent is a planned re-create', async () => {
      const t = withVersion();
      const recreateTargets = { stackName: STACK, viaCcApi: new Set<string>(), viaSdkProvider: new Set(['Fn']) };

      await makeEngine({ recreateTargets }).deploy(STACK, t);

      expect(callsFor(sdk.update, 'Fn')).toHaveLength(0);
      expect(callsFor(sdk.create, 'Ver')).toHaveLength(1);
      const param = callsFor(sdk.update, 'VParam');
      expect(param).toHaveLength(1);
      expect((param[0]![3] as Record<string, unknown>)['Value']).toBe(V2);
      expect(callsFor(sdk.update, 'ReaderFn')).toHaveLength(1);
    });

    // ReaderOnLiveChild, CdkdLostChildReaders.tla:108, over every route, child id and own change, with R2 reading R1.
    const cases = (['planned', 'fallback'] as const).flatMap((route) =>
      [false, true].flatMap((newId) =>
        [false, true].flatMap((paramOwn) =>
          [false, true].map((fnOwn) => ({ route, newId, paramOwn, fnOwn }))
        )
      )
    );
    it.each(cases)('leaves every reader on the child\'s live id, written at most once: %o', async ({ route, newId, paramOwn, fnOwn }) => {
      const t = withVersion((state, template) => {
        addChained(state, template);
        if (paramOwn) {
          template.Resources['VParam']!.Properties!['Value'] = { 'Fn::Join': ['', [{ Ref: 'Ver' }, '#own']] };
        }
        if (fnOwn) state.resources['ReaderFn']!.properties!['Runtime'] = 'nodejs20.x';
      });
      if (!newId) {
        sdk.create.mockImplementation((logicalId: string) =>
          Promise.resolve(
            logicalId === 'Fn'
              ? { physicalId: 'my-fn', attributes: {} }
              : logicalId === 'Ver'
                ? { physicalId: V1, attributes: { Version: '1' } }
                : { physicalId: `${logicalId}-new`, attributes: {} }
          )
        );
      }
      const options =
        route === 'planned'
          ? { recreateTargets: { stackName: STACK, viaCcApi: new Set<string>(), viaSdkProvider: new Set(['Fn']) } }
          : {};

      const vpValue = trackVParamValue();

      await makeEngine(options).deploy(STACK, t);

      const live = saved('Ver')?.physicalId;
      expect(live).toBe(newId ? V2 : V1);
      expect(saved('VParam')?.properties?.['Value']).toBe(`${live}${paramOwn ? '#own' : ''}`);
      // R2 of the model: it reads what VParam's update actually wrote.
      expect(vpValue()).toBe(`${live}${paramOwn ? '#own' : ''}`);
      expect(saved('Chained')?.properties?.['Value']).toBe(vpValue());
      expect(saved('ReaderFn')?.properties?.['Environment']).toEqual({ Variables: { VERSION: live } });
      for (const id of ['VParam', 'ReaderFn', 'Chained']) {
        expect(callsFor(sdk.update, id).length, id).toBeLessThanOrEqual(1);
        expect(callsFor(sdk.create, id), id).toHaveLength(0);
      }
    });

    it('updates the unchanged readers of a lost child whose own template change is in place', async () => {
      const aliasArn = 'arn:aws:lambda:us-east-1:123456789012:function:my-fn:live';
      const aliasArn2 = `${aliasArn}-2`;
      const t = withVersion((state, template) => {
        state.resources['Alias'] = rec(
          aliasArn,
          'AWS::Lambda::Alias',
          { FunctionName: 'my-fn', FunctionVersion: '$LATEST', Name: 'live', Description: 'old' },
          ['Fn']
        );
        template.Resources['Alias'] = {
          Type: 'AWS::Lambda::Alias',
          Properties: { FunctionName: { Ref: 'Fn' }, FunctionVersion: '$LATEST', Name: 'live', Description: 'new' },
        };
        state.resources['AParam'] = rec('ap', PARAM_TYPE, { Name: 'ap', Type: 'String', Value: aliasArn }, ['Alias']);
        template.Resources['AParam'] = { Type: PARAM_TYPE, Properties: { Name: 'ap', Type: 'String', Value: { Ref: 'Alias' } } };
      });
      const base = sdk.create.getMockImplementation() as (logicalId: string) => Promise<unknown>;
      sdk.create.mockImplementation((logicalId: string) =>
        logicalId === 'Alias' ? Promise.resolve({ physicalId: aliasArn2, attributes: {} }) : base(logicalId)
      );

      await makeEngine().deploy(STACK, t);

      const alias = callsFor(sdk.create, 'Alias');
      expect(alias).toHaveLength(1);
      expect((alias[0]![2] as Record<string, unknown>)['Description']).toBe('new');
      expect(saved('Alias')?.physicalId).toBe(aliasArn2);
      expect(callsFor(sdk.update, 'Alias')).toHaveLength(0);
      const param = callsFor(sdk.update, 'AParam');
      expect(param).toHaveLength(1);
      expect((param[0]![3] as Record<string, unknown>)['Value']).toBe(aliasArn2);
      expect(saved('AParam')?.properties?.['Value']).toBe(aliasArn2);
    });

    it('updates the unchanged reader of a lost child a NoEcho-fed create-only change replaces at deploy time', async () => {
      const t = withVersion((state, template) => {
        template.Parameters = { Desc: { Type: 'String', NoEcho: true, Default: 'desc-rotated-0002' } };
        template.Resources['Ver']!.Properties!['Description'] = { Ref: 'Desc' };
        state.resources['Ver'] = {
          ...rec(V1, 'AWS::Lambda::Version', { FunctionName: 'my-fn', Description: '***' }, ['Fn'], { Version: '1' }),
          noEchoLeaves: [['Description']],
          noEchoExactEchoLeaves: [['Description']],
        };
      });
      // AWS reports the description exactly, and holds a different one.
      Object.assign(sdk, {
        readCurrentState: vi.fn((physicalId: string) =>
          Promise.resolve(physicalId === V1 ? { FunctionName: 'my-fn', Description: 'desc-old-0001' } : undefined)
        ),
      });

      // A Version is stateful: its create-only change is replaced only on this flag.
      await makeEngine({ forceStatefulRecreation: true }).deploy(STACK, t);

      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned).toContain(
        'Ver.Description is a create-only property fed by a NoEcho parameter, and AWS, which reports it exactly, holds a different value: Ver is replaced.'
      );
      expect(callsFor(sdk.create, 'Ver')).toHaveLength(1);
      expect(saved('Ver')?.physicalId).toBe(V2);
      const param = callsFor(sdk.update, 'VParam');
      expect(param).toHaveLength(1);
      expect((param[0]![3] as Record<string, unknown>)['Value']).toBe(V2);
      expect(saved('VParam')?.properties?.['Value']).toBe(V2);
    });

    it('leaves the readers of a lost child that keeps its physical id untouched', async () => {
      const state = priorState();
      state.resources['PermReader'] = rec('pr', PARAM_TYPE, { Name: 'pr', Type: 'String', Value: PERMISSION_ID }, ['Perm']);
      stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
      sdk.create.mockImplementation((logicalId: string) =>
        Promise.resolve({ physicalId: logicalId === 'Fn' ? 'my-fn' : PERMISSION_ID, attributes: {} })
      );
      const t = changedTemplate();
      t.Resources['PermReader'] = { Type: PARAM_TYPE, Properties: { Name: 'pr', Type: 'String', Value: { Ref: 'Perm' } } };

      await makeEngine().deploy(STACK, t);

      expect(callsFor(sdk.create, 'Perm')).toHaveLength(1);
      expect(saved('Perm')?.physicalId).toBe(PERMISSION_ID);
      for (const fn of [sdk.create, sdk.update, sdk.delete]) {
        expect(callsFor(fn, 'PermReader')).toHaveLength(0);
      }
      const lines = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes('PermReader reads Perm'))).toEqual([]);
    });
  });

  // go-to-k/cdkd#5118 (review S2): the fallback deleted the function first, so
  // only the user's interrupt stops its re-create -- a sibling's failure, which
  // claims the engine's interrupt flag, must not leave neither copy.
  it("the fallback's delete-first re-create is not aborted by a sibling's failure", async () => {
    const engine = makeEngine();
    const fields = engine as unknown as { interrupted: boolean; interruptCause: string | null };
    let attempts = 0;
    sdk.create.mockImplementation((logicalId: string) => {
      if (logicalId !== 'Fn') return Promise.resolve({ physicalId: `${logicalId}-new`, attributes: {} });
      attempts++;
      if (attempts === 1) {
        fields.interrupted = true;
        fields.interruptCause ??= 'sibling-failure';
        return Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
      }
      return Promise.resolve({ physicalId: 'my-fn', attributes: {} });
    });
    await engine.deploy(STACK, changedTemplate()).catch(() => undefined);
    expect(callsFor(sdk.delete, 'Fn')).toHaveLength(1);
    expect(attempts).toBe(2);
  }, 30_000);

  // go-to-k/cdkd#5131: the old copy's delete returns while AWS may still hold
  // its name; its provider's name-release wait runs before the re-create.
  it('waits for the deleted function to release its name before the re-create (#5131)', async () => {
    const order: string[] = [];
    const del = sdk.delete.getMockImplementation() as ((...a: unknown[]) => unknown) | undefined;
    sdk.delete.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'Fn') order.push('delete');
      return del?.(...args);
    });
    const create = sdk.create.getMockImplementation() as (...a: unknown[]) => unknown;
    sdk.create.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'Fn') order.push('create');
      return create(...args);
    });
    (sdk as Record<string, unknown>)['waitForNameReleased'] = vi.fn(async (id: string) => {
      order.push(`wait ${id}`);
    });
    await makeEngine().deploy(STACK, changedTemplate());
    expect(order).toEqual(['delete', 'wait Fn', 'create']);
  });
});

