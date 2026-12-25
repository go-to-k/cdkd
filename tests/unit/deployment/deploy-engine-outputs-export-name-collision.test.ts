import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import * as outputsModule from '../../../src/deployment/deploy-engine/outputs.js';
import {
  exportAliasCollisionWarning,
  secretBearingExportNameWarning,
} from '../../../src/deployment/outputs-export-alias.js';
import type { CloudFormationTemplate, TemplateOutput } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

// The public literals make a collision observable: with two secrets the persisted bytes can
// coincide.
const PLAINTEXT_A = 'alpha-plaintext-secret';
const EXPR_A = '{{resolve:secretsmanager:alpha:SecretString:password:AWSCURRENT}}';
const PLAINTEXT_B = 'beta-plaintext-secret';
const EXPR_B = '{{resolve:secretsmanager:beta:SecretString:password:AWSCURRENT}}';

/**
 * Deliberately non-empty, so the warning assertions prove a populated corpus does not alter
 * innocent names.
 */
const RECORDED = new Map([
  [PLAINTEXT_A, EXPR_A],
  [PLAINTEXT_B, EXPR_B],
]);
const EXPR_B_ALT = '{{resolve:secretsmanager:beta:SecretString:password:AWSPREVIOUS}}';
const PUBLIC_A = 'alpha-public-endpoint';
const PUBLIC_B = 'beta-public-endpoint';
// Deliberately shorter than MIN_NEEDLE_LENGTH (4): the masking helper skips needles this short, so
// it would print this plaintext unmasked.
const PLAINTEXT_SHORT = 'abc';
const EXPR_SHORT = '{{resolve:secretsmanager:tiny:SecretString:pin:AWSCURRENT}}';
const PLAINTEXT_UNPINNED = 'unpinned-securestring-value';
const EXPR_UNPINNED = '{{resolve:ssm:/p/unclassifiable}}';
const PLAINTEXT_NESTED = 'abc-with-a-long-tail';
const EXPR_NESTED = '{{resolve:secretsmanager:nested:SecretString:pw:AWSCURRENT}}';

const SECRET_BY_EXPRESSION: Record<string, string> = {
  [EXPR_A]: PLAINTEXT_A,
  [EXPR_B]: PLAINTEXT_B,
  [EXPR_SHORT]: PLAINTEXT_SHORT,
  [EXPR_B_ALT]: PLAINTEXT_B,
  [EXPR_UNPINNED]: PLAINTEXT_UNPINNED,
  [EXPR_NESTED]: PLAINTEXT_NESTED,
};

/**
 * Deliberately recorded only on first resolution in a deploy: a stricter fixture than the
 * resolver's current cache-hit behavior.
 */
const RECORD_ONCE = new Set([EXPR_UNPINNED]);
const alreadyRecorded = vi.hoisted(() => new Set<string>());

const SUB_VARS: Record<string, string> = { Prefix: 'producer' };

function record(
  ctx: { recordedSecretValues?: Map<string, string> },
  plaintext: string,
  expr: string
): void {
  if (RECORD_ONCE.has(expr)) {
    if (alreadyRecorded.has(expr)) return;
    alreadyRecorded.add(expr);
  }
  ctx.recordedSecretValues?.set(plaintext, expr);
}

function substituteSecrets(text: string, ctx: { recordedSecretValues?: Map<string, string> }) {
  let out = text;
  for (const [expr, plaintext] of Object.entries(SECRET_BY_EXPRESSION)) {
    if (!out.includes(expr)) continue;
    record(ctx, plaintext, expr);
    out = out.split(expr).join(plaintext);
  }
  return out;
}

