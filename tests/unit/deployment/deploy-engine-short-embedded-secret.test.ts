import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { recordResolvedPair, scrubResourceRecord } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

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
 * The plaintext is 2 characters on purpose: below the value scan's needle floor, so no needle is
 * built from it.
 */
const PIN_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:pin}}';
const PIN_EXPR_STAGED = '{{resolve:secretsmanager:prod/db:SecretString:pin:AWSCURRENT}}';
const PIN = 'q7';
const SECRET_BY_EXPRESSION: Record<string, string> = {
  [PIN_EXPR]: PIN,
  [PIN_EXPR_STAGED]: PIN,
};
const PORT_LITERAL_SOURCE = `port:${PIN_EXPR}`;
const PORT_LITERAL_PLAINTEXT = `port:${PIN}`;

let resolverRefuses = false;

function resolveWithSecrets(
  value: unknown,
  ctx: { recordedSecretValues?: Map<string, string> }
): unknown {
  if (resolverRefuses) throw new Error('resolver refused');
  if (typeof value === 'string') {
    const whole = SECRET_BY_EXPRESSION[value];
    if (whole !== undefined) {
      ctx.recordedSecretValues?.set(whole, value);
      if (ctx.recordedSecretValues) recordResolvedPair(ctx.recordedSecretValues, value, whole);
      return whole;
    }
    let out = value;
    for (const expr of Object.keys(SECRET_BY_EXPRESSION)) {
      if (!out.includes(expr)) continue;
      const pt = SECRET_BY_EXPRESSION[expr]!;
      ctx.recordedSecretValues?.set(pt, expr);
      if (ctx.recordedSecretValues) recordResolvedPair(ctx.recordedSecretValues, expr, pt);
      out = out.split(expr).join(pt);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => resolveWithSecrets(v, ctx));
  if (value && typeof value === 'object') {
    if (Object.hasOwn(value as Record<string, unknown>, 'Fn::GetAtt')) {
      throw new Error('cannot resolve Fn::GetAtt for a resource not in state');
    }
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

describe('DeployEngine - an embedded 1-3 character secret persists as its token on the bags this pass produced (issue #2516)', () => {
  const stackName = 'short-embedded-secret-stack';
  const RESOURCE_TYPE = 'AWS::Lambda::Function';

  // Literal leaf first, whole-value sibling last: the collapsed map keeps the STAGED spelling, so
  // writing the survivor is detectable.
  const DESIRED = {
    Environment: {
      Variables: {
        PORT_LITERAL: PORT_LITERAL_SOURCE,
        PIN_WHOLE: PIN_EXPR_STAGED,
      },
    },
    Handler: 'index.handler',
  };
  const REDACTED = {
    Environment: {
      Variables: {
        PORT_LITERAL: PORT_LITERAL_SOURCE,
        PIN_WHOLE: PIN_EXPR_STAGED,
      },
    },
    Handler: 'index.handler',
  };
  const REDACTED_AS_LIVE = {
    Environment: {
      Variables: {
        PORT_LITERAL: PORT_LITERAL_PLAINTEXT,
        PIN_WHOLE: PIN,
      },
    },
    Handler: 'index.handler',
  };
  const template: CloudFormationTemplate = {
    Resources: { Fn: { Type: RESOURCE_TYPE, Properties: DESIRED } },
    Outputs: {
      PortOut: { Value: PORT_LITERAL_SOURCE },
    },
  };

  let mockProvider: Record<string, ReturnType<typeof vi.fn>>;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    resolverRefuses = false;
    mockProvider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'fn-phys', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn-phys', wasReplaced: false }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi
        .fn()
        .mockImplementation((_p: string, _l: string, _t: string, props: unknown) =>
          Promise.resolve(structuredClone(props))
        ),
    };
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Fn']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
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
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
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

  function changeMap(
    changeType: 'CREATE' | 'UPDATE',
    currentProperties?: Record<string, unknown>
  ): Map<string, ResourceChange> {
    return new Map<string, ResourceChange>([
      [
        'Fn',
        {
          logicalId: 'Fn',
          changeType,
          resourceType: RESOURCE_TYPE,
          desiredProperties: DESIRED,
          ...(currentProperties && { currentProperties }),
        },
      ],
    ]);
  }

  function priorState(properties: Record<string, unknown>): StackState {
    return {
      version: 9,
      region: 'us-east-1',
      stackName,
      resources: {
        Fn: {
          physicalId: 'fn-phys',
          resourceType: RESOURCE_TYPE,
          properties,
          observedProperties: structuredClone(properties),
        },
      },
      outputs: { PortOut: PORT_LITERAL_PLAINTEXT },
      lastModified: 1,
    };
  }

  function savedState(): StackState {
    return mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
  }

  function envOf(bag: Record<string, unknown> | undefined): Record<string, unknown> {
    return (bag?.['Environment'] as Record<string, Record<string, unknown>>)['Variables']!;
  }

  it('CREATE: the record properties, the readback of the same resource AND the outputs bag all hold the token', async () => {
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('CREATE'));

    await makeEngine().deploy(stackName, template);

    const createdProps = mockProvider.create!.mock.calls[0]![2] as Record<string, unknown>;
    expect(envOf(createdProps)['PORT_LITERAL']).toBe(PORT_LITERAL_PLAINTEXT);

    const record = savedState().resources['Fn']!;
    expect(record.properties).toEqual(REDACTED);
    expect(envOf(record.observedProperties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(envOf(record.observedProperties)['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
    expect(savedState().outputs['PortOut']).toBe(PORT_LITERAL_SOURCE);
    expect(JSON.stringify(savedState())).not.toContain(PORT_LITERAL_PLAINTEXT);
    expect(JSON.stringify(savedState())).not.toContain(`"${PIN}"`);
  });

  it('the rollback journal\'s completed-op `properties` is the same marked object, so the journal holds the token too', async () => {
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['Fn'], ['Bad']]);
    // `Bad` must depend on `Fn`, or the failure can reach the catch before `Fn`'s completion is
    // journaled.
    mockDagBuilder.getDirectDependencies!.mockImplementation((_dag: unknown, id: string) =>
      id === 'Bad' ? ['Fn'] : []
    );
    mockProvider.create!.mockImplementation((logicalId: string) =>
      logicalId === 'Bad'
        ? Promise.reject(new Error('AWS rejected the CREATE'))
        : Promise.resolve({ physicalId: 'fn-phys', attributes: {} })
    );
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    const twoResources: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: RESOURCE_TYPE, Properties: DESIRED },
        Bad: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'bad' } },
      },
    };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        ...changeMap('CREATE'),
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

    await makeEngine({ noRollback: true })
      .deploy(stackName, twoResources)
      .catch(() => undefined);

    expect(mockStateBackend.appendRollbackJournalSegment).toHaveBeenCalled();
    const segment = mockStateBackend.appendRollbackJournalSegment!.mock.calls.at(-1)![2] as {
      operations?: Array<{ logicalId: string; properties?: Record<string, unknown> }>;
    };
    const completed = segment.operations!.find((op) => op.logicalId === 'Fn')!;
    expect(envOf(completed.properties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(JSON.stringify(segment)).not.toContain(PORT_LITERAL_PLAINTEXT);
    expect(mockStateBackend.saveState).toHaveBeenCalled();
    expect(envOf(savedState().resources['Fn']!.properties)['PORT_LITERAL']).toBe(
      PORT_LITERAL_SOURCE
    );
  });

  it('a completed UPDATE that left a key unsettled journals its template value redacted (go-to-k/cdkd#8726)', async () => {
    mockStateBackend.getState!.mockResolvedValue({
      state: priorState({ Handler: 'old.handler' }),
      etag: 'etag-1',
    });
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['Fn'], ['Bad']]);
    mockDagBuilder.getDirectDependencies!.mockImplementation((_dag: unknown, id: string) =>
      id === 'Bad' ? ['Fn'] : []
    );
    mockProvider.update!.mockResolvedValue({
      physicalId: 'fn-phys',
      wasReplaced: false,
      leftUnsettled: ['Environment'],
    });
    mockProvider.create!.mockRejectedValue(new Error('AWS rejected the CREATE'));
    const twoResources: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: RESOURCE_TYPE, Properties: DESIRED },
        Bad: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'bad' } },
      },
    };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        ...changeMap('UPDATE', { Handler: 'old.handler' }),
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

    await makeEngine({ noRollback: true })
      .deploy(stackName, twoResources)
      .catch(() => undefined);

    const segment = mockStateBackend.appendRollbackJournalSegment!.mock.calls.at(-1)![2] as {
      operations?: Array<{ logicalId: string; forwardUnsettledValues?: Record<string, unknown> }>;
    };
    const completed = segment.operations!.find((op) => op.logicalId === 'Fn')!;
    expect(Object.keys(completed.forwardUnsettledValues ?? {})).toEqual(['Environment']);
    expect(envOf(completed.forwardUnsettledValues)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(envOf(completed.forwardUnsettledValues)['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
    expect(JSON.stringify(segment)).not.toContain(PORT_LITERAL_PLAINTEXT);
    expect(JSON.stringify(segment)).not.toContain(JSON.stringify(PIN));
  });

  it('a FAILED op\'s journaled attemptedProperties is the resolver\'s own output and holds the token', async () => {
    mockProvider.create!.mockRejectedValue(new Error('AWS rejected the CREATE'));
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('CREATE'));

    await makeEngine({ noRollback: true })
      .deploy(stackName, template)
      .catch(() => undefined);

    expect(mockStateBackend.appendRollbackJournalSegment).toHaveBeenCalled();
    const segment = mockStateBackend.appendRollbackJournalSegment!.mock.calls.at(-1)![2] as {
      failedOperations?: Array<{ attemptedProperties?: Record<string, unknown> }>;
    };
    const attempted = segment.failedOperations![0]!.attemptedProperties!;
    expect(envOf(attempted)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(envOf(attempted)['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
    expect(JSON.stringify(segment)).not.toContain(PORT_LITERAL_PLAINTEXT);
  });

  it('a reused engine does not journal a PREVIOUS deploy\'s attempted bag as today\'s: attemptedResolvedProps is reset per deploy', async () => {
    mockProvider.create!.mockRejectedValue(new Error('AWS rejected the CREATE'));
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('CREATE'));
    const engine = makeEngine({ noRollback: true });

    await engine.deploy(stackName, template).catch(() => undefined);
    const first = mockStateBackend.appendRollbackJournalSegment!.mock.calls.at(-1)![2] as {
      failedOperations?: Array<{ attemptedProperties?: Record<string, unknown> }>;
    };
    expect(first.failedOperations![0]!.attemptedProperties).toBeDefined();

    resolverRefuses = true;
    await engine.deploy(stackName, template).catch(() => undefined);

    const second = mockStateBackend.appendRollbackJournalSegment!.mock.calls.at(-1)![2] as {
      failedOperations?: Array<{ attemptedProperties?: Record<string, unknown> }>;
    };
    expect(mockStateBackend.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
    expect(second.failedOperations![0]!.attemptedProperties).toBeUndefined();
  });

  it('the in-deploy automatic rollback re-persists the PREVIOUS generation record as stored — no mark reaches it', async () => {
    const previous = {
      Environment: {
        Variables: { PORT_LITERAL: PORT_LITERAL_PLAINTEXT, PIN_WHOLE: PIN_EXPR_STAGED },
      },
      Handler: 'old.handler',
    };
    mockStateBackend.getState!.mockResolvedValue({ state: priorState(previous), etag: 'etag-1' });
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['Fn'], ['Bad']]);
    // `Bad` must depend on `Fn`, or the failure can reach the catch before `Fn`'s completion is
    // journaled.
    mockDagBuilder.getDirectDependencies!.mockImplementation((_dag: unknown, id: string) =>
      id === 'Bad' ? ['Fn'] : []
    );
    mockProvider.create!.mockRejectedValue(new Error('AWS rejected the CREATE'));
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    const twoResources: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: RESOURCE_TYPE, Properties: DESIRED },
        Bad: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'bad' } },
      },
    };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        ...changeMap('UPDATE', previous),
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
      .deploy(stackName, twoResources)
      .catch(() => undefined);

    expect(mockProvider.update).toHaveBeenCalledTimes(2);
    const record = savedState().resources['Fn']!;
    expect(record.properties['Handler']).toBe('old.handler');
    expect(envOf(record.properties)['PORT_LITERAL']).toBe(PORT_LITERAL_PLAINTEXT);
    const segment = mockStateBackend.appendRollbackJournalSegment!.mock.calls[0]![2] as {
      operations?: Array<{ logicalId: string; properties?: Record<string, unknown> }>;
    };
    const completed = segment.operations!.find((op) => op.logicalId === 'Fn')!;
    expect(envOf(completed.properties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
  });

  it('the auto-refresh readback of a resource the re-check reduced to no-change is marked and walked with today\'s pair, and converges on the stored token', async () => {
    const state = priorState(REDACTED);
    delete state.resources['Fn']!.observedProperties;
    mockStateBackend.getState!.mockResolvedValue({ state, etag: 'etag-1' });
    mockProvider.readCurrentState!.mockResolvedValue(structuredClone(REDACTED_AS_LIVE));
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('UPDATE', REDACTED));

    await makeEngine().deploy(stackName, template);

    expect(mockProvider.update).not.toHaveBeenCalled();
    const record = savedState().resources['Fn']!;
    expect(envOf(record.observedProperties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(envOf(record.observedProperties)['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
    expect(JSON.stringify(savedState())).not.toContain(PORT_LITERAL_PLAINTEXT);
  });

  it('a provider-substituted effectiveProperties bag is leaf-certified: a leaf equal to today\'s rendering takes its token, a carried one keeps the scan\'s answer', async () => {
    mockProvider.create!.mockResolvedValue({
      physicalId: 'fn-phys',
      attributes: {},
      effectiveProperties: {
        Environment: {
          Variables: {
            PORT_LITERAL: PORT_LITERAL_PLAINTEXT,
            PIN_WHOLE: PIN,
            Carried: PORT_LITERAL_PLAINTEXT,
          },
        },
        Handler: 'index.handler',
      },
    });
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('CREATE'));

    await makeEngine().deploy(stackName, template);

    const env = envOf(savedState().resources['Fn']!.properties);
    expect(env['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(env['Carried']).toBe(PORT_LITERAL_PLAINTEXT);
    expect(env['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
  });

  it('a leaf-certified bag never claims a CARRIED value at a positioned path', async () => {
    mockProvider.create!.mockResolvedValue({
      physicalId: 'fn-phys',
      attributes: {},
      effectiveProperties: {
        Environment: { Variables: { PORT_LITERAL: 'port:y8', PIN_WHOLE: PIN } },
        Handler: 'index.handler',
      },
    });
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('CREATE'));

    await makeEngine().deploy(stackName, template);

    const env = envOf(savedState().resources['Fn']!.properties);
    expect(env['PORT_LITERAL']).toBe('port:y8');
  });

  it('a record the pass did NOT rewrite keeps its previous-generation plaintext when the deploy fails after resolution', async () => {
    const previous = {
      Environment: {
        Variables: { PORT_LITERAL: PORT_LITERAL_PLAINTEXT, PIN_WHOLE: PIN_EXPR_STAGED },
      },
      Handler: 'old.handler',
    };
    mockStateBackend.getState!.mockResolvedValue({ state: priorState(previous), etag: 'etag-1' });
    mockProvider.update!.mockRejectedValue(new Error('AWS rejected the UPDATE'));
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('UPDATE', previous));

    await expect(makeEngine({ noRollback: true }).deploy(stackName, template)).rejects.toThrow(
      'Failed to update resource Fn'
    );

    expect(mockStateBackend.saveState).toHaveBeenCalled();
    const record = savedState().resources['Fn']!;
    expect(envOf(record.properties)['PORT_LITERAL']).toBe(PORT_LITERAL_PLAINTEXT);
    expect(envOf(record.observedProperties)['PORT_LITERAL']).toBe(PORT_LITERAL_PLAINTEXT);
    expect(record.properties['Handler']).toBe('old.handler');
  });

  it('the no-change re-check compares a MARKED copy of the resolved bag, so a stored token is a no-op rather than a perpetual UPDATE', async () => {
    mockStateBackend.getState!.mockResolvedValue({ state: priorState(REDACTED), etag: 'etag-1' });
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('UPDATE', REDACTED));

    await makeEngine().deploy(stackName, template);

    expect(mockProvider.update).not.toHaveBeenCalled();
    expect(mockProvider.create).not.toHaveBeenCalled();
  });

  it('a provider handing the resolved bag back as effectiveProperties gets the leaf-certified claim', async () => {
    const previous = {
      Environment: {
        Variables: { PORT_LITERAL: PORT_LITERAL_SOURCE, PIN_WHOLE: PIN_EXPR_STAGED },
      },
      Handler: 'old.handler',
    };
    mockStateBackend.getState!.mockResolvedValue({ state: priorState(previous), etag: 'etag-1' });
    mockProvider.update!.mockImplementation(
      (_l: string, _p: string, _t: string, props: Record<string, unknown>) =>
        Promise.resolve({ physicalId: 'fn-phys', wasReplaced: false, effectiveProperties: props })
    );
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(changeMap('UPDATE', previous));

    await makeEngine().deploy(stackName, template);

    expect(mockProvider.update).toHaveBeenCalled();
    const env = envOf(savedState().resources['Fn']!.properties);
    expect(env['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(env['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
  });

  it('the drained readback is marked as a COPY, so the object a provider returned by identity is left unmarked', async () => {
    const aliased = {
      Environment: { Variables: { PORT_LITERAL: PORT_LITERAL_PLAINTEXT, PIN_WHOLE: PIN } },
      Handler: 'index.handler',
    };
    const state = priorState(REDACTED);
    state.resources['Fn']!.properties = aliased;
    delete state.resources['Fn']!.observedProperties;
    mockStateBackend.getState!.mockResolvedValue({ state, etag: 'etag-1' });
    mockProvider.readCurrentState!.mockImplementation(
      (_p: string, _l: string, _t: string, props: unknown) => Promise.resolve(props)
    );
    mockDiffCalculator.calculateDiff!.mockResolvedValue(new Map<string, ResourceChange>());
    mockDiffCalculator.hasChanges!.mockReturnValue(false);

    await makeEngine().deploy(stackName, template);

    expect(mockProvider.readCurrentState).toHaveBeenCalled();
    const passMap = new Map<string, string>([[PIN, PIN_EXPR]]);
    recordResolvedPair(passMap, PIN_EXPR, PIN);
    const walked = scrubResourceRecord({ properties: aliased }, passMap, {
      Environment: { Variables: { PORT_LITERAL: PORT_LITERAL_SOURCE, PIN_WHOLE: PIN_EXPR } },
    }).properties;
    expect(envOf(walked)['PORT_LITERAL']).toBe(PORT_LITERAL_PLAINTEXT);
  });

  it('an UNCHANGED resource auto-refresh walks an EMPTY secrets map, so no pair this pass never resolved reaches its readback', async () => {
    const previous = {
      Environment: { Variables: { PORT_LITERAL: 'port:ZZ', PIN_WHOLE: 'ZZ' } },
      Handler: 'index.handler',
    };
    const state = priorState(previous);
    delete state.resources['Fn']!.observedProperties;
    mockStateBackend.getState!.mockResolvedValue({ state, etag: 'etag-1' });
    // AWS keeps the record's values at its leaves so the refresh seeds nothing; today's plaintext
    // sits only in AWS-only members.
    mockProvider.readCurrentState!.mockResolvedValue({
      Environment: {
        Variables: { ...previous.Environment.Variables, LIVE_PORT: PORT_LITERAL_PLAINTEXT, LIVE_PIN: PIN },
      },
      Handler: 'index.handler',
    });
    mockDiffCalculator.calculateDiff!.mockResolvedValue(new Map<string, ResourceChange>());
    mockDiffCalculator.hasChanges!.mockReturnValue(false);

    await makeEngine().deploy(stackName, template);

    expect(mockProvider.update).not.toHaveBeenCalled();
    expect(mockProvider.readCurrentState).toHaveBeenCalled();
    const record = savedState().resources['Fn']!;
    expect(record.observedProperties).toBeDefined();
    expect(envOf(record.observedProperties)['LIVE_PORT']).toBe(PORT_LITERAL_PLAINTEXT);
    expect(envOf(record.observedProperties)['LIVE_PIN']).toBe(PIN);
    expect(JSON.stringify(record.observedProperties)).not.toContain(PIN_EXPR);
    expect(JSON.stringify(record.observedProperties)).not.toContain(PIN_EXPR_STAGED);
  });

  it('an in-place UPDATE whose untouched key AWS changed out of band seeds that key and still records the token (go-to-k/cdkd#8661)', async () => {
    const desired = { ...DESIRED, Handler: 'new.handler', MemorySize: 128 };
    const previous = { ...REDACTED, Handler: 'index.handler', MemorySize: 128 };
    const state = priorState(previous);
    mockStateBackend.getState!.mockResolvedValue({ state, etag: 'etag-1' });
    mockProvider.update!.mockResolvedValue({ physicalId: 'fn-phys', attributes: {} });
    mockProvider.readCurrentState!.mockResolvedValue({
      ...structuredClone(REDACTED_AS_LIVE),
      Handler: 'new.handler',
      MemorySize: 256,
    });
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Fn',
          {
            logicalId: 'Fn',
            changeType: 'UPDATE',
            resourceType: RESOURCE_TYPE,
            desiredProperties: desired,
            currentProperties: previous,
          },
        ],
      ])
    );

    await makeEngine().deploy(stackName, {
      Resources: { Fn: { Type: RESOURCE_TYPE, Properties: desired } },
    });

    expect(mockProvider.update).toHaveBeenCalled();
    const record = savedState().resources['Fn']!;
    expect(record.observedProperties?.['MemorySize'], 'the untouched key keeps the recorded value').toBe(128);
    expect(envOf(record.observedProperties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(JSON.stringify(record.observedProperties)).not.toContain(PORT_LITERAL_PLAINTEXT);
  });

  it('an engine-directed REPLACEMENT records the token: the re-create call site marks through the same helper', async () => {
    const previous = {
      Environment: { Variables: { PORT_LITERAL: 'port:ZZ', PIN_WHOLE: 'ZZ' } },
      Handler: 'old.handler',
    };
    mockStateBackend.getState!.mockResolvedValue({ state: priorState(previous), etag: 'etag-1' });
    mockProvider.create!.mockResolvedValue({ physicalId: 'fn-phys-2', attributes: {} });
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Fn',
          {
            logicalId: 'Fn',
            changeType: 'UPDATE',
            resourceType: RESOURCE_TYPE,
            desiredProperties: DESIRED,
            currentProperties: previous,
            propertyChanges: [
              {
                path: 'Handler',
                oldValue: 'old.handler',
                newValue: 'index.handler',
                requiresReplacement: true,
              },
            ],
          },
        ],
      ])
    );

    await makeEngine().deploy(stackName, template);

    expect(mockProvider.create).toHaveBeenCalled();
    expect(mockProvider.delete).toHaveBeenCalledWith(
      'Fn',
      'fn-phys',
      RESOURCE_TYPE,
      expect.objectContaining({ Handler: 'old.handler' }),
      expect.anything()
    );
    const record = savedState().resources['Fn']!;
    expect(record.physicalId).toBe('fn-phys-2');
    const env = envOf(record.properties);
    expect(env['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(env['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
    expect(JSON.stringify(savedState())).not.toContain(PORT_LITERAL_PLAINTEXT);
  });

  it('the record\'s bag is marked AFTER the route drops an SDK-unwired key, so the narrowed object is the marked one', async () => {
    const DROPPED = 'Body';
    const DROPPING_TYPE = 'AWS::ApiGatewayV2::Api';
    const desired = { ...DESIRED, [DROPPED]: { Some: 'value' } };
    mockProviderRegistry.getAllowedUnsupportedProperties!.mockReturnValue(
      new Set([`${DROPPING_TYPE}:${DROPPED}`])
    );
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Fn',
          {
            logicalId: 'Fn',
            changeType: 'CREATE',
            resourceType: DROPPING_TYPE,
            desiredProperties: desired,
          },
        ],
      ])
    );

    await makeEngine().deploy(stackName, {
      Resources: { Fn: { Type: DROPPING_TYPE, Properties: desired } },
    });

    const record = savedState().resources['Fn']!;
    expect(record.properties[DROPPED]).toBeUndefined();
    expect(envOf(record.properties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
    expect(envOf(record.properties)['PIN_WHOLE']).toBe(PIN_EXPR_STAGED);
  });

  it('a Cloud Control route keeps a property the SDK route would drop, and its effectiveProperties bag is leaf-certified', async () => {
    const DROPPED = 'Body';
    const DROPPING_TYPE = 'AWS::ApiGatewayV2::Api';
    mockProviderRegistry.getProviderFor!.mockReturnValue({
      provider: mockProvider,
      provisionedBy: 'cc-api',
    });
    mockProvider.create!.mockResolvedValue({
      physicalId: 'fn-phys',
      attributes: {},
      effectiveProperties: {
        ...REDACTED_AS_LIVE,
        [DROPPED]: { Some: 'value' },
      },
    });
    mockProvider.readCurrentState!.mockResolvedValue(undefined);
    const desired = { ...DESIRED, [DROPPED]: { Some: 'value' } };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Fn',
          {
            logicalId: 'Fn',
            changeType: 'CREATE',
            resourceType: DROPPING_TYPE,
            desiredProperties: desired,
          },
        ],
      ])
    );

    await makeEngine().deploy(stackName, {
      Resources: { Fn: { Type: DROPPING_TYPE, Properties: desired } },
    });

    const record = savedState().resources['Fn']!;
    expect(record.properties[DROPPED]).toEqual({ Some: 'value' });
    expect(envOf(record.properties)['PORT_LITERAL']).toBe(PORT_LITERAL_SOURCE);
  });
});
