import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { recordResolvedPair } from '../../../src/deployment/secret-redaction.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

/**
 * go-to-k/cdkd#7441: a deploy moves a property from a plain value to a
 * `{{resolve:secretsmanager:...}}` reference, the update succeeds, a later
 * resource fails, and the automatic rollback puts the plain value back in AWS.
 * The record the rollback restored is the PREVIOUS generation; persisting it
 * positioned against THIS deploy's template spelled the new reference into it,
 * so state claimed the secret was applied and the next deploy was NO_CHANGE.
 */
const EXPR = '{{resolve:secretsmanager:hunt/apikey:SecretString:k::}}';
const SECRET = 'S3cretValueFromSecretsManager';
const OLD = 'hunt-key-v2';
// Below the value scan's needle floor: only the position pass can write it.
const PIN_EXPR = '{{resolve:secretsmanager:hunt/pin:SecretString:pin::}}';
const PIN = 'q7';

function resolveWithSecrets(
  value: unknown,
  ctx: { recordedSecretValues?: Map<string, string> }
): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const [expr, plain] of [
      [EXPR, SECRET],
      [PIN_EXPR, PIN],
    ] as const) {
      if (!out.includes(expr)) continue;
      ctx.recordedSecretValues?.set(plain, expr);
      if (ctx.recordedSecretValues) recordResolvedPair(ctx.recordedSecretValues, expr, plain);
      out = out.split(expr).join(plain);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => resolveWithSecrets(v, ctx));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveWithSecrets(v, ctx);
    }
    return out;
  }
  return value;
}

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi
      .fn()
      .mockImplementation((props: unknown, ctx: { recordedSecretValues?: Map<string, string> }) =>
        Promise.resolve(resolveWithSecrets(props, ctx ?? {}))
      ),
    resolveDynamicReferences: vi
      .fn()
      .mockImplementation((leaf: string, ctx: { recordedSecretValues?: Map<string, string> }) =>
        Promise.resolve(resolveWithSecrets(leaf, ctx ?? {}))
      ),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));
vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>()),
  resolveDynamicReferences: vi.fn(
    (resolver: { resolveDynamicReferences: (...args: unknown[]) => unknown }, ...rest: unknown[]) =>
      resolver.resolveDynamicReferences(...rest)
  ),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