function resolveWithSecrets(
  value: unknown,
  ctx: { recordedSecretValues?: Map<string, string> }
): unknown {
  if (typeof value === 'string') {
    const plaintext = SECRET_BY_EXPRESSION[value];
    if (plaintext !== undefined) {
      record(ctx, plaintext, value);
      return plaintext;
    }
    return substituteSecrets(value, ctx);
  }
  if (Array.isArray(value)) return value.map((v) => resolveWithSecrets(v, ctx));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1 && entries[0]![0] === 'Fn::Join') {
      const [sep, parts] = entries[0]![1] as [string, unknown[]];
      const resolved: string[] = [];
      for (const part of parts) {
        if (part === '__THROW__') throw new Error('deliberate resolve failure (sibling element)');
        resolved.push(String(resolveWithSecrets(part, ctx)));
      }
      return resolved.join(sep);
    }
    // `Fn::Sub` must yield a string: that is how an intrinsic `Export.Name` can carry secret
    // plaintext into a key.
    if (entries.length === 1 && entries[0]![0] === 'Fn::Sub' && typeof entries[0]![1] === 'string') {
      const body = (entries[0]![1] as string).replace(
        /\$\{([^}]+)\}/g,
        (whole, name: string) => SUB_VARS[name] ?? whole
      );
      return substituteSecrets(body, ctx);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) out[k] = resolveWithSecrets(v, ctx);
    return out;
  }
  return value;
}

const conditionValues: { value: Record<string, boolean> } = { value: {} };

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
    evaluateConditions: vi.fn().mockImplementation(() => Promise.resolve(conditionValues.value)),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('../../../src/deployment/deploy-engine/outputs.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/outputs.js')>();
  return { ...actual, resolveOutputs: vi.fn(actual.resolveOutputs) };
});

