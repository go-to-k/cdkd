import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  recordResolvedPair,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  TEMPLATE_DERIVED_RULES,
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

// Mocked because the create-only DescribeType prefetch reads the process-global AWS client
// factory.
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

// The two secrets must resolve to different values, so each plaintext maps to exactly one
// expression.
const EXPR_A = '{{resolve:secretsmanager:db:SecretString:password:AWSCURRENT}}';
const EXPR_B = '{{resolve:secretsmanager:db:SecretString:password:AWSPREVIOUS}}';
const PLAINTEXT_A = 'resolved-secret-value-a';
const PLAINTEXT_B = 'resolved-secret-value-b';

// Deliberately not a secret or needle: only positional descent could turn it into an expression.
const CARRIED_LITERAL = 'a-literal-from-the-previous-generation';

// Must resolve to the same plaintext as EXPR_A: the collision under test.
const EXPR_A_PLAIN = '{{resolve:secretsmanager:db:SecretString:password}}';
// Two characters on purpose: below the value scan's needle floor.
const EXPR_PIN = '{{resolve:secretsmanager:db:SecretString:pin}}';
const PLAINTEXT_PIN = 'q7';
const EXPR_FAILS = '{{resolve:secretsmanager:db:SecretString:nokey}}';
const SECRET_BY_EXPRESSION: Record<string, string> = {
  [EXPR_A]: PLAINTEXT_A,
  [EXPR_B]: PLAINTEXT_B,
  [EXPR_A_PLAIN]: PLAINTEXT_A,
  [EXPR_PIN]: PLAINTEXT_PIN,
};

const EXPR_PUBLIC = '{{resolve:ssm:/app/public-endpoint}}';
const PUBLIC_VALUE = 'public-endpoint-value';

// Expressions listed in movesAfterFirst resolve to a different, uncached plaintext from the second
// resolution on.
const MOVED_PLAINTEXT_A = 'moved-secret-value-a';
const movesAfterFirst = new Set<string>();
const resolutionsOf = new Map<string, number>();
function plaintextFor(expr: string): string {
  const n = (resolutionsOf.get(expr) ?? 0) + 1;
  resolutionsOf.set(expr, n);
  const pt = SECRET_BY_EXPRESSION[expr]!;
  return movesAfterFirst.has(expr) && n > 1 ? MOVED_PLAINTEXT_A : pt;
}