describe('DeployEngine - a record the automatic rollback restored keeps its own generation (issue #7441)', () => {
  const stackName = 'rollback-restored-generation-stack';
  const TYPE = 'AWS::SSM::Parameter';

  let mockProvider: Record<string, ReturnType<typeof vi.fn>>;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockProvider = {
      create: vi.fn().mockRejectedValue(new Error('AWS rejected the CREATE')),
      update: vi.fn().mockResolvedValue({ physicalId: 'param-phys', wasReplaced: false }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Param'], ['Bad']]),
      // `Bad` depends on `Param`, so it is dispatched only after `Param`'s
      // update completed and was journaled.
      getDirectDependencies: vi
        .fn()
        .mockImplementation((_dag: unknown, id: string) => (id === 'Bad' ? ['Param'] : [])),
    };
    mockDiffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    mockProviderRegistry = {
      hasProvider: vi.fn().mockReturnValue(true),
      getProvider: vi.fn().mockReturnValue(mockProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      getAllowedUnsupportedProperties: vi.fn().mockReturnValue(new Set<string>()),
    };
    mockStateBackend = {
      listStacks: vi.fn().mockResolvedValue([]),
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}) {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, ...options },
      'us-east-1'
    );
  }

  function priorState(previous: Record<string, unknown>): StackState {
    return {
      version: 9,
      region: 'us-east-1',
      stackName,
      resources: {
        Param: { physicalId: 'param-phys', resourceType: TYPE, properties: previous },
      },
      outputs: {},
      lastModified: 1,
    };
  }

  async function deployIntoReference(
    previous: Record<string, unknown>,
    desired: Record<string, unknown>,
    seedState = true
  ) {
    if (seedState) {
      mockStateBackend.getState!.mockResolvedValue({ state: priorState(previous), etag: 'etag-1' });
    }
    const template: CloudFormationTemplate = {
      Resources: {
        Param: { Type: TYPE, Properties: desired },
        Bad: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'bad' } },
      },
    };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Param',
          {
            logicalId: 'Param',
            changeType: 'UPDATE',
            resourceType: TYPE,
            desiredProperties: desired,
            currentProperties: previous,
          },
        ],
        [
          'Bad',
          {
            logicalId: 'Bad',
            changeType: 'CREATE',
            resourceType: 'AWS::SQS::Queue',
            desiredProperties: { QueueName: 'bad' },
          },
        ],
      ])
    );
    await makeEngine()
      .deploy(stackName, template)
      .catch(() => undefined);
    return mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
  }

  it('a plain value the rollback put back is persisted as that value, not as the new reference', async () => {
    const saved = await deployIntoReference(
      { Name: '/hunt/p', Type: 'String', Value: OLD },
      { Name: '/hunt/p', Type: 'String', Value: EXPR }
    );

    // AWS got the secret forward, then the previous value back.
    expect(mockProvider.update).toHaveBeenCalledTimes(2);
    expect((mockProvider.update!.mock.calls[0]![3] as Record<string, unknown>)['Value']).toBe(SECRET);
    expect((mockProvider.update!.mock.calls[1]![3] as Record<string, unknown>)['Value']).toBe(OLD);
    // State says what AWS holds: the previous value.
    expect(saved.resources['Param']!.properties['Value']).toBe(OLD);
    expect(JSON.stringify(saved)).not.toContain(SECRET);
  });

  it('a value embedding the secret that the rollback put back keeps its previous spelling', async () => {
    const saved = await deployIntoReference(
      { Name: '/hunt/p', Type: 'String', Value: `key=${OLD}` },
      { Name: '/hunt/p', Type: 'String', Value: { 'Fn::Join': ['', ['key=', EXPR]] } }
    );

    expect(mockProvider.update).toHaveBeenCalledTimes(2);
    expect(saved.resources['Param']!.properties['Value']).toBe(`key=${OLD}`);
    expect(JSON.stringify(saved)).not.toContain(SECRET);
  });

  it('an update into the reference that FAILED keeps the previous value in state, rollback or not', async () => {
    for (const noRollback of [false, true]) {
      mockProvider.update!.mockReset();
      mockProvider.update!.mockRejectedValue(new Error('AWS rejected the UPDATE'));
      mockStateBackend.saveState!.mockClear();
      mockStateBackend.getState!.mockResolvedValue({
        state: priorState({ Name: '/hunt/p', Type: 'String', Value: OLD }),
        etag: 'etag-1',
      });
      mockDagBuilder.getExecutionLevels!.mockReturnValue([['Param']]);
      const desired = { Name: '/hunt/p', Type: 'String', Value: EXPR };
      mockDiffCalculator.calculateDiff!.mockResolvedValue(
        new Map<string, ResourceChange>([
          [
            'Param',
            {
              logicalId: 'Param',
              changeType: 'UPDATE',
              resourceType: TYPE,
              desiredProperties: desired,
              currentProperties: { Name: '/hunt/p', Type: 'String', Value: OLD },
            },
          ],
        ])
      );

      await makeEngine({ noRollback })
        .deploy(stackName, { Resources: { Param: { Type: TYPE, Properties: desired } } })
        .catch(() => undefined);

      expect(mockProvider.update, `noRollback=${noRollback}`).toHaveBeenCalled();
      const saved = mockStateBackend.saveState!.mock.calls.at(-1)?.[2] as StackState | undefined;
      expect(saved, `noRollback=${noRollback}`).toBeDefined();
      expect(saved!.resources['Param']!.properties['Value'], `noRollback=${noRollback}`).toBe(OLD);
      expect(JSON.stringify(saved)).not.toContain(SECRET);
    }
  });

  it('a revert that FAILED leaves the forward record, still positioned: a sub-floor secret in its provider bag is written as its token', async () => {
    // The forward update returns `effectiveProperties` holding the resolved
    // value (a provider re-reading AWS); the rollback's revert then fails, so
    // the record stays the forward one, marked as this deploy's write. Only
    // the position pass can write a 2-character secret as its token.
    mockProvider.update!
      .mockResolvedValueOnce({
        physicalId: 'param-phys',
        wasReplaced: false,
        effectiveProperties: { Name: '/hunt/p', Type: 'String', Value: `port:${PIN}` },
      })
      .mockRejectedValue(new Error('AWS rejected the revert'));

    const saved = await deployIntoReference(
      { Name: '/hunt/p', Type: 'String', Value: 'port:00' },
      { Name: '/hunt/p', Type: 'String', Value: `port:${PIN_EXPR}` }
    );

    expect(mockProvider.update).toHaveBeenCalledTimes(2);
    expect(saved.resources['Param']!.properties['Value']).toBe(`port:${PIN_EXPR}`);
  });

  it('the readback of a record left at the previous generation keeps its own value too', async () => {
    // `observedProperties` is the drift baseline: a reference there resolves
    // to the secret against a live previous value (phantom drift, and a
    // `drift --revert` pushing the value the rollback took back).
    for (const failUpdate of [false, true]) {
      mockProvider.update!.mockReset();
      if (failUpdate) mockProvider.update!.mockRejectedValue(new Error('AWS rejected the UPDATE'));
      else mockProvider.update!.mockResolvedValue({ physicalId: 'param-phys', wasReplaced: false });
      mockStateBackend.saveState!.mockClear();
      const previous = { Name: '/hunt/p', Type: 'String', Value: OLD };
      const state = priorState(previous);
      state.resources['Param']!.observedProperties = { ...previous };
      mockStateBackend.getState!.mockResolvedValue({ state, etag: 'etag-1' });

      const saved = await deployIntoReference(previous, { ...previous, Value: EXPR }, false);

      const record = saved.resources['Param']!;
      expect(record.properties['Value'], `failUpdate=${failUpdate}`).toBe(OLD);
      expect(record.observedProperties?.['Value'], `failUpdate=${failUpdate}`).toBe(OLD);
      expect(JSON.stringify(saved)).not.toContain(SECRET);
    }
  });

  it('a template literal equal to a secret value stays as written on a record left at the previous generation', async () => {
    // go-to-k/cdkd#6303 / #7037: a plain template literal coinciding with a
    // secret's text is kept, never rewritten into the secret's reference (an
    // RDS `Engine: postgres` beside the generated username `postgres`). That
    // holds on the failure and rollback saves too.
    const literals = { Description: `doc-${SECRET}`, Tier: SECRET };
    for (const failUpdate of [false, true]) {
      mockProvider.update!.mockReset();
      if (failUpdate) mockProvider.update!.mockRejectedValue(new Error('AWS rejected the UPDATE'));
      else mockProvider.update!.mockResolvedValue({ physicalId: 'param-phys', wasReplaced: false });
      mockStateBackend.saveState!.mockClear();

      const saved = await deployIntoReference(
        { Name: '/hunt/p', Type: 'String', Value: OLD, ...literals },
        { Name: '/hunt/p', Type: 'String', Value: EXPR, ...literals }
      );

      const props = saved.resources['Param']!.properties;
      expect(props['Value'], `failUpdate=${failUpdate}`).toBe(OLD);
      expect(props['Description'], `failUpdate=${failUpdate}`).toBe(`doc-${SECRET}`);
      expect(props['Tier'], `failUpdate=${failUpdate}`).toBe(SECRET);
    }
  });

  it('a record of a replayed id whose bag THIS deploy wrote is still positioned (a revert that failed)', async () => {
    // The forward record stays when its revert fails; its bag is this deploy's
    // resolution of the template, so a whole-token leaf takes the reference
    // even where its plaintext is no needle of the map.
    const engine = makeEngine();
    engine.secretsRun.perResourceTemplateProps.set('Param', { Value: EXPR });
    engine.secretsRun.perResourceResolvedType.set('Param', TYPE);
    engine.secretsRun.perResourceSecrets.set('Param', new Map<string, string>());
    engine.secretsRun.previousGenerationIds.add('Param');
    const state = priorState({});
    state.resources['Param']!.properties = markWrittenFromDeployedTemplate({
      Value: 'resolved-elsewhere',
    });

    const persisted = engine.redactStateForPersist(state);

    expect(persisted.resources['Param']!.properties['Value']).toBe(EXPR);
  });

  it('a kept orphan this deploy did not write keeps its own value', async () => {
    const engine = makeEngine();
    engine.secretsRun.perResourceTemplateProps.set('Param', {
      Name: '/hunt/p',
      Type: 'String',
      Value: EXPR,
    });
    engine.secretsRun.perResourceResolvedType.set('Param', TYPE);
    const secrets = new Map<string, string>([[SECRET, EXPR]]);
    recordResolvedPair(secrets, EXPR, SECRET);
    engine.secretsRun.perResourceSecrets.set('Param', secrets);
    const state: StackState = {
      ...priorState({ Name: '/hunt/p', Type: 'String', Value: SECRET }),
      orphans: [
        {
          logicalId: 'Param',
          orphanedAt: 1,
          state: {
            physicalId: 'param-kept',
            resourceType: TYPE,
            properties: { Name: '/hunt/p-kept', Type: 'String', Value: OLD },
          },
        },
      ],
    };

    const persisted = engine.redactStateForPersist(state);

    expect(persisted.orphans?.[0]?.state.properties['Value']).toBe(OLD);
    expect(JSON.stringify(persisted)).not.toContain(SECRET);
  });

  it('a superseded OLD copy keeps its own value; the live record of the same id is still positioned', async () => {
    // The replaced old copy is the previous generation whatever this deploy
    // resolved for its logical id; a rollback taking it back restores it.
    const engine = makeEngine();
    const desired = { Name: '/hunt/p', Type: 'String', Value: EXPR };
    engine.secretsRun.perResourceTemplateProps.set('Param', desired);
    engine.secretsRun.perResourceResolvedType.set('Param', TYPE);
    const secrets = new Map<string, string>([[SECRET, EXPR]]);
    recordResolvedPair(secrets, EXPR, SECRET);
    engine.secretsRun.perResourceSecrets.set('Param', secrets);
    const state: StackState = {
      ...priorState({ Name: '/hunt/p', Type: 'String', Value: SECRET }),
      supersededResources: [
        {
          logicalId: 'Param',
          supersededAt: 1,
          state: {
            physicalId: 'param-old',
            resourceType: TYPE,
            properties: { Name: '/hunt/p-old', Type: 'String', Value: OLD },
          },
        },
      ],
    };

    const persisted = engine.redactStateForPersist(state);

    expect(persisted.supersededResources?.[0]?.state.properties['Value']).toBe(OLD);
    // The live record still takes the reference by position.
    expect(persisted.resources['Param']!.properties['Value']).toBe(EXPR);
    expect(JSON.stringify(persisted)).not.toContain(SECRET);
  });

  it('a successful update into the reference still persists the reference, never the plaintext', async () => {
    mockStateBackend.getState!.mockResolvedValue({
      state: priorState({ Name: '/hunt/p', Type: 'String', Value: OLD }),
      etag: 'etag-1',
    });
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['Param']]);
    const desired = { Name: '/hunt/p', Type: 'String', Value: EXPR };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Param',
          {
            logicalId: 'Param',
            changeType: 'UPDATE',
            resourceType: TYPE,
            desiredProperties: desired,
            currentProperties: { Name: '/hunt/p', Type: 'String', Value: OLD },
          },
        ],
      ])
    );

    await makeEngine().deploy(stackName, { Resources: { Param: { Type: TYPE, Properties: desired } } });

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Param']!.properties['Value']).toBe(EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET);
  });
});