describe('DeployEngine - Export.Name key-space guards (issue #1919)', () => {
  const stackName = 'export-name-collision-stack';

  let mockProvider: Record<string, ReturnType<typeof vi.fn>>;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;
  let mockExportIndexStore: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    conditionValues.value = {};
    alreadyRecorded.clear();
    mockProvider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'res-phys' }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Res']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(
        new Map<string, ResourceChange>([
          [
            'Res',
            {
              logicalId: 'Res',
              changeType: 'CREATE',
              resourceType: 'AWS::SQS::Queue',
              desiredProperties: { QueueName: 'q' },
            },
          ],
        ])
      ),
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
      listStacks: vi.fn().mockResolvedValue([]),
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
    mockExportIndexStore = {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      patchEntry: vi.fn().mockResolvedValue(undefined),
    };
  });

  function noChangeState(): StackState {
    return {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName,
      resources: {
        Res: {
          physicalId: 'res-phys',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q' },
          observedProperties: { QueueName: 'q' },
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    };
  }

  async function deployOutputs(
    outputs: Record<string, TemplateOutput>,
    opts: { conditions?: Record<string, boolean>; path?: 'changes' | 'no-change' } = {}
  ): Promise<{
    saved: Record<string, unknown>;
    indexed: Record<string, unknown>;
    savedStateJson: string;
  }> {
    if (opts.conditions) conditionValues.value = opts.conditions;
    if (opts.path === 'no-change') {
      mockDiffCalculator.hasChanges!.mockReturnValue(false);
      mockDiffCalculator.calculateDiff!.mockResolvedValue(
        new Map<string, ResourceChange>([
          ['Res', { logicalId: 'Res', changeType: 'NO_CHANGE', resourceType: 'AWS::SQS::Queue' }],
        ])
      );
      mockStateBackend.getState!.mockResolvedValue({ state: noChangeState(), etag: 'etag-old' });
    }
    const template: CloudFormationTemplate = {
      ...(opts.conditions && {
        Conditions: Object.fromEntries(
          Object.keys(opts.conditions).map((c) => [c, { 'Fn::Equals': [] }])
        ),
      }),
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: outputs,
    };

    const engine = new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false },
      'us-east-1',
      mockExportIndexStore as never
    );
    await engine.deploy(stackName, template);

    const savedState = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect(mockExportIndexStore.updateForStack!).toHaveBeenCalled();
    return {
      saved: savedState.outputs as Record<string, unknown>,
      indexed: mockExportIndexStore.updateForStack!.mock.calls.at(-1)![2] as Record<string, unknown>,
      savedStateJson: JSON.stringify(savedState),
    };
  }

  const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));

  it('polarity B->A (owner name sorts BEFORE the exporter) keeps the owner value', async () => {
    // Declaration order is load-bearing: the exporter must come after the colliding-name output,
    // or nothing is corrupted.
    const { saved, indexed, savedStateJson } = await deployOutputs({
      AlphaPublic: { Value: PUBLIC_A },
      ZuluSecret: { Value: EXPR_B, Export: { Name: 'AlphaPublic' } },
    });

    expect(saved['AlphaPublic']).toBe(PUBLIC_A);
    expect(saved['ZuluSecret']).toBe(EXPR_B);
    expect(indexed).toEqual({});
    expect(savedStateJson).not.toContain(PLAINTEXT_B);
    expect(warnings()).toContain(exportAliasCollisionWarning('ZuluSecret', 'AlphaPublic', RECORDED));
  });

  it('polarity A->B (owner name sorts AFTER the exporter) behaves identically', async () => {
    const { saved, indexed, savedStateJson } = await deployOutputs({
      ZuluPublic: { Value: PUBLIC_B },
      AlphaSecret: { Value: EXPR_A, Export: { Name: 'ZuluPublic' } },
    });

    expect(saved['ZuluPublic']).toBe(PUBLIC_B);
    expect(saved['AlphaSecret']).toBe(EXPR_A);
    expect(indexed).toEqual({});
    expect(savedStateJson).not.toContain(PLAINTEXT_A);
    expect(warnings()).toContain(exportAliasCollisionWarning('AlphaSecret', 'ZuluPublic', RECORDED));
  });

  it('ALL-PUBLIC collision: no secret machinery involved, the owner value survives', async () => {
    const { saved, indexed } = await deployOutputs({
      PublicOne: { Value: PUBLIC_A },
      PublicTwo: { Value: PUBLIC_B, Export: { Name: 'PublicOne' } },
    });

    expect(saved['PublicOne']).toBe(PUBLIC_A);
    expect(saved['PublicTwo']).toBe(PUBLIC_B);
    expect(indexed).toEqual({});
    expect(warnings()).toContain(exportAliasCollisionWarning('PublicTwo', 'PublicOne', RECORDED));
  });

  it('two SECRET outputs colliding: each keeps its OWN expression, and it warns', async () => {
    const { saved, indexed, savedStateJson } = await deployOutputs({
      SecretAlpha: { Value: EXPR_A },
      SecretBeta: { Value: EXPR_B, Export: { Name: 'SecretAlpha' } },
    });

    expect(saved['SecretAlpha']).toBe(EXPR_A);
    expect(saved['SecretBeta']).toBe(EXPR_B);
    expect(indexed).toEqual({});
    expect(savedStateJson).not.toContain(PLAINTEXT_A);
    expect(savedStateJson).not.toContain(PLAINTEXT_B);
    expect(warnings()).toContain(exportAliasCollisionWarning('SecretBeta', 'SecretAlpha', RECORDED));
  });

  it('CONTROL — the REVERSED order never corrupted, and is still skipped + warned', async () => {
    const { saved, indexed } = await deployOutputs({
      ZuluSecret: { Value: EXPR_B, Export: { Name: 'AlphaPublic' } },
      AlphaPublic: { Value: PUBLIC_A },
    });

    expect(saved['AlphaPublic']).toBe(PUBLIC_A);
    expect(saved['ZuluSecret']).toBe(EXPR_B);
    expect(indexed).toEqual({});
    expect(warnings()).toContain(exportAliasCollisionWarning('ZuluSecret', 'AlphaPublic', RECORDED));
  });

  it('the collision guard also covers the NO-CHANGE re-check call site', async () => {
    const { saved, indexed } = await deployOutputs(
      {
        AlphaPublic: { Value: PUBLIC_A },
        ZuluSecret: { Value: EXPR_B, Export: { Name: 'AlphaPublic' } },
      },
      { path: 'no-change' }
    );

    expect(saved['AlphaPublic']).toBe(PUBLIC_A);
    expect(indexed).toEqual({});
    expect(warnings()).toContain(exportAliasCollisionWarning('ZuluSecret', 'AlphaPublic', RECORDED));
  });

  it('a CONDITION-SUPPRESSED output does NOT reserve its name — the export is published', async () => {
    const { saved, indexed } = await deployOutputs(
      {
        SuppressedAlpha: { Value: EXPR_A, Condition: 'IsProd' },
        SecretBeta: { Value: EXPR_B, Export: { Name: 'SuppressedAlpha' } },
      },
      { conditions: { IsProd: false } }
    );

    expect(saved['SuppressedAlpha']).toBe(EXPR_B);
    expect(indexed['SuppressedAlpha']).toBe(EXPR_B);
    expect(saved['SecretBeta']).toBe(EXPR_B);
    expect(warnings()).toEqual([]);
  });

  it('a NON-colliding export alias is still published, positioned by its own source', async () => {
    // `BetaTwin` must be declared last, so the value map keeps `EXPR_B_ALT` and only a position
    // source gives `EXPR_B`.
    const { saved, indexed } = await deployOutputs({
      SecretAlpha: { Value: EXPR_A },
      SecretBeta: { Value: EXPR_B, Export: { Name: 'BetaExport' } },
      BetaTwin: { Value: EXPR_B_ALT },
    });

    expect(indexed['BetaExport']).toBe(EXPR_B);
    expect(saved['BetaExport']).toBe(EXPR_B);
    expect(saved['SecretAlpha']).toBe(EXPR_A);
    expect(warnings()).toEqual([]);
  });

  it('two outputs declaring ONE Export.Name persist that name in the export set ONCE (#2193)', async () => {
    const { savedStateJson } = await deployOutputs({
      First: { Value: PUBLIC_A, Export: { Name: 'Shared' } },
      Second: { Value: PUBLIC_B, Export: { Name: 'Shared' } },
    });

    expect((JSON.parse(savedStateJson) as { exportNames?: string[] }).exportNames).toEqual([
      'Shared',
    ]);
  });

  it('an output exporting under its OWN name is not a collision', async () => {
    const { saved, indexed } = await deployOutputs({
      SecretAlpha: { Value: EXPR_A, Export: { Name: 'SecretAlpha' } },
      SecretBeta: { Value: EXPR_B },
    });

    expect(saved['SecretAlpha']).toBe(EXPR_A);
    expect(indexed['SecretAlpha']).toBe(EXPR_A);
    expect(warnings()).toEqual([]);
  });

  it('an INTRINSIC Export.Name is published under its RESOLVED name', async () => {
    const { saved, indexed } = await deployOutputs({
      SecretBeta: { Value: EXPR_B, Export: { Name: { 'Fn::Sub': '${Prefix}-BetaExport' } as never } },
    });

    expect(saved['producer-BetaExport']).toBe(EXPR_B);
    expect(indexed['producer-BetaExport']).toBe(EXPR_B);
    expect(warnings()).toEqual([]);
  });

  it('an INTRINSIC Export.Name resolving to secret plaintext is REFUSED, not keyed', async () => {
    const exportName = { 'Fn::Sub': `export-${EXPR_A}` } as never;
    const { saved, indexed, savedStateJson } = await deployOutputs({
      SecretBeta: { Value: EXPR_B, Export: { Name: exportName } },
    });

    expect(savedStateJson).not.toContain(PLAINTEXT_A);
    expect(JSON.stringify(indexed)).not.toContain(PLAINTEXT_A);
    expect(Object.keys(saved)).toEqual(['SecretBeta']);
    expect(saved['SecretBeta']).toBe(EXPR_B);
    const secretWarnings = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(secretWarnings).toEqual([
      secretBearingExportNameWarning(
        'SecretBeta',
        `export-${PLAINTEXT_A}`,
        new Map([[PLAINTEXT_A, EXPR_A]])
      ),
    ]);
    expect(secretWarnings[0]).not.toContain(PLAINTEXT_A);
  });

  it('the engine threads its secret corpus into BOTH collision warnings', () => {
    const engineSource = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../src/deployment/deploy-engine/outputs/resolve.ts'),
      'utf8'
    );
    const args = /exportAliasCollisionWarning\(([\s\S]*?)\)\s*\);/.exec(engineSource)?.[1] ?? '';
    expect(args).not.toBe('');
    for (const arg of ['outputKey', 'exportName', 'outputsPassSecrets']) {
      expect(args).toContain(arg);
    }
    expect(args).not.toContain('new Map()');
  });

  it('resolveOutputs runs EXACTLY ONCE per deploy, on either path', async () => {
    const spy = vi.mocked(outputsModule.resolveOutputs);
    try {
      await deployOutputs({ SecretBeta: { Value: EXPR_B } });
      expect(spy).toHaveBeenCalledTimes(1);

      spy.mockClear();
      vi.clearAllMocks();
      mockStateBackend.saveState!.mockResolvedValue('etag-new');
      mockExportIndexStore.updateForStack!.mockResolvedValue(undefined);
      mockLockManager.acquireLockWithRetry!.mockResolvedValue(true);
      mockDiffCalculator.filterByType!.mockImplementation(
        (changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
      );
      await deployOutputs({ SecretBeta: { Value: EXPR_B } }, { path: 'no-change' });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('a SHORT secret in an export name is refused, and the message shows NO name rather than a false mask', async () => {
    const { saved } = await deployOutputs({
      SecretBeta: { Value: EXPR_B, Export: { Name: { 'Fn::Sub': `export-${EXPR_SHORT}-v2` } as never } },
    });

    const refusals = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toContain(PLAINTEXT_SHORT);
    expect(Object.keys(saved)).toEqual(['SecretBeta']);
  });

  it('an export name carrying TWO secrets masks both', async () => {
    const { saved } = await deployOutputs({
      SecretBeta: {
        Value: EXPR_B,
        Export: { Name: { 'Fn::Sub': `${EXPR_A}-and-${EXPR_SHORT}` } as never },
      },
    });

    const refusals = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toContain(PLAINTEXT_A);
    expect(refusals[0]).not.toContain(PLAINTEXT_SHORT);
    expect(refusals[0]).toContain('***-and-***');
    expect(Object.keys(saved)).toEqual(['SecretBeta']);
  });

  it('a REFUSED export name still RECORDS its secret for the rest of the pass', async () => {
    // `EXPR_UNPINNED` must appear only in an `Export.Name`: a `Value` would record it first and
    // skip the path under test.
    const { saved, savedStateJson } = await deployOutputs({
      Exporter: {
        Value: PUBLIC_A,
        Export: { Name: { 'Fn::Sub': `pre-${EXPR_UNPINNED}` } as never },
      },
      LaterExporter: {
        Value: PUBLIC_B,
        Export: { Name: `prod-${PLAINTEXT_UNPINNED}-endpoint` },
      },
    });

    expect(Object.keys(saved).sort()).toEqual(['Exporter', 'LaterExporter']);
    expect(savedStateJson).not.toContain(PLAINTEXT_UNPINNED);
    expect(warnings().filter((w) => w.includes('Export.Name that resolves'))).toHaveLength(2);
  });

  it('...and still records it when that name resolution THROWS partway', async () => {
    const { saved, savedStateJson } = await deployOutputs({
      Exporter: {
        Value: PUBLIC_A,
        Export: { Name: { 'Fn::Join': ['', [EXPR_UNPINNED, '__THROW__']] } as never },
      },
      LaterExporter: {
        Value: PUBLIC_B,
        Export: { Name: `prod-${PLAINTEXT_UNPINNED}-endpoint` },
      },
    });

    expect(savedStateJson).not.toContain(PLAINTEXT_UNPINNED);
    expect(Object.hasOwn(saved, `prod-${PLAINTEXT_UNPINNED}-endpoint`)).toBe(false);
    expect(saved['Exporter']).toBeUndefined();
  });

  it('a THROWN outputs pass does not position the PREVIOUS bag by this template', async () => {
    // The throw must come from the alias pass: a value-side throw leaves no partial position
    // source and cannot discriminate.
    mockDiffCalculator.hasChanges!.mockReturnValue(true);
    mockStateBackend.getState!.mockResolvedValue({
      state: {
        ...noChangeState(),
        // `Leaked` must hold this pass's plaintext, or the value-scan assertion checks nothing.
        outputs: { Legacy: 'previously-public-value', Leaked: PLAINTEXT_A },
      },
      etag: 'etag-old',
    });

    const template: CloudFormationTemplate = {
      Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
      Outputs: {
        First: { Value: EXPR_A, Export: { Name: 'Legacy' } },
        Second: {
          Value: PUBLIC_B,
          Export: { Name: { 'Fn::Join': ['', ['__THROW__']] } as never },
        },
      },
    };

    const engine = new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, strictGetAtt: true },
      'us-east-1',
      mockExportIndexStore as never
    );
    await expect(engine.deploy(stackName, template)).rejects.toBeInstanceOf(Error);

    const savedState = mockStateBackend.saveState!.mock.calls.at(-1)![2] as StackState;
    expect((savedState.outputs as Record<string, unknown>)['Legacy']).toBe(
      'previously-public-value'
    );
    expect(JSON.stringify(savedState)).not.toContain(PLAINTEXT_A);
  });

  it('PARITY row 2 — a LITERAL name spelled as an expression is PUBLISHED', async () => {
    const literalName = '{{resolve:secretsmanager:db:SecretString:pw}}';
    const { saved, indexed } = await deployOutputs({
      Exporter: { Value: PUBLIC_A, Export: { Name: literalName } },
    });

    expect(saved[literalName]).toBe(PUBLIC_A);
    expect(indexed[literalName]).toBe(PUBLIC_A);
    expect(warnings()).toEqual([]);
  });

  it('PARITY row 3 — the literal-name refusal does not depend on DECLARATION ORDER', async () => {
    for (const order of ['exporter-first', 'secret-first'] as const) {
      vi.clearAllMocks();
      alreadyRecorded.clear();
      mockStateBackend.getState!.mockResolvedValue({ state: null, etag: undefined });
      mockStateBackend.saveState!.mockResolvedValue('etag-new');
      mockExportIndexStore.updateForStack!.mockResolvedValue(undefined);
      mockLockManager.acquireLockWithRetry!.mockResolvedValue(true);
      mockProvider.create!.mockResolvedValue({ physicalId: 'res-phys' });
      mockDiffCalculator.filterByType!.mockImplementation(
        (changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
      );

      const exporter: [string, TemplateOutput] = [
        'Exporter',
        { Value: PUBLIC_B, Export: { Name: `prod-${PLAINTEXT_A}-endpoint` } },
      ];
      const secretOutput: [string, TemplateOutput] = ['SecretAlpha', { Value: EXPR_A }];
      const declared =
        order === 'exporter-first' ? [exporter, secretOutput] : [secretOutput, exporter];

      const { saved, savedStateJson } = await deployOutputs(Object.fromEntries(declared));

      expect(Object.keys(saved).sort()).toEqual(['Exporter', 'SecretAlpha']);
      expect(savedStateJson).not.toContain(PLAINTEXT_A);
      expect(warnings().filter((w) => w.includes('Export.Name that resolves'))).toHaveLength(1);
    }
  });

  it('a LITERAL export name equal to a recorded secret is refused too', async () => {
    const { saved, savedStateJson } = await deployOutputs({
      SecretAlpha: { Value: EXPR_A },
      Exporter: { Value: PUBLIC_B, Export: { Name: PLAINTEXT_A } },
    });

    const refusals = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toContain(PLAINTEXT_A);
    expect(Object.hasOwn(saved, PLAINTEXT_A)).toBe(false);
    expect(savedStateJson).not.toContain(PLAINTEXT_A);
  });

  it('a LITERAL export name holding a secret split by a NONSPACING mark is refused (#2889)', async () => {
    const split = `pre-${PLAINTEXT_A.slice(0, 6)}\u09bc${PLAINTEXT_A.slice(6)}-post`;
    const { saved, indexed, savedStateJson } = await deployOutputs({
      SecretAlpha: { Value: EXPR_A },
      Exporter: { Value: PUBLIC_B, Export: { Name: split } },
    });

    const refusals = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toContain(PLAINTEXT_A.slice(6));
    expect(refusals[0]).not.toContain(split);
    expect(refusals[0]).not.toContain(`pre-${PLAINTEXT_A.slice(0, 6)}`);
    expect(Object.keys(saved).sort()).toEqual(['Exporter', 'SecretAlpha']);
    expect(Object.hasOwn(indexed, split)).toBe(false);
    expect(savedStateJson).not.toContain(split);
  });

  it('a LITERAL export name spelling a secret in FULL-WIDTH characters is refused (#4001)', async () => {
    const tail = PLAINTEXT_A.slice(6).replace(/[!-~]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) + 0xfee0)
    );
    const wide = `pre-${PLAINTEXT_A.slice(0, 6)}${tail}-post`;
    const { saved, indexed, savedStateJson } = await deployOutputs({
      SecretAlpha: { Value: EXPR_A },
      Exporter: { Value: PUBLIC_B, Export: { Name: wide } },
    });

    const refusals = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toContain(tail);
    expect(refusals[0]).not.toContain(`pre-${PLAINTEXT_A.slice(0, 6)}`);
    expect(Object.keys(saved).sort()).toEqual(['Exporter', 'SecretAlpha']);
    expect(Object.hasOwn(indexed, wide)).toBe(false);
    expect(savedStateJson).not.toContain(tail);
  });

  it('masking is LONGEST-FIRST, so a nested secret cannot leave the longer one in fragments', async () => {
    const { saved } = await deployOutputs({
      SecretBeta: {
        Value: EXPR_B,
        Export: { Name: { 'Fn::Sub': `${EXPR_SHORT}-${EXPR_NESTED}` } as never },
      },
    });

    const refusals = warnings().filter((w) => w.includes('Export.Name that resolves'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toContain('with-a-long-tail');
    expect(refusals[0]).toContain('***-***');
    expect(Object.keys(saved)).toEqual(['SecretBeta']);
  });

  it('TWO outputs sharing ONE Export.Name is deliberately NOT guarded', async () => {
    const { saved, indexed } = await deployOutputs({
      First: { Value: EXPR_A, Export: { Name: 'SharedExport' } },
      Second: { Value: EXPR_B, Export: { Name: 'SharedExport' } },
    });

    expect(saved['SharedExport']).toBe(EXPR_B);
    expect(indexed['SharedExport']).toBe(EXPR_B);
    expect(saved['First']).toBe(EXPR_A);
    expect(warnings()).toEqual([]);
  });

  it('TWO suppressed outputs free BOTH names', async () => {
    const { saved, indexed } = await deployOutputs(
      {
        GhostOne: { Value: PUBLIC_A, Condition: 'IsProd' },
        GhostTwo: { Value: PUBLIC_B, Condition: 'IsProd' },
        SecretBeta: { Value: EXPR_B, Export: { Name: 'GhostTwo' } },
      },
      { conditions: { IsProd: false } }
    );

    expect(saved['GhostTwo']).toBe(EXPR_B);
    expect(indexed['GhostTwo']).toBe(EXPR_B);
    expect(Object.hasOwn(saved, 'GhostOne')).toBe(false);
    expect(warnings()).toEqual([]);
  });
});