function resolveWithSecrets(
  value: unknown,
  ctx: { recordedSecretValues?: Map<string, string> }
): unknown {
  if (typeof value === 'string') {
    if (value === EXPR_FAILS) {
      throw new Error("Dynamic reference: key 'nokey' not found in secret");
    }
    if (value === EXPR_PUBLIC) return PUBLIC_VALUE;
    const plaintext = SECRET_BY_EXPRESSION[value];
    if (plaintext !== undefined) {
      ctx.recordedSecretValues?.set(plaintext, value);
      if (ctx.recordedSecretValues) recordResolvedPair(ctx.recordedSecretValues, value, plaintext);
      return plaintext;
    }
    let out = value;
    for (const expr of Object.keys(SECRET_BY_EXPRESSION)) {
      if (!out.includes(expr)) continue;
      const pt = plaintextFor(expr);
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
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

describe('secret-redaction - the two outputs rules constants on a cross-generation bag', () => {
  const secrets: RecordedSecretValues = new Map([
    [PLAINTEXT_A, EXPR_A],
    [PLAINTEXT_B, EXPR_B],
  ]);
  const previousGenerationBag = { List: [CARRIED_LITERAL, PLAINTEXT_B] };
  const todaysTemplateSource = { List: [EXPR_A, EXPR_B] };

  it('TEMPLATE_DERIVED fabricates today expression onto a carried literal', () => {
    const out = redactSecretsForState(
      previousGenerationBag,
      secrets,
      todaysTemplateSource,
      TEMPLATE_DERIVED_RULES
    ) as Record<string, unknown[]>;

    // Records what positional descent does today, not desired behavior.
    expect(out['List']![0]).toBe(EXPR_A);
  });

  it('TEMPLATE_SOURCED keeps the carried literal and still redacts by value', () => {
    const out = redactSecretsForState(
      previousGenerationBag,
      secrets,
      todaysTemplateSource,
      TEMPLATE_SOURCED_RULES
    ) as Record<string, unknown[]>;

    expect(out['List']![0]).toBe(CARRIED_LITERAL);
    expect(out['List']![1]).toBe(EXPR_B);
  });
});

describe('DeployEngine - redactOutputs takes the TEMPLATE_SOURCED rules (issue #1943)', () => {
  const stackName = 'outputs-generation-stack';

  let mockProvider: Record<string, ReturnType<typeof vi.fn>>;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;

  // No observedProperties: the auto-refresh then forces a save on the no-change path.
  const currentState: StackState = {
    version: 8,
    stackName,
    region: 'us-east-1',
    resources: {
      Fn: {
        physicalId: 'phys',
        resourceType: 'AWS::Lambda::Function',
        properties: { Handler: 'index.handler' },
      },
    },
    outputs: { List: [CARRIED_LITERAL, PLAINTEXT_B] },
    lastModified: 1,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue({ Handler: 'index.handler' }),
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
    movesAfterFirst.clear();
    resolutionsOf.clear();
    mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };
    mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(mockProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    mockStateBackend = {
      listStacks: vi.fn().mockResolvedValue([]),
      // Fresh copy per test: the engine mutates the loaded record, and a reused one would skip the
      // save.
      getState: vi.fn().mockResolvedValue({ state: structuredClone(currentState), etag: 'etag-1' }),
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

  function makeEngine() {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false },
      'us-east-1'
    );
  }

  it('carries the resolved-pair evidence into outputSecrets, so a literal Output embedding a token keeps its own expression (issue #2485)', async () => {
    const DSN = `pre-${EXPR_A_PLAIN}-post`;
    const template: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
      },
      Outputs: {
        // The embedded leaf must come first, so the whole-value sibling wins the collapsed map.
        Dsn: { Value: DSN },
        Whole: { Value: EXPR_A },
      },
    };

    await makeEngine().deploy(stackName, template);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['Dsn']).toBe(DSN);
    expect(saved.outputs['Whole']).toBe(EXPR_A);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT_A);
  });

  it('persists a PUBLIC parameter output resolved, not as the template expression (#1940: template-sourced, not a state rule)', async () => {
    // The secret output keeps the pass map non-empty, so redaction runs at all.
    const template: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
      },
      Outputs: {
        Endpoint: { Value: EXPR_PUBLIC },
        Whole: { Value: EXPR_A },
      },
    };

    await makeEngine().deploy(stackName, template);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['Endpoint']).toBe(PUBLIC_VALUE);
    expect(saved.outputs['Whole']).toBe(EXPR_A);
  });

  it('does NOT merge the Export.Name resolution\'s pairs into the pass map: a value that moved there cannot conflict the evidence the value pass earned (issue #2485)', async () => {
    movesAfterFirst.add(EXPR_A_PLAIN);
    const DSN = `pre-${EXPR_A_PLAIN}-post`;
    const template: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
      },
      Outputs: {
        Dsn: { Value: DSN },
        Whole: { Value: EXPR_A },
        // This export name is refused; only the recording side effect of resolving it matters.
        Exporter: {
          Value: 'public-endpoint',
          Export: { Name: { 'Fn::Sub': `x-${EXPR_A_PLAIN}` } as never },
        },
      },
    };

    await makeEngine().deploy(stackName, template);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect(resolutionsOf.get(EXPR_A_PLAIN)).toBe(2);
    expect(saved.outputs['Dsn']).toBe(DSN);
    expect(saved.outputs['Whole']).toBe(EXPR_A);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT_A);
    expect(JSON.stringify(saved)).not.toContain(MOVED_PLAINTEXT_A);
  });

  it('does NOT descend positionally into a PREVIOUS generation outputs list', async () => {
    // Broken needs a stored value, or the intrinsic-name refusal does not apply.
    mockStateBackend.getState!.mockResolvedValue({
      state: {
        ...structuredClone(currentState),
        outputs: { ...currentState.outputs, Broken: 'broken-v0' },
      },
      etag: 'etag-1',
    });
    const template: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
      },
      Outputs: {
        List: { Value: [EXPR_A, EXPR_B] },
        // The intrinsic Export.Name is required: without it the no-change merge writes today's
        // List.
        Broken: {
          Value: { 'Fn::GetAtt': ['Missing', 'Arn'] },
          Export: { Name: { 'Fn::Sub': 'broken-${AWS::StackName}' } as never },
        },
      },
    };

    await makeEngine().deploy(stackName, template);

    const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    const list = saved.outputs['List'] as unknown[];

    expect(list[0]).toBe(CARRIED_LITERAL);
    expect(list[1]).toBe(EXPR_B);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT_B);
  });

  describe('an embedded 1-3 character secret in a literal Output (issue #2516)', () => {
    const PORT_SOURCE = `port:${EXPR_PIN}`;
    const PORT_PLAINTEXT = `port:${PLAINTEXT_PIN}`;

    function withPreviousOutputs(outputs: Record<string, unknown>) {
      mockStateBackend.getState!.mockResolvedValue({
        state: { ...structuredClone(currentState), outputs },
        etag: 'etag-1',
      });
    }

    it('the bag this pass resolved is marked, so the leaf persists its expression', async () => {
      withPreviousOutputs({ Port: PORT_PLAINTEXT });
      const template: CloudFormationTemplate = {
        Resources: {
          Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
        },
        Outputs: { Port: { Value: PORT_SOURCE } },
      };

      await makeEngine().deploy(stackName, template);

      const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
      expect(saved.outputs['Port']).toBe(PORT_SOURCE);
      expect(JSON.stringify(saved)).not.toContain(PORT_PLAINTEXT);
    });

    it('the PREVIOUS deploy\'s bag a refused merge keeps is not marked, so its plaintext stays as stored', async () => {
      // Broken needs an intrinsic Export.Name and a stored value, or the previous bag is not kept
      // whole.
      withPreviousOutputs({ Port: PORT_PLAINTEXT, Broken: 'broken-v0' });
      const template: CloudFormationTemplate = {
        Resources: {
          Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
        },
        Outputs: {
          Port: { Value: PORT_SOURCE },
          Broken: {
            Value: { 'Fn::GetAtt': ['Missing', 'Arn'] },
            Export: { Name: { 'Fn::Sub': 'broken-${AWS::StackName}' } as never },
          },
        },
      };

      await makeEngine().deploy(stackName, template);

      const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
      expect(saved.outputs['Port']).toBe(PORT_PLAINTEXT);
    });

    it('a MERGED bag carries the value this pass already redacted through its marked bag, so the sub-floor token survives the unmarked save', async () => {
      withPreviousOutputs({ Port: PORT_PLAINTEXT });
      const template: CloudFormationTemplate = {
        Resources: {
          Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
        },
        Outputs: {
          Port: { Value: PORT_SOURCE },
          Broken: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } },
        },
      };

      await makeEngine().deploy(stackName, template);

      const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
      expect(saved.outputs['Port']).toBe(PORT_SOURCE);
      expect(JSON.stringify(saved)).not.toContain(PORT_PLAINTEXT);
    });
  });

  describe('today\x27s template does not position a value this pass did not write (issue #2771)', () => {
    // Whole resolves a real secret, so the pass map is non-empty and the save's redaction runs.
    function withPrevious(outputs: Record<string, unknown>) {
      mockStateBackend.getState!.mockResolvedValue({
        state: { ...structuredClone(currentState), outputs },
        etag: 'etag-1',
      });
    }
    const resources: CloudFormationTemplate['Resources'] = {
      Fn: { Type: 'AWS::Lambda::Function', Properties: { Handler: 'index.handler' } },
    };

    it('MERGED arm: a carried key keeps its stored value', async () => {
      withPrevious({ Out: 'literal-v1', Whole: EXPR_A });
      await makeEngine().deploy(stackName, {
        Resources: resources,
        Outputs: {
          Out: { Value: EXPR_FAILS },
          Whole: { Value: EXPR_A },
          Plain2: { Value: 'added' },
        },
      });

      const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
      expect(saved.outputs['Plain2']).toBe('added');
      expect(saved.outputs['Out']).toBe('literal-v1');
      expect(saved.outputs['Whole']).toBe(EXPR_A);
    });

    it('KEPT arm: the whole previous bag is not positioned either', async () => {
      withPrevious({ Out: 'literal-v1', Whole: EXPR_A });
      await makeEngine().deploy(stackName, {
        Resources: resources,
        Outputs: {
          // An intrinsic Export.Name on a failed output that has a stored value makes the merge
          // keep the whole previous bag.
          Out: { Value: EXPR_FAILS, Export: { Name: { 'Fn::Sub': 'out-${AWS::StackName}' } as never } },
          Whole: { Value: EXPR_A },
          Plain2: { Value: 'added' },
        },
      });

      const saved = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
      expect(saved.outputs).not.toHaveProperty('Plain2');
      expect(saved.outputs['Out']).toBe('literal-v1');
    });
  });
});
