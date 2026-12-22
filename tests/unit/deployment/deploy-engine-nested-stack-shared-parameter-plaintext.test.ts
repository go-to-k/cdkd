import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  inheritNestedStackParameterAssociations,
  recordNestedStackParameterExpressions,
  recordResolvedPair,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { getCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-function-resolver.js';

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

const SECRET_ID = 'prod/db/cred';
/**
 * Two spellings of one reference (empty stage = AWSCURRENT); neither may be a substring of the
 * other.
 */
const EXPR_A = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:handoff::}}`;
const EXPR_B = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:handoff:AWSCURRENT:}}`;
const SHARED = 'sh4red-h4ndoff-pl4intext-2291';

const PARAM_A = 'SecretStageA';
const PARAM_B = 'SecretStageB';

/**
 * Must reference PARAM_A, whose expression loses the plaintext-keyed collapse; PARAM_B would pass
 * either way.
 */
const SUB_TEMPLATE = `postgres://u:\${${PARAM_A}}@host`;

const seen = vi.hoisted(() => ({ conditions: [] as ResolverContext[] }));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async () => {
  const { MIN_NEEDLE_LENGTH } = await import('../../../src/deployment/secret-redaction.js');
  const SECRET_VALUES: Record<string, string> = {
    [`{{resolve:secretsmanager:${'prod/db/cred'}:SecretString:handoff::}}`]:
      'sh4red-h4ndoff-pl4intext-2291',
    [`{{resolve:secretsmanager:${'prod/db/cred'}:SecretString:handoff:AWSCURRENT:}}`]:
      'sh4red-h4ndoff-pl4intext-2291',
    [`{{resolve:secretsmanager:${'prod/db/cred'}:SecretString:pin::}}`]: 'q7',
  };

  const { inheritedParameterExpression, recordResolvedPair } = await import(
    '../../../src/deployment/secret-redaction.js'
  );

  const recordInherited = (name: string, value: unknown, ctx: ResolverContext): void => {
    const inherited = ctx.inheritedSecrets;
    const recorded = ctx.recordedSecretValues;
    if (!inherited || inherited.size === 0 || !recorded) return;
    const candidates: string[] =
      typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
    // Must stay in sync with the real `recordInheritedParameterSecrets`: the parameter's own
    // expression beats the map's survivor.
    for (const [plaintext, expression] of inherited) {
      const hit = candidates.some(
        (candidate) =>
          candidate === plaintext ||
          (plaintext.length >= MIN_NEEDLE_LENGTH && candidate.includes(plaintext))
      );
      if (hit) {
        const own = inheritedParameterExpression(inherited, name, plaintext);
        recorded.set(plaintext, typeof own === 'string' ? own : expression);
      }
    }
  };

  const resolveOne = (value: unknown, ctx: ResolverContext): unknown => {
    if (typeof value === 'string') {
      return value.replace(/\{\{resolve:[^}]*\}\}/g, (token) => {
        const plaintext = SECRET_VALUES[token];
        if (plaintext === undefined) return token;
        if (ctx.recordedSecretValues) {
          ctx.recordedSecretValues.set(plaintext, token);
          recordResolvedPair(ctx.recordedSecretValues, token, plaintext);
        }
        return plaintext;
      });
    }
    if (Array.isArray(value)) return value.map((v) => resolveOne(v, ctx));
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      if (typeof obj['Ref'] === 'string') {
        const name = obj['Ref'];
        const params = (ctx.parameters ?? {}) as Record<string, unknown>;
        if (!(name in params)) return obj;
        const resolved = params[name];
        recordInherited(name, resolved, ctx);
        return resolved;
      }
      if (typeof obj['Fn::Sub'] === 'string') {
        const params = (ctx.parameters ?? {}) as Record<string, unknown>;
        return obj['Fn::Sub'].replace(/\$\{([^}]+)\}/g, (whole, name: string) => {
          if (!(name in params)) return whole;
          const resolved = params[name];
          recordInherited(name, resolved, ctx);
          return String(resolved);
        });
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) out[k] = resolveOne(v, ctx);
      return out;
    }
    return value;
  };

  return {
    IntrinsicFunctionResolver: vi.fn(() => ({
      getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
      resetPhysicalIdFallbackCount: vi.fn(),
      resolve: vi
        .fn()
        .mockImplementation((value: unknown, ctx: ResolverContext) =>
          Promise.resolve(resolveOne(value, ctx ?? ({} as ResolverContext)))
        ),
      resolveParameters: vi
        .fn()
        .mockImplementation((_tpl: unknown, supplied?: Record<string, string>) => ({
          ...(supplied ?? {}),
        })),
      evaluateConditions: vi.fn().mockImplementation((ctx: ResolverContext) => {
        seen.conditions.push(ctx);
        return Promise.resolve({});
      }),
    })),
  };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

