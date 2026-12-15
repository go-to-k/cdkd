import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * The info line the flip emits is the only `cdkd deploy` signal that a live
 * resource moved between provisioning layers, so its WORDING is behaviour: an
 * earlier revision told a `'cc-broken'` user to pass `--pin-cc-api`, which that
 * mode deliberately ignores. Captured here rather than left to review.
 */
const infoLines: string[] = [];
const stubLogger = {
  debug: vi.fn(),
  info: vi.fn((m: string) => {
    infoLines.push(m);
  }),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => stubLogger,
};
/**
 * The progress LABEL, captured so the VERB can be asserted. The verb and the
 * routing tag are built from one `needsReplacement`; three review rounds fixed
 * the tag while the verb kept the property half alone, so a `--recreate-via-*`
 * target rendered `Updating` over a destroy + recreate.
 */
const taskLabels: string[] = [];
/**
 * Every `renderer.updateTaskLabel` re-label call, `[id, label]`: the #3729
 * downgrade (`update.ts` ~1634) re-labels through THIS call, never `addTask`,
 * so a test of its `[CC API]` tag needs its own capture (`taskLabels` above
 * only sees the INITIAL label `provisionResource` chose).
 */
const updateLabelCalls: Array<[string, string]> = [];
vi.mock('../../../src/utils/live-renderer.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    getLiveRenderer: () => ({
      start: vi.fn(),
      stop: vi.fn(),
      printAbove: (write: () => void) => write(),
      addTask: (_id: string, label: string) => {
        taskLabels.push(label);
      },
      updateTaskLabel: (id: string, label: string) => {
        updateLabelCalls.push([id, label]);
      },
      removeTask: vi.fn(),
      completeTask: vi.fn(),
      failTask: vi.fn(),
      startTask: vi.fn(),
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => stubLogger,
  Logger: class {},
  LogLevel: { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 },
}));
// The #3729-pin describe block's resource is create-only by SCHEMA
// (`AWS::SNS::Topic.TopicName`), which `update.ts` consults via
// `getCreateOnlyPropertyPaths` -> `DescribeType` even on a direct
// `provisionResource` call (never gated on going through a full diff).
// Mocked here, or the unmocked call hits the test run's network fence; shape
// copied from `deploy-engine-replacement-ceiling.test.ts`.
vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    getAwsClients: () => ({
      cloudFormation: {
        send: vi.fn((command: { input?: { TypeName?: string } }) => {
          const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(command.input?.TypeName ?? '');
          if (paths === undefined) {
            return Promise.reject(
              Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
              })
            );
          }
          return Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: paths.map((path) => `/properties/${path.join('/')}`),
              writeOnlyProperties: [],
            }),
          });
        }),
      },
      sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    }),
  };
});
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import type { ResourceProvider, CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState as StateRecord } from '../../../src/types/state.js';
import { STICKY_CC_MIGRATION_EXEMPT } from '../../../src/provisioning/provider-registry.js';

/**
 * What the ENGINE hands `getProviderFor` on the UPDATE path (issue
 * [#2719](https://github.com/go-to-k/cdkd/issues/2719)).
 *
 * The flip condition itself is pinned at the predicate level in
 * `tests/unit/provisioning/provider-registry-sdk-reroute.test.ts` — eight gates,
 * every one mutation-probed. None of that reaches the WIRING, and a review
 * measured the cost: deleting `previousProperties: currentResource.properties`
 * from the update dispatch left all 1,442 `provisionedBy`-touching unit tests
 * green, and the real-AWS fixture cannot see it either, because the one
 * admitted `'sdk-coverage'` type has an empty `sdkUnwired` map by construction
 * so both bags are always clean there.
 *
 * That line IS the removal-deploy safety property. Without it a resource whose
 * RECORDED bag still carries a Cloud-Control-applied property flips to the SDK
 * provider on the very deploy that removes it, and the removal is silently
 * skipped. So the fence has to be here, on the call, not on the predicate.
 *
 * These cases assert the ARGUMENTS rather than an outcome, deliberately: with a
 * mocked registry there is no routing to observe, and asserting the outcome
 * would only re-test the predicate. The discriminator is what the engine chose
 * to pass.
 */
const STACK = 'MyStack';
/** `NestedStackProvider.deriveChildStackName`'s shape — a child can never equal its parent. */
const CHILD_STACK = 'MyStack~Child';
const LOGICAL_ID = 'MyTopic';
const TYPE = 'AWS::SNS::Topic';

/** The recorded bag. Distinct from the desired one, or the assertion cannot tell them apart. */
const RECORDED_PROPS = { TopicName: 't', DisplayName: 'recorded-value' };
const DESIRED_PROPS = { TopicName: 't', DisplayName: 'desired-value' };

describe('the engine wires the sticky-CC re-route inputs (#2719)', () => {
  let provider: ResourceProvider;
  let getProviderFor: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    infoLines.length = 0;
    taskLabels.length = 0;
    updateLabelCalls.length = 0;
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'pid', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'pid' }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
    getProviderFor = vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const });
  });

  function makeEngine(
    pinCcApi?: { stackName: string; logicalIds: ReadonlySet<string> },
    recreateTargets?: {
      stackName: string;
      viaCcApi: ReadonlySet<string>;
      viaSdkProvider: ReadonlySet<string>;
    },
    region = 'us-east-1',
    forceStatefulRecreation = false
  ) {
    const mockStateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag') };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor,
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    return new DeployEngine(
      mockStateBackend as unknown as never,
      mockLockManager as unknown as never,
      mockDagBuilder as unknown as never,
      mockDiffCalculator as unknown as never,
      mockProviderRegistry as unknown as never,
      { forceStatefulRecreation, ...(pinCcApi ? { pinCcApi } : {}), ...(recreateTargets ? { recreateTargets } : {}) },
      region
    );
  }

  function provisionOf(engine: InstanceType<typeof DeployEngine>) {
    return (
      logicalId: string,
      change: ResourceChange,
      stateResources: Record<string, unknown>,
      stackName: string,
      template: CloudFormationTemplate
    ) =>
      provisionResource(
        engine,
        logicalId,
        change,
        stateResources as unknown as Record<string, never>,
        stackName,
        template
      );
  }

  function stateResources(
    resourceType: string = TYPE,
    physicalId = 'arn:aws:sns:us-east-1:1:t'
  ): Record<string, StateRecord> {
    return {
      [LOGICAL_ID]: {
        physicalId,
        resourceType,
        properties: RECORDED_PROPS,
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
      } as unknown as StateRecord,
    };
  }

  async function runUpdate(
    engine: InstanceType<typeof DeployEngine>,
    stackName: string,
    resourceType: string = TYPE,
    physicalId?: string
  ): Promise<Record<string, StateRecord>> {
    const change: ResourceChange = {
      logicalId: LOGICAL_ID,
      changeType: 'UPDATE',
      resourceType,
      currentProperties: RECORDED_PROPS,
      desiredProperties: DESIRED_PROPS,
      propertyChanges: [
        {
          path: 'DisplayName',
          oldValue: 'recorded-value',
          newValue: 'desired-value',
          requiresReplacement: false,
        },
      ],
    } as unknown as ResourceChange;
    const state = stateResources(resourceType, physicalId);
    await provisionOf(engine)(LOGICAL_ID, change, state, stackName, {
      Resources: { [LOGICAL_ID]: { Type: resourceType, Properties: DESIRED_PROPS } },
    });
    return state;
  }

  /**
   * The UPDATE dispatch, which is the LAST routing call of the two this path
   * makes. The first is the progress LABEL (`deriveLabelRouting`), and since
   * #2719 it carries the same `previousProperties`, so a content-based
   * selector picks the wrong one — the first draft of this file did, and its
   * two negative cases read the label's explicit `forceCcApi: false` instead
   * of the dispatch's absent key. The ORDER is asserted below rather than
   * assumed, so a change in the sequence fails where the selector is defined.
   */
  function updateCall(): Record<string, unknown> {
    const calls = getProviderFor.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(calls.length, 'expected the label call then the update dispatch').toBe(2);
    return calls[1]!;
  }

  it('makes exactly two routing calls: the label, then the dispatch', async () => {
    // The premise every case below rests on. Asserted rather than assumed:
    // both calls now carry `previousProperties`, so nothing about their
    // CONTENT separates them and a content-based selector silently reads the
    // wrong one. `forceCcApi` is the tell — `deriveLabelRouting` takes it as a
    // defaulted parameter and so always sets the key, while the dispatch
    // spreads it only when the pin matches.
    await runUpdate(makeEngine(), STACK);
    const shapes = getProviderFor.mock.calls.map((c) =>
      Object.keys(c[0] as object)
        .sort()
        .join(',')
    );
    expect(shapes).toEqual([
      'forceCcApi,previousProperties,properties,provisionedBy,resourceType',
      'previousProperties,properties,provisionedBy,resourceType',
    ]);
  });

  it('passes the RECORDED property bag, not the differ\'s current side', async () => {
    await runUpdate(makeEngine(), STACK);
    // Identity, not deep equality: `change.currentProperties` holds an equal
    // object here, so `toEqual` would pass against the wrong source. The state
    // record's bag is the one that survives a template-side removal.
    expect(updateCall()['previousProperties']).toBe(RECORDED_PROPS);
  });

  it('passes the desired bag as `properties`', async () => {
    await runUpdate(makeEngine(), STACK);
    expect(updateCall()['properties']).toEqual(DESIRED_PROPS);
  });

  it('sets forceCcApi when --pin-cc-api names this resource IN THIS STACK', async () => {
    await runUpdate(makeEngine({ stackName: STACK, logicalIds: new Set([LOGICAL_ID]) }), STACK);
    expect(updateCall()['forceCcApi']).toBe(true);
  });

  it('does NOT set forceCcApi for a nested CHILD stack sharing the logical id', async () => {
    // The scope check is the whole reason `pinCcApi` carries a `stackName`:
    // `NestedStackProvider.runChildDeploy` spreads the parent's options into
    // every child engine, so an unscoped Set would pin a same-named resource in
    // a stack the user never named. Measured before this case existed: removing
    // the scope left every unit test green.
    await runUpdate(
      makeEngine({ stackName: STACK, logicalIds: new Set([LOGICAL_ID]) }),
      CHILD_STACK
    );
    expect(updateCall()['forceCcApi']).toBeUndefined();
  });

  it('the LABEL call sees the pin too, so the tag matches the dispatch', async () => {
    // The label and the dispatch resolve the pin through one private helper.
    // They did not always: with separate copies, neutering the LABEL's left
    // every test green, and the visible symptom would be the `[CC API]` tag
    // vanishing from a resource still going through Cloud Control.
    await runUpdate(makeEngine({ stackName: STACK, logicalIds: new Set([LOGICAL_ID]) }), STACK);
    const labelCall = getProviderFor.mock.calls[0]![0] as Record<string, unknown>;
    expect(labelCall['forceCcApi']).toBe(true);
  });

  it('the LABEL call is unpinned for a child stack sharing the logical id', async () => {
    await runUpdate(
      makeEngine({ stackName: STACK, logicalIds: new Set([LOGICAL_ID]) }),
      CHILD_STACK
    );
    const labelCall = getProviderFor.mock.calls[0]![0] as Record<string, unknown>;
    expect(labelCall['forceCcApi']).toBe(false);
  });

  it('announces an sdk-coverage flip with the coverage reason and the pin remedy', async () => {
    getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
    await runUpdate(makeEngine(), STACK);
    const line = infoLines.find((l) => l.includes('SDK provider'));
    expect(line, `no flip line in ${JSON.stringify(infoLines)}`).toBeDefined();
    expect(line).toContain('returning to the SDK provider');
    expect(line).toContain('covers every property');
    expect(line).toContain(`--pin-cc-api ${LOGICAL_ID}`);
  });

  describe('a type whose Cloud Control id differs from the SDK form (go-to-k/cdkd#5654)', () => {
    const ECS = 'AWS::ECS::Service';
    const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
    const CC_ID = `${ARN}|my-cluster`;
    beforeEach(() => {
      // ECSProvider.update echoes the id it was handed, as the real one does.
      (provider.update as ReturnType<typeof vi.fn>).mockImplementation(
        (_l: string, physicalId: string) => Promise.resolve({ physicalId, wasReplaced: false })
      );
    });

    it('a flip updates by, and persists, the SDK form with provisionedBy sdk', async () => {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
      const state = await runUpdate(makeEngine(), STACK, ECS, CC_ID);
      expect((provider.update as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe(ARN);
      expect(state[LOGICAL_ID]!.physicalId).toBe(ARN);
      expect(state[LOGICAL_ID]!.provisionedBy).toBe('sdk');
      const line = infoLines.find((l) => l.includes('SDK provider'));
      expect(line).toContain("takes the SDK provider's form");
      expect(line).not.toContain('The physical id is preserved');
    });

    it('a route staying on Cloud Control keeps the recorded composite id', async () => {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'cc-api' as const });
      const state = await runUpdate(makeEngine(), STACK, ECS, CC_ID);
      expect((provider.update as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe(CC_ID);
      expect(state[LOGICAL_ID]!.physicalId).toBe(CC_ID);
      expect(state[LOGICAL_ID]!.provisionedBy).toBe('cc-api');
    });

    it('a flip of an id the normalizer refuses fails before any AWS call, record untouched', async () => {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
      // The reverse `<clusterArn>|<serviceName>` order is not what Cloud Control records.
      const reversed = 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster|my-service';
      let state: Record<string, StateRecord> | undefined;
      const failure = await (async () => {
          state = stateResources(ECS, reversed);
          await provisionOf(makeEngine())(
            LOGICAL_ID,
            {
              logicalId: LOGICAL_ID,
              changeType: 'UPDATE',
              resourceType: ECS,
              currentProperties: RECORDED_PROPS,
              desiredProperties: DESIRED_PROPS,
              propertyChanges: [
                { path: 'DisplayName', oldValue: 'a', newValue: 'b', requiresReplacement: false },
              ],
            } as unknown as ResourceChange,
            state,
            STACK,
            { Resources: { [LOGICAL_ID]: { Type: ECS, Properties: DESIRED_PROPS } } }
          );
      })().then(
        () => undefined,
        (error: unknown) => error
      );
      // The engine wraps a resource failure; the reason is its cause.
      const cause = (failure as { cause?: unknown } | undefined)?.cause;
      expect(String((cause as Error | undefined)?.message)).toMatch(
        /MyTopic \(AWS::ECS::Service\) cannot move from Cloud Control to its SDK provider[\s\S]*--pin-cc-api MyTopic/
      );
      expect(provider.update).not.toHaveBeenCalled();
      expect(state![LOGICAL_ID]!.physicalId).toBe(reversed);
      expect(state![LOGICAL_ID]!.provisionedBy).toBe('cc-api');
    });

    const unsupported = () =>
      Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' });
    const failureOf = async (resourceType: string, physicalId: string): Promise<unknown> =>
      runUpdate(makeEngine(undefined, undefined, 'us-east-1', true), STACK, resourceType, physicalId).then(
        () => undefined,
        (error: unknown) => error
      );
    const causeText = (failure: unknown): string => {
      const texts: string[] = [];
      for (let e = failure as { message?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
        texts.push(String(e.message));
      }
      return texts.join(' | ');
    };

    it('a flip that rewrote the id refuses the update-not-supported replacement', async () => {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
      (provider.update as ReturnType<typeof vi.fn>).mockRejectedValue(unsupported());
      const failure = await failureOf(ECS, CC_ID);
      expect(causeText(failure)).toMatch(
        /MyTopic \(AWS::ECS::Service\) needs a replacement for this change[\s\S]*--pin-cc-api MyTopic/
      );
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('a parity flip is not refused the replacement', async () => {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
      (provider.update as ReturnType<typeof vi.fn>).mockRejectedValue(unsupported());
      const failure = await failureOf(TYPE, 'arn:aws:sns:us-east-1:1:t');
      expect(causeText(failure)).not.toContain('needs a replacement for this change');
      expect(provider.create).toHaveBeenCalled();
    });

    it('wires --pin-cc-api into the engine reads that route a record as its own baseline', () => {
      const engine = makeEngine({ stackName: STACK, logicalIds: new Set([LOGICAL_ID]) });
      expect(engine.noEchoDeps().pinnedToCcApi?.(STACK, LOGICAL_ID)).toBe(true);
      expect(engine.noEchoDeps().pinnedToCcApi?.(CHILD_STACK, LOGICAL_ID)).toBe(false);
      const healerDeps = (
        engine.rebaseline({}) as unknown as {
          deps: { pinnedToCcApi?: (s: string, l: string) => boolean };
        }
      ).deps;
      expect(healerDeps.pinnedToCcApi?.(STACK, LOGICAL_ID)).toBe(true);
      expect(healerDeps.pinnedToCcApi?.(STACK, 'Other')).toBe(false);
    });

    it('a parity type keeps its id across the flip', async () => {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
      const state = await runUpdate(makeEngine(), STACK, TYPE, 'arn:aws:sns:us-east-1:1:t');
      expect((provider.update as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe(
        'arn:aws:sns:us-east-1:1:t'
      );
      expect(state[LOGICAL_ID]!.physicalId).toBe('arn:aws:sns:us-east-1:1:t');
    });

    /**
     * go-to-k/cdkd#6490: a normalizer reading the record. The flip hands it
     * the RECORDED bag (which names the live resource), never the desired one,
     * and the engine's stack region.
     */
    async function flipWith(
      engine: InstanceType<typeof DeployEngine>,
      resourceType: string,
      physicalId: string,
      recorded: Record<string, unknown>,
      desired: Record<string, unknown>
    ): Promise<Record<string, StateRecord>> {
      getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
      const state = {
        [LOGICAL_ID]: {
          physicalId,
          resourceType,
          properties: recorded,
          attributes: {},
          dependencies: [],
          provisionedBy: 'cc-api',
        } as unknown as StateRecord,
      };
      await provisionOf(engine)(
        LOGICAL_ID,
        {
          logicalId: LOGICAL_ID,
          changeType: 'UPDATE',
          resourceType,
          currentProperties: recorded,
          desiredProperties: desired,
          propertyChanges: [{ path: 'Description', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
        } as unknown as ResourceChange,
        state,
        STACK,
        { Resources: { [LOGICAL_ID]: { Type: resourceType, Properties: desired } } }
      );
      return state;
    }

    it("a CodeCommit flip addresses the repository by the RECORD's RepositoryName, not the desired one", async () => {
      const id = 'b4019a38-d7a8-4176-96f0-f53991fd3c5a';
      const state = await flipWith(
        makeEngine(),
        'AWS::CodeCommit::Repository',
        id,
        { RepositoryName: 'recorded-repo', RepositoryDescription: 'a' },
        { RepositoryName: 'desired-repo', RepositoryDescription: 'b' }
      );
      expect((provider.update as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe('recorded-repo');
      expect(state[LOGICAL_ID]!.physicalId).toBe('recorded-repo');
      expect(state[LOGICAL_ID]!.provisionedBy).toBe('sdk');
      // The provider's holder check reads the recorded RepositoryId: a record
      // lacking it gets the Cloud Control id, which IS that id.
      const context = (provider.update as ReturnType<typeof vi.fn>).mock.calls[0]!.find(
        (arg: unknown) => typeof arg === 'object' && arg !== null && 'recordedAttributes' in arg
      ) as { recordedAttributes?: Record<string, unknown> } | undefined;
      expect(context?.recordedAttributes).toMatchObject({ RepositoryId: id });
    });

    it("a WAFv2 flip builds the ARN in the engine's stack region and the caller's account", async () => {
      const id = '20803c2a-0b8f-4df4-a600-11eda6efc69b';
      const arn = `arn:aws:wafv2:eu-west-1:123456789012:regional/webacl/my-acl/${id}`;
      const state = await flipWith(
        makeEngine(undefined, undefined, 'eu-west-1'),
        'AWS::WAFv2::WebACL',
        `my-acl|${id}|REGIONAL`,
        { Name: 'my-acl', Scope: 'REGIONAL', Description: 'a' },
        { Name: 'my-acl', Scope: 'REGIONAL', Description: 'b' }
      );
      expect((provider.update as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe(arn);
      expect(state[LOGICAL_ID]!.physicalId).toBe(arn);
    });

    it("a WAFv2 flip takes the partition from the engine's stack region", async () => {
      const id = '20803c2a-0b8f-4df4-a600-11eda6efc69b';
      await flipWith(
        makeEngine(undefined, undefined, 'us-gov-west-1'),
        'AWS::WAFv2::WebACL',
        `my-acl|${id}|REGIONAL`,
        { Scope: 'REGIONAL', Description: 'a' },
        { Scope: 'REGIONAL', Description: 'b' }
      );
      expect((provider.update as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toBe(
        `arn:aws-us-gov:wafv2:us-gov-west-1:123456789012:regional/webacl/my-acl/${id}`
      );
    });

    it("a WAFv2 flip whose RECORDED Name disagrees with its id fails before the update, record untouched", async () => {
      const id = '20803c2a-0b8f-4df4-a600-11eda6efc69b';
      let state: Record<string, StateRecord> | undefined;
      const failure = await flipWith(
        makeEngine(),
        'AWS::WAFv2::WebACL',
        `my-acl|${id}|REGIONAL`,
        // The desired Name matches the id; only the recorded one is checked.
        { Name: 'other-acl', Scope: 'REGIONAL', Description: 'a' },
        { Name: 'my-acl', Scope: 'REGIONAL', Description: 'b' }
      ).then(
        (s) => {
          state = s;
          return undefined;
        },
        (error: unknown) => error
      );
      expect(state).toBeUndefined();
      expect(String((failure as { cause?: Error } | undefined)?.cause?.message)).toMatch(
        /MyTopic \(AWS::WAFv2::WebACL\) cannot move from Cloud Control[\s\S]*--pin-cc-api MyTopic/
      );
      expect(provider.update).not.toHaveBeenCalled();
    });
  });

  it('announces a cc-broken flip WITHOUT offering a pin that mode ignores', async () => {
    // The wording is per mode because the flips happen for opposite reasons and
    // only one is declinable. Telling a `'cc-broken'` user to pass a flag that
    // `wouldReturnToSdkProvider` ignores is the same defect class as the silent
    // typo this lane closed — a remedy that does nothing.
    const ccBroken = (() => {
      for (const [t, e] of STICKY_CC_MIGRATION_EXEMPT) if (e.mode === 'cc-broken') return t;
      throw new Error('no cc-broken member');
    })();
    getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' as const, sdkMigration: true });
    await runUpdate(makeEngine(), STACK, ccBroken);
    const line = infoLines.find((l) => l.includes('SDK provider'));
    expect(line, `no flip line in ${JSON.stringify(infoLines)}`).toBeDefined();
    expect(line).toContain('Cloud Control cannot manage this type');
    expect(line).not.toContain('--pin-cc-api');
    expect(line).not.toContain('covers every property');
  });

  it('the pin does NOT colour the label on a property-driven REPLACEMENT', async () => {
    // A replacement mints a NEW physical resource, so `replaceDecision` routes
    // it by the ordinary matrix — no `provisionedBy`, so the sticky rule the
    // pin suppresses never applies. The dispatch is right; a label that applied
    // the pin anyway printed `[CC API]` over a dispatch heading for the SDK
    // provider. Found by a fix-delta review after the pin wiring landed.
    const change: ResourceChange = {
      logicalId: LOGICAL_ID,
      changeType: 'UPDATE',
      resourceType: TYPE,
      currentProperties: { TopicName: 'old' },
      desiredProperties: { TopicName: 'new' },
      propertyChanges: [
        { path: 'TopicName', oldValue: 'old', newValue: 'new', requiresReplacement: true },
      ],
    } as unknown as ResourceChange;
    const engine = makeEngine({ stackName: STACK, logicalIds: new Set([LOGICAL_ID]) }, undefined, 'us-east-1', true);
    await provisionOf(engine)(LOGICAL_ID, change, stateResources(), STACK, {
      Resources: { [LOGICAL_ID]: { Type: TYPE, Properties: { TopicName: 'new' } } },
    }).catch(() => undefined);
    // The label must MIRROR `replaceDecision`. That call passes NO
    // `provisionedBy` (the sticky rule the pin suppresses never applies to a
    // new physical resource) and, since #3713, the RECORD's bag as
    // `previousProperties` — the baseline an unrecognized key is compared
    // against, which is not a sticky input: with no `provisionedBy`, rule 2 is
    // never consulted. Asserting only `forceCcApi` was not enough: a first fix
    // dropped the pin and left `provisionedBy` in, so rule 2 still returned
    // `cc-api` for any non-exempt record and the label kept printing
    // `[CC API]` over an SDK dispatch.
    const calls = getProviderFor.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const labelCall = calls[0]!;
    // The replacement's create decision: it carries properties, the old
    // delete does not, and the label is the only one setting `forceCcApi`.
    const replaceCall = calls.find((c) => 'properties' in c && !('forceCcApi' in c));
    expect(replaceCall, JSON.stringify(calls)).toBeDefined();
    expect(labelCall['forceCcApi']).toBe(false);
    expect(labelCall['provisionedBy']).toBeUndefined();
    expect(replaceCall!['provisionedBy']).toBeUndefined();
    // Identity: the state record's bag at both sites, not the differ's side.
    expect(replaceCall!['previousProperties']).toBe(RECORDED_PROPS);
    expect(labelCall['previousProperties']).toBe(replaceCall!['previousProperties']);
  });

  it('the label mirrors the dispatch for a --recreate-via-sdk-provider target', async () => {
    // The third instance of one class, and the one no test could see: the
    // label asked `changeType === 'UPDATE' && some(requiresReplacement)` while
    // the dispatch asks `propertyDrivenReplacement || recreateFlagged`. For a
    // recreate target whose property change does NOT itself force a
    // replacement, the label took the non-replacement path and routed from the
    // state record — printing `[CC API]` for a `cc-api` record while the
    // dispatch created through the SDK provider.
    await runUpdate(
      makeEngine(undefined, {
        stackName: STACK,
        viaCcApi: new Set<string>(),
        viaSdkProvider: new Set([LOGICAL_ID]),
      }),
      STACK
    );
    const calls = getProviderFor.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const labelCall = calls[0]!;
    expect(labelCall['provisionedBy']).toBe('sdk');
    expect(labelCall['forceCcApi']).toBe(false);
    // The dispatch is `replaceDecision`: the same hint and the record's bag as
    // the unrecognized-property baseline (#3713). The label passes both.
    const replaceCall = calls.find(
      (c, i) => i > 0 && 'properties' in c && c['provisionedBy'] === 'sdk'
    );
    expect(replaceCall, JSON.stringify(calls)).toBeDefined();
    expect(replaceCall!['previousProperties']).toBe(RECORDED_PROPS);
    expect(labelCall['previousProperties']).toBe(replaceCall!['previousProperties']);
  });

  it('the label mirrors the dispatch for a --recreate-via-cc-api target', async () => {
    await runUpdate(
      makeEngine(undefined, {
        stackName: STACK,
        viaCcApi: new Set([LOGICAL_ID]),
        viaSdkProvider: new Set<string>(),
      }),
      STACK
    );
    const calls = getProviderFor.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const labelCall = calls[0]!;
    expect(labelCall['provisionedBy']).toBe('cc-api');
    expect(labelCall['forceCcApi']).toBe(true);
    // The dispatch is `replaceDecision`: the same hint and the record's bag as
    // the unrecognized-property baseline (#3713). The label passes both.
    const replaceCall = calls.find(
      (c, i) => i > 0 && 'properties' in c && c['provisionedBy'] === 'cc-api'
    );
    expect(replaceCall, JSON.stringify(calls)).toBeDefined();
    expect(replaceCall!['previousProperties']).toBe(RECORDED_PROPS);
    expect(labelCall['previousProperties']).toBe(replaceCall!['previousProperties']);
  });

  it('a recreate target in a CHILD stack does not steer the parent label', async () => {
    // Same scope rule as the pin: `recreateTargets` travels with the stack it
    // was validated against, and the label must honour that or it re-creates
    // the very leak the scoping exists to close, in the display layer.
    await runUpdate(
      makeEngine(undefined, {
        stackName: STACK,
        viaCcApi: new Set([LOGICAL_ID]),
        viaSdkProvider: new Set<string>(),
      }),
      CHILD_STACK
    );
    const labelCall = getProviderFor.mock.calls[0]![0] as Record<string, unknown>;
    expect(labelCall['provisionedBy']).toBe('cc-api');
    expect(labelCall['previousProperties']).toBe(RECORDED_PROPS);
    expect(labelCall['forceCcApi']).toBe(false);
  });

  it('renders Replacing, not Updating, for a --recreate-via-* target', async () => {
    // The verb and the tag are built from ONE `needsReplacement`. This is the
    // site the class was short by after round four: the tag learned the flag
    // half, the verb did not, so this exact input rendered
    // `Updating X (T) [CC API]` over a destroy + recreate.
    await runUpdate(
      makeEngine(undefined, {
        stackName: STACK,
        viaCcApi: new Set([LOGICAL_ID]),
        viaSdkProvider: new Set<string>(),
      }),
      STACK
    );
    expect(taskLabels[0], `labels: ${JSON.stringify(taskLabels)}`).toContain('Replacing');
    expect(taskLabels[0]).not.toContain('Updating');
  });

  it('still renders Updating for an ordinary in-place update', async () => {
    // The other polarity: a fix that made everything `Replacing` would satisfy
    // the case above while lying about every normal deploy.
    await runUpdate(makeEngine(), STACK);
    expect(taskLabels[0], `labels: ${JSON.stringify(taskLabels)}`).toContain('Updating');
  });

  it('says nothing when the decision is not a flip', async () => {
    await runUpdate(makeEngine(), STACK);
    expect(infoLines.filter((l) => l.includes('SDK provider'))).toEqual([]);
  });

  it('does NOT set forceCcApi for an unpinned resource in the pinned stack', async () => {
    // The other polarity: a scope check that never matches would "pass" the
    // case above by breaking the flag outright.
    await runUpdate(makeEngine({ stackName: STACK, logicalIds: new Set(['SomethingElse']) }), STACK);
    expect(updateCall()['forceCcApi']).toBeUndefined();
  });
});

/**
 * The #3729 relabel (`update.ts` ~1610-1645): a create-only change the
 * INITIAL label counted as a replacement, but which `update.ts` lowers once
 * AWS's readback confirms the fresh NoEcho value is already there, is
 * re-labelled `Updating` through `renderer.updateTaskLabel` -- never
 * `addTask`, which already ran with the (wrong) `Replacing` verb. That
 * downgrade's routing tag goes through
 * `peekRoutingForLabel(this.providerRegistry, this.options, ...)` with
 * `needsReplacement: false` (`update/finish.ts`), and `this.options.pinCcApi`
 * is the ONLY input left that can still color it `cc-api`.
 *
 * The real diff ALSO flags this exact shape (a create-only property fed by a
 * `NoEcho` parameter) as a replacement, but tags it `inPlacePropagated`/
 * `noEchoPromoted` doing so -- `isReplacementCeiling` then excludes it from
 * `provisionResource`'s OWN initial choice (`provision.ts` ~90-95), so the
 * label there is ALREADY `Updating` and this downgrade never fires driven
 * through a full `deploy()`. Reaching it needs a `propertyChanges` entry
 * that `provisionResource` counts (no ceiling flag, so its initial label IS
 * `Replacing`) while `update.ts`'s OWN create-only-by-schema + readback path
 * still lowers it -- precisely what a direct `provisionResource` call, like
 * every other case in this file, can set up by hand.
 */
describe('the #3729 relabel colors its downgraded [CC API] tag through the pin', () => {
  const TOPIC_TYPE = 'AWS::SNS::Topic';
  const TOPIC_NAME = 'pinned-topic-noecho';
  const TOPIC_ARN = `arn:aws:sns:us-east-1:123456789012:${TOPIC_NAME}`;

  let pinProvider: ResourceProvider;
  let pinGetProviderFor: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    taskLabels.length = 0;
    updateLabelCalls.length = 0;
    clearCreateOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    pinProvider = {
      create: vi.fn().mockResolvedValue({ physicalId: TOPIC_ARN, attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: TOPIC_ARN }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      // AWS already holds the fresh NoEcho value: the readback the downgrade
      // depends on.
      readCurrentState: vi.fn().mockResolvedValue({ TopicName: TOPIC_NAME, DisplayName: 'd1' }),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
    // The ONLY thing allowed to steer this toward 'cc-api': `forceCcApi` in
    // the args, which is exactly what `isPinnedToCcApi` contributes. A
    // registry that answered `cc-api` unconditionally would make the pin's
    // wiring invisible to the assertion below.
    pinGetProviderFor = vi.fn((args: { forceCcApi?: boolean }) => ({
      provider: pinProvider,
      provisionedBy: args.forceCcApi === true ? ('cc-api' as const) : ('sdk' as const),
    }));
  });

  function makePinEngine(pinCcApi?: {
    stackName: string;
    logicalIds: ReadonlySet<string>;
  }): DeployEngine {
    return new DeployEngine(
      { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag') } as unknown as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
        hasChanges: vi.fn().mockReturnValue(false),
        filterByType: vi.fn().mockReturnValue([]),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(pinProvider),
        getProviderFor: pinGetProviderFor,
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { ...(pinCcApi ? { pinCcApi } : {}) },
      'us-east-1'
    );
  }

  /** Same shape as the file's own `provisionOf`, scoped to this block. */
  function provisionOfPinned(engine: InstanceType<typeof DeployEngine>) {
    return (
      logicalId: string,
      change: ResourceChange,
      stateResources: Record<string, unknown>,
      stackName: string,
      template?: CloudFormationTemplate,
      parameterValues?: Record<string, unknown>
    ) =>
      provisionResource(
        engine,
        logicalId,
        change,
        stateResources as unknown as Record<string, never>,
        stackName,
        template,
        parameterValues
      );
  }

  it('shows [CC API] on the downgraded label for a resource pinned via --pin-cc-api', async () => {
    const engine = makePinEngine({ stackName: STACK, logicalIds: new Set(['Topic']) });
    const change: ResourceChange = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TOPIC_TYPE,
      currentProperties: { TopicName: '***', DisplayName: 'd1' },
      desiredProperties: { TopicName: { Ref: 'TopicName' }, DisplayName: 'd2' },
      propertyChanges: [
        { path: 'DisplayName', oldValue: 'd1', newValue: 'd2', requiresReplacement: false },
        // Deliberately NOT ceiling-flagged (no `inPlacePropagated` /
        // `noEchoPromoted`), unlike the real diff's own promotion of this
        // exact shape: `update.ts`'s OWN readback must be what decides this,
        // the same as the real #3729 path, or the case proves nothing about
        // the downgrade branch.
        { path: 'TopicName', oldValue: '***', newValue: { Ref: 'TopicName' }, requiresReplacement: true },
      ],
    } as unknown as ResourceChange;
    const stateResources: Record<string, StateRecord> = {
      Topic: {
        physicalId: TOPIC_ARN,
        resourceType: TOPIC_TYPE,
        properties: { TopicName: '***', DisplayName: 'd1' },
        attributes: {},
        dependencies: [],
        noEchoLeaves: [['TopicName']],
      } as unknown as StateRecord,
    };
    const template: CloudFormationTemplate = {
      Parameters: { TopicName: { Type: 'String', NoEcho: true, Default: TOPIC_NAME } },
      Resources: {
        Topic: {
          Type: TOPIC_TYPE,
          Properties: { TopicName: { Ref: 'TopicName' }, DisplayName: 'd2' },
        },
      },
    } as unknown as CloudFormationTemplate;

    await provisionOfPinned(engine)('Topic', change, stateResources, STACK, template, {
      TopicName: TOPIC_NAME,
    });

    // Premise: there was something to downgrade FROM, or the assertion below
    // is vacuous.
    expect(taskLabels[0], `labels: ${JSON.stringify(taskLabels)}`).toContain('Replacing Topic');
    // Premise: the downgrade actually fired (an in-place update, never a
    // replacement).
    expect(pinProvider.create).not.toHaveBeenCalled();
    expect(pinProvider.update).toHaveBeenCalled();
    const downgraded = updateLabelCalls.filter(([id]) => id === 'Topic');
    expect(downgraded.length, JSON.stringify(updateLabelCalls)).toBeGreaterThan(0);
    const lastLabel = downgraded[downgraded.length - 1]![1];
    expect(lastLabel).toContain('Updating Topic');
    expect(lastLabel).toContain('[CC API]');
  });
});