describe('DeployEngine — two child Parameters resolving to ONE plaintext (#2291)', () => {
  let mockProvider: Record<string, ReturnType<typeof vi.fn>>;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;
  let boundSecrets: RecordedSecretValues | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    seen.conditions.length = 0;
    boundSecrets = undefined;
    mockProvider = {
      create: vi.fn().mockImplementation(() => {
        boundSecrets = getCurrentResourceSecrets();
        return Promise.resolve({ physicalId: 'phys-1' });
      }),
      update: vi.fn(),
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
      getExecutionLevels: vi.fn().mockReturnValue([['Child']]),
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
      getProvider: vi.fn().mockReturnValue(mockProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    mockStateBackend = {
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    };
  });

  function makeEngine(options: Record<string, unknown>): DeployEngine {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, ...options } as never,
      'us-east-1'
    );
  }

  const NESTED_PROPS = {
    TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
    Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B },
  };
  const parentTemplate: CloudFormationTemplate = {
    Resources: { Child: { Type: 'AWS::CloudFormation::Stack', Properties: NESTED_PROPS } },
  };

  function primeParentCreate(): void {
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Child',
          {
            logicalId: 'Child',
            changeType: 'CREATE',
            resourceType: 'AWS::CloudFormation::Stack',
            desiredProperties: NESTED_PROPS,
          },
        ],
      ])
    );
  }

  it('records a per-PARAMETER association on the bag the nested-stack provider is handed', async () => {
    primeParentCreate();
    await makeEngine({}).deploy('Parent', parentTemplate);

    expect(boundSecrets).toBeDefined();
    expect(boundSecrets!.size).toBe(1);
    expect(boundSecrets!.get(SHARED)).toBe(EXPR_B);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    const savedParams = (saved.resources['Child']!.properties['Parameters'] ?? {}) as Record<
      string,
      unknown
    >;
    expect(savedParams[PARAM_A]).toBe(EXPR_A);
    expect(savedParams[PARAM_B]).toBe(EXPR_B);

    const childBag: RecordedSecretValues = new Map(boundSecrets!);
    inheritNestedStackParameterAssociations(childBag, boundSecrets!);
    const persisted = redactSecretsForState(
      { Value: SHARED, Description: SHARED },
      childBag,
      { Value: { Ref: PARAM_A }, Description: { Ref: PARAM_B } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(EXPR_A);
    expect(persisted['Description']).toBe(EXPR_B);
  });

  it('records the same per-PARAMETER association from the UPDATE call site (#2291)', async () => {
    mockStateBackend.getState!.mockResolvedValue({
      state: {
        version: 9,
        stackName: 'Parent',
        region: 'us-east-1',
        resources: {
          Child: {
            physicalId: 'phys-1',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: {
              TemplateURL: 'https://s3.amazonaws.com/bucket/old.json',
              Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B },
            },
          },
        },
        outputs: {},
        lastModified: 1,
      } as unknown as StackState,
      etag: 'e',
    });
    mockProvider.update!.mockResolvedValue({ physicalId: 'phys-1' });
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Child',
          {
            logicalId: 'Child',
            changeType: 'UPDATE',
            resourceType: 'AWS::CloudFormation::Stack',
            desiredProperties: NESTED_PROPS,
            currentProperties: {
              TemplateURL: 'https://s3.amazonaws.com/bucket/old.json',
              Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B },
            },
          },
        ],
      ])
    );
    mockProvider.update!.mockImplementation(() => {
      boundSecrets = getCurrentResourceSecrets();
      return Promise.resolve({ physicalId: 'phys-1' });
    });

    await makeEngine({}).deploy('Parent', parentTemplate);

    expect(mockProvider.update!.mock.calls.length).toBe(1);
    expect(boundSecrets).toBeDefined();
    expect(boundSecrets!.size).toBe(1);

    const childBag: RecordedSecretValues = new Map(boundSecrets!);
    inheritNestedStackParameterAssociations(childBag, boundSecrets!);
    const persisted = redactSecretsForState(
      { Value: SHARED, Description: SHARED },
      childBag,
      { Value: { Ref: PARAM_A }, Description: { Ref: PARAM_B } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(EXPR_A);
    expect(persisted['Description']).toBe(EXPR_B);
  });

  const PIN_EXPR = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:pin::}}`;
  const FRAMED_EXPR = `port:${PIN_EXPR}`;
  const FRAMED = 'port:q7';
  const PIN_PROPS = {
    TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
    Parameters: { Pin: FRAMED_EXPR },
  };
  const pinTemplate: CloudFormationTemplate = {
    Resources: { Child: { Type: 'AWS::CloudFormation::Stack', Properties: PIN_PROPS } },
  };

  function childPinLeaf(bound: RecordedSecretValues): unknown {
    const childBag: RecordedSecretValues = new Map(bound);
    inheritNestedStackParameterAssociations(childBag, bound);
    const persisted = redactSecretsForState({ Value: FRAMED }, childBag, {
      Value: { Ref: 'Pin' },
    }) as Record<string, unknown>;
    return persisted['Value'];
  }

  it('records a sub-floor LITERAL frame as a WHOLE-VALUE entry on the bag the provider is handed, from the CREATE site (#2745)', async () => {
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Child',
          {
            logicalId: 'Child',
            changeType: 'CREATE',
            resourceType: 'AWS::CloudFormation::Stack',
            desiredProperties: PIN_PROPS,
          },
        ],
      ])
    );

    await makeEngine({}).deploy('Parent', pinTemplate);

    const created = mockProvider.create!.mock.calls[0]![2] as { Parameters: Record<string, unknown> };
    expect(created.Parameters['Pin']).toBe(FRAMED);
    expect(boundSecrets).toBeDefined();
    expect(boundSecrets!.get('q7')).toBe(PIN_EXPR);
    expect(boundSecrets!.get(FRAMED)).toBe(FRAMED_EXPR);
    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    const savedParams = saved.resources['Child']!.properties['Parameters'] as Record<string, unknown>;
    expect(savedParams['Pin']).toBe(FRAMED_EXPR);
    expect(JSON.stringify(saved)).not.toContain(FRAMED);
    expect(childPinLeaf(boundSecrets!)).toBe(FRAMED_EXPR);
  });

  it('records the same carry from the UPDATE site (#2745)', async () => {
    mockStateBackend.getState!.mockResolvedValue({
      state: {
        version: 9,
        stackName: 'Parent',
        region: 'us-east-1',
        resources: {
          Child: {
            physicalId: 'phys-1',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: {
              TemplateURL: 'https://s3.amazonaws.com/bucket/old.json',
              Parameters: { Pin: FRAMED_EXPR },
            },
          },
        },
        outputs: {},
        lastModified: 1,
      } as unknown as StackState,
      etag: 'e',
    });
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Child',
          {
            logicalId: 'Child',
            changeType: 'UPDATE',
            resourceType: 'AWS::CloudFormation::Stack',
            desiredProperties: PIN_PROPS,
            currentProperties: {
              TemplateURL: 'https://s3.amazonaws.com/bucket/old.json',
              Parameters: { Pin: FRAMED_EXPR },
            },
          },
        ],
      ])
    );
    mockProvider.update!.mockImplementation(() => {
      boundSecrets = getCurrentResourceSecrets();
      return Promise.resolve({ physicalId: 'phys-1' });
    });

    await makeEngine({}).deploy('Parent', pinTemplate);

    expect(mockProvider.update!.mock.calls.length).toBe(1);
    expect(boundSecrets).toBeDefined();
    expect(boundSecrets!.get(FRAMED)).toBe(FRAMED_EXPR);
    expect(childPinLeaf(boundSecrets!)).toBe(FRAMED_EXPR);
  });

  it('records nothing for a row that is not a nested stack', async () => {
    const props = { Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B } };
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Child',
          {
            logicalId: 'Child',
            changeType: 'CREATE',
            resourceType: 'AWS::SageMaker::Pipeline',
            desiredProperties: props,
          },
        ],
      ])
    );
    await makeEngine({}).deploy('Parent', {
      Resources: { Child: { Type: 'AWS::SageMaker::Pipeline', Properties: props } },
    });

    const childBag: RecordedSecretValues = new Map(boundSecrets!);
    inheritNestedStackParameterAssociations(childBag, boundSecrets!);
    const persisted = redactSecretsForState(
      { Value: SHARED, Description: SHARED },
      childBag,
      { Value: { Ref: PARAM_A }, Description: { Ref: PARAM_B } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(EXPR_B);
    expect(persisted['Description']).toBe(EXPR_B);
  });

  function inheritedFromParent(): RecordedSecretValues {
    const parent: RecordedSecretValues = new Map([[SHARED, EXPR_B]]);
    recordResolvedPair(parent, EXPR_A, SHARED);
    recordResolvedPair(parent, EXPR_B, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SHARED, [PARAM_B]: SHARED } },
      NESTED_PROPS
    );
    return parent;
  }

  const childTemplate: CloudFormationTemplate = {
    Parameters: { [PARAM_A]: { Type: 'String' }, [PARAM_B]: { Type: 'String' } },
    Resources: {
      // Both leaves must be in ONE resource: two resources get separate secret bags and pass even
      // with the collapse.
      ChildRes: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Type: 'String', Value: { Ref: PARAM_A }, Description: { Ref: PARAM_B } },
      },
      // Kept in its own resource so its secret bag holds one pair and the result is deterministic.
      ChildSubRes: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Type: 'String', Value: { 'Fn::Sub': SUB_TEMPLATE } },
      },
    },
  };

  function makeChildEngine(inherited?: RecordedSecretValues): DeployEngine {
    return makeEngine({
      parameters: { [PARAM_A]: SHARED, [PARAM_B]: SHARED },
      ...(inherited && { inheritedSecrets: inherited }),
      parentStackInfo: { parentStack: 'Parent', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
    });
  }

  function primeChildCreate(): void {
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['ChildRes', 'ChildSubRes']]);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'ChildRes',
          {
            logicalId: 'ChildRes',
            changeType: 'CREATE',
            resourceType: 'AWS::SSM::Parameter',
            desiredProperties: childTemplate.Resources!['ChildRes']!.Properties!,
          },
        ],
        [
          'ChildSubRes',
          {
            logicalId: 'ChildSubRes',
            changeType: 'CREATE',
            resourceType: 'AWS::SSM::Parameter',
            desiredProperties: childTemplate.Resources!['ChildSubRes']!.Properties!,
          },
        ],
      ])
    );
  }

  it('persists each child leaf on ITS OWN expression while AWS gets the plaintext', async () => {
    primeChildCreate();
    await makeChildEngine(inheritedFromParent()).deploy('Parent~Child', childTemplate);

    // Look up by logical id: the two creates run concurrently.
    const createdProps = mockProvider.create!.mock.calls.find((c) => c[0] === 'ChildRes')![2] as Record<
      string,
      unknown
    >;
    expect(createdProps['Value']).toBe(SHARED);
    expect(createdProps['Description']).toBe(SHARED);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    const props = saved.resources['ChildRes']!.properties;
    expect(props['Value']).toBe(EXPR_A);
    expect(props['Description']).toBe(EXPR_B);
    expect(JSON.stringify(saved)).not.toContain(SHARED);
  });

  it('keeps an EMBEDDED leaf and the DIFF side on the SAME expression (#2291 round 2)', async () => {
    primeChildCreate();
    await makeChildEngine(inheritedFromParent()).deploy('Parent~Child', childTemplate);

    const expectedEmbedded = `postgres://u:${EXPR_A}@host`;

    const createdByLogicalId = new Map(
      mockProvider.create!.mock.calls.map((call) => [
        call[0] as string,
        call[2] as Record<string, unknown>,
      ])
    );
    expect(createdByLogicalId.get('ChildSubRes')!['Value']).toBe(
      `postgres://u:${SHARED}@host`
    );

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['ChildSubRes']!.properties['Value']).toBe(expectedEmbedded);
    expect(JSON.stringify(saved)).not.toContain(SHARED);

    const diffResolveFn = mockDiffCalculator.calculateDiff!.mock.calls.at(-1)![2] as (
      v: unknown
    ) => Promise<unknown>;
    await expect(diffResolveFn({ 'Fn::Sub': SUB_TEMPLATE })).resolves.toBe(expectedEmbedded);
  });

  it('collapses onto the survivor when the parent recorded no association (the pre-fix answer)', async () => {
    primeChildCreate();
    await makeChildEngine(new Map([[SHARED, EXPR_B]])).deploy('Parent~Child', childTemplate);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    const props = saved.resources['ChildRes']!.properties;
    expect(props['Value']).toBe(EXPR_B);
    expect(props['Description']).toBe(EXPR_B);
  });

  it('binds the DIFF pass to the SAME per-parameter expressions, so the child reports no spurious UPDATE', async () => {
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['ChildRes']]);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(new Map<string, ResourceChange>());
    mockDiffCalculator.hasChanges!.mockReturnValue(false);
    mockStateBackend.getState!.mockResolvedValue({
      state: {
        version: 9,
        stackName: 'Parent~Child',
        region: 'us-east-1',
        resources: {
          ChildRes: {
            physicalId: 'phys-1',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Type: 'String', Value: EXPR_A, Description: EXPR_B },
          },
        },
        outputs: {},
        lastModified: 1,
      } as unknown as StackState,
      etag: 'e',
    });

    await makeChildEngine(inheritedFromParent()).deploy('Parent~Child', childTemplate);

    const diffResolveFn = mockDiffCalculator.calculateDiff!.mock.calls.at(-1)![2] as (
      v: unknown
    ) => Promise<unknown>;
    await expect(diffResolveFn({ Ref: PARAM_A })).resolves.toBe(EXPR_A);
    await expect(diffResolveFn({ Ref: PARAM_B })).resolves.toBe(EXPR_B);

    expect(seen.conditions).not.toHaveLength(0);
    const conditionParams = seen.conditions.at(-1)!.parameters as Record<string, unknown>;
    expect(conditionParams[PARAM_A]).toBe(SHARED);
    expect(conditionParams[PARAM_B]).toBe(SHARED);
  });

  it('leaves a non-secret parameter alone on the diff side', async () => {
    mockDagBuilder.getExecutionLevels!.mockReturnValue([['ChildRes']]);
    mockDiffCalculator.calculateDiff!.mockResolvedValue(new Map<string, ResourceChange>());
    mockDiffCalculator.hasChanges!.mockReturnValue(false);
    mockStateBackend.getState!.mockResolvedValue({
      state: {
        version: 9,
        stackName: 'Parent~Child',
        region: 'us-east-1',
        resources: {},
        outputs: {},
        lastModified: 1,
      } as unknown as StackState,
      etag: 'e',
    });

    const engine = makeEngine({
      parameters: { [PARAM_A]: SHARED, [PARAM_B]: 'ordinary-public-config' },
      inheritedSecrets: inheritedFromParent(),
    });
    await engine.deploy('Parent~Child', childTemplate);

    const diffResolveFn = mockDiffCalculator.calculateDiff!.mock.calls.at(-1)![2] as (
      v: unknown
    ) => Promise<unknown>;
    await expect(diffResolveFn({ Ref: PARAM_A })).resolves.toBe(EXPR_A);
    await expect(diffResolveFn({ Ref: PARAM_B })).resolves.toBe('ordinary-public-config');
  });
});
