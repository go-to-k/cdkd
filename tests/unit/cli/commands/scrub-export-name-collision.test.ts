import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate, TemplateOutput } from '../../../../src/types/resource.js';

const commandLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
}));
vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...commandLogger, child: () => commandLogger }),
}));

const synthStacks = vi.hoisted(() => [] as unknown[]);
const commandStateBackend = vi.hoisted(() => ({
  getState: vi.fn(),
  saveState: vi.fn(async () => 'etag-2'),
  purgeNoncurrentVersions: vi.fn(async () => undefined),
  listStacks: vi.fn(async () => []),
}));
vi.mock('../../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn().mockImplementation(() => Promise.resolve({ stacks: synthStacks })),
    expandMacrosForStacks: vi.fn().mockResolvedValue(undefined),
  })),
  synthesisStatusMessage: () => 'synthesizing',
}));
vi.mock('../../../../src/cli/config-loader.js', () => ({
  resolveApp: () => 'node app.js',
  resolveStateBucketWithDefault: () => Promise.resolve('cdkd-state-bucket'),
}));
vi.mock('../../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {} })),
  setAwsClients: vi.fn(),
}));
vi.mock('../../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn() }));
vi.mock('../../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => commandStateBackend),
}));
vi.mock('../../../../src/state/export-index-store.js', () => ({
  // `undefined` means the region has no `exports.json`.
  ExportIndexStore: vi.fn(() => ({
    readPersistedEntries: vi.fn().mockResolvedValue(undefined),
    patchEntry: vi.fn().mockResolvedValue(true),
  })),
}));
vi.mock('../../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn().mockResolvedValue(undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  })),
}));

const PUBLIC_VALUE = 'alpha-public-endpoint';
const SECRET_PLAINTEXT = 'beta-plaintext-secret';
const SECRET_EXPR = '{{resolve:secretsmanager:beta:SecretString:password:AWSCURRENT}}';
// Must be a different secret from SECRET_EXPR, or the candidate positioning rules all agree.
const OWNER_PLAINTEXT = 'alpha-plaintext-secret';
const OWNER_EXPR = '{{resolve:secretsmanager:alpha:SecretString:password:AWSCURRENT}}';
// Another version stage of SECRET_EXPR, resolving to the same plaintext.
const STAGED_EXPR = '{{resolve:secretsmanager:beta:SecretString:password:AWSPREVIOUS}}';
// A distinct secret that resolves to the same plaintext as SECRET_EXPR.
const TWIN_EXPR = '{{resolve:secretsmanager:gamma:SecretString:password:AWSCURRENT}}';
// The mock records this only on first resolution (unlike the real resolver), to expose the name
// loop's recording.
const UNPINNED_PLAINTEXT = 'unpinned-securestring-value';
const UNPINNED_EXPR = '{{resolve:ssm:/p/unclassifiable}}';
const alreadyRecorded = vi.hoisted(() => new Set<string>());
// Deliberately below the substring-match bound.
const TINY_PLAINTEXT = 'abc';
const TINY_EXPR = '{{resolve:secretsmanager:tiny:SecretString:pin:AWSCURRENT}}';
// The mock returns MOVING_FIRST on the first resolution, then MOVING_PLAINTEXT (a rotation
// mid-run).
const MOVING_PLAINTEXT = 'moving-securestring-settled-value';
const MOVING_FIRST = 'moving-securestring-first-value';
const MOVING_EXPR = '{{resolve:ssm:/p/moving}}';
const MOVING_EXPR_V1 = '{{resolve:ssm:/p/moving:1}}';
// A foreign-region ARN resolves through `pinCrossRegionSecrets`, not the primary resolver.
const PRODUCER_REGION = 'eu-west-1';
const MOVING_ARN_EXPR = `{{resolve:ssm:arn:aws:ssm:${PRODUCER_REGION}:111122223333:parameter/p/moving}}`;
const movingResolutions = vi.hoisted(() => new Map<string, number>());
const movingReturned = vi.hoisted(() => new Map<string, string[]>());
const dynamicRefCalls = vi.hoisted(() => [] as Array<{ region: string; token: string }>);
const THROW_PART = '__THROW__';
const THROW_UNDEFINED_PART = '__THROW_UNDEFINED__';
/**
 * Records only when the next resolver call begins, i.e. after a sibling part has already rejected
 * the join.
 */
const LATE_PART = '__LATE_UNPINNED__';
const pendingLate = vi.hoisted(() => ({ release: undefined as (() => void) | undefined }));
const contextKeysAtResolve = vi.hoisted(
  () =>
    [] as Array<{
      input: string;
      keys: string[];
      size: number;
      hasUnpinned: boolean;
      getUnpinned: string | undefined;
      spread: string[];
      entries: string[];
      values: string[];
      forEach: string[];
    }>
);

const conditionValues: { value: Record<string, boolean> } = { value: {} };

function resolveMovingInto(map: Map<string, string> | undefined, expr: string): string {
  const n = (movingResolutions.get(expr) ?? 0) + 1;
  movingResolutions.set(expr, n);
  const moved = expr === MOVING_EXPR || expr === MOVING_ARN_EXPR;
  const plaintext = moved && n === 1 ? MOVING_FIRST : MOVING_PLAINTEXT;
  movingReturned.set(expr, [...(movingReturned.get(expr) ?? []), plaintext]);
  map?.set(plaintext, expr);
  if (map) recordResolvedPair(map, expr, plaintext);
  return plaintext;
}

// Keep the spread: `scrub.ts` also imports pure helpers from this module.
vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/deployment/intrinsic-function-resolver.js')>()),
  IntrinsicFunctionResolver: vi.fn((region: string) => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockImplementation(() => Promise.resolve(conditionValues.value)),
    resolveDynamicReferences: vi
      .fn()
      .mockImplementation(
        async (token: string, ctx: { recordedSecretValues?: Map<string, string> }) => {
          dynamicRefCalls.push({ region, token });
          if (token !== MOVING_ARN_EXPR) {
            throw new Error(`unexpected pinned token in this fixture: ${token}`);
          }
          return resolveMovingInto(ctx.recordedSecretValues, token);
        }
      ),
    resolve: vi
      .fn()
      .mockImplementation(async (value: unknown, ctx: { recordedSecretValues?: Map<string, string> }) => {
        if (pendingLate.release) {
          const release = pendingLate.release;
          pendingLate.release = undefined;
          release();
          await Promise.resolve();
          await Promise.resolve();
        }
        const map = ctx.recordedSecretValues;
        const forEachKeys: string[] = [];
        map?.forEach((_v, k) => forEachKeys.push(k));
        contextKeysAtResolve.push({
          input: JSON.stringify(value),
          keys: [...(map?.keys() ?? [])],
          size: map?.size ?? -1,
          hasUnpinned: map?.has(UNPINNED_PLAINTEXT) ?? false,
          getUnpinned: map?.get(UNPINNED_PLAINTEXT),
          spread: map ? [...map].map(([k]) => k) : [],
          entries: [...(map?.entries() ?? [])].map(([k]) => k),
          values: [...(map?.values() ?? [])],
          forEach: forEachKeys,
        });
        const record = (plaintext: string, expr: string): void => {
          if (expr === UNPINNED_EXPR) {
            if (alreadyRecorded.has(expr)) return;
            alreadyRecorded.add(expr);
          }
          ctx.recordedSecretValues?.set(plaintext, expr);
        };
        const resolveMoving = (expr: string): string => resolveMovingInto(ctx.recordedSecretValues, expr);
        const walk = (v: unknown): unknown => {
          if (v === MOVING_EXPR || v === MOVING_EXPR_V1) return resolveMoving(v);
          if (v === SECRET_EXPR || v === STAGED_EXPR || v === TWIN_EXPR) {
            record(SECRET_PLAINTEXT, v as string);
            return SECRET_PLAINTEXT;
          }
          if (v === OWNER_EXPR) {
            record(OWNER_PLAINTEXT, OWNER_EXPR);
            return OWNER_PLAINTEXT;
          }
          if (v === TINY_EXPR) {
            record(TINY_PLAINTEXT, TINY_EXPR);
            return TINY_PLAINTEXT;
          }
          if (v === UNPINNED_EXPR) {
            record(UNPINNED_PLAINTEXT, UNPINNED_EXPR);
            return UNPINNED_PLAINTEXT;
          }
          if (Array.isArray(v)) return v.map(walk);
          if (v && typeof v === 'object') {
            const entries = Object.entries(v as Record<string, unknown>);
            if (
              entries.length === 1 &&
              entries[0]![0] === 'Fn::Sub' &&
              typeof entries[0]![1] === 'string'
            ) {
              const body = entries[0]![1] as string;
              if (body.includes('${Unresolvable}')) {
                throw new Error('Parameter Unresolvable has no value during scrub');
              }
              return walk(
                body
                  .replace('${Owner}', 'PublicAlpha')
                  .replace('${Free}', 'FreeName')
                  .replace('${SecretName}', OWNER_PLAINTEXT)
              );
            }
            const out: Record<string, unknown> = {};
            for (const [k, val] of entries) out[k] = walk(val);
            return out;
          }
          if (typeof v === 'string' && v.includes(MOVING_EXPR)) {
            return v.split(MOVING_EXPR).join(resolveMoving(MOVING_EXPR));
          }
          if (typeof v === 'string' && v.includes(UNPINNED_EXPR)) {
            record(UNPINNED_PLAINTEXT, UNPINNED_EXPR);
            return v.split(UNPINNED_EXPR).join(UNPINNED_PLAINTEXT);
          }
          return v;
        };
        // Join parts resolve concurrently (`Promise.all`), as in the real resolver.
        const join = value as { 'Fn::Join'?: [string, unknown[]] } | null;
        if (join && typeof join === 'object' && Array.isArray(join['Fn::Join'])) {
          const [delimiter, parts] = join['Fn::Join'];
          const resolvedSoFar: string[] = [];
          return Promise.all(
            parts.map(async (part) => {
              // Real resolver errors echo resolved input; this makes the warn path's masking
              // matter.
              if (part === THROW_PART) {
                throw new Error(`Fn::Join sibling rejected during scrub: ${resolvedSoFar.join('')}`);
              }
              if (part === THROW_UNDEFINED_PART) throw undefined;
              if (part === LATE_PART) {
                await new Promise<void>((resolve) => {
                  pendingLate.release = resolve;
                });
                record(UNPINNED_PLAINTEXT, UNPINNED_EXPR);
                return UNPINNED_PLAINTEXT;
              }
              const resolved = String(walk(part));
              resolvedSoFar.push(resolved);
              return resolved;
            })
          ).then((resolved) => resolved.join(delimiter));
        }
        return walk(value);
      }),
  })),
}));
vi.mock('../../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>()),
  resolveDynamicReferences: vi.fn(
    (resolver: { resolveDynamicReferences: (...args: unknown[]) => unknown }, ...rest: unknown[]) =>
      resolver.resolveDynamicReferences(...rest)
  ),
}));

import {
  scrubStack,
  scrubCommand,
  ScrubNeededError,
  type ScrubOptions,
} from '../../../../src/cli/commands/scrub.js';
import {
  exportAliasCollisionScrubWarning,
  exportAliasCollisionWarning,
  secretBearing,
  secretBearingExportNameWarning,
  secretBearingStateKeyWarning,
  secretSafeKeyDisplay,
} from '../../../../src/deployment/outputs-export-alias.js';
import { recordResolvedPair } from '../../../../src/deployment/secret-redaction.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const SECRETS_FOR_MESSAGE = new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]);

/** No cast, so a newly required `ScrubOptions` field fails to compile here. */
function commandOptions(overrides: Partial<ScrubOptions>): ScrubOptions {
  return { output: 'cdk.out', statePrefix: 'cdkd', verbose: false, ...overrides };
}

function makeStackInfo(outputs: Record<string, TemplateOutput>): {
  stackName: string;
  template: CloudFormationTemplate;
} {
  return {
    stackName: 'MyStack',
    template: { Resources: {}, Conditions: { IsProd: { 'Fn::Equals': [] } }, Outputs: outputs },
  };
}

function makeState(outputs: Record<string, unknown>): StackState {
  return {
    version: 8,
    region: 'us-east-1',
    stackName: 'MyStack',
    resources: {},
    outputs,
    lastModified: 0,
  };
}

function collidingOutputs(
  ownerValue: unknown,
  opts: { ownerCondition?: string; exportName?: unknown; exporterValue?: unknown } = {}
): Record<string, TemplateOutput> {
  return {
    PublicAlpha: {
      Value: ownerValue,
      ...(opts.ownerCondition && { Condition: opts.ownerCondition }),
    },
    SecretBeta: {
      Value: opts.exporterValue ?? SECRET_EXPR,
      Export: { Name: (opts.exportName ?? 'PublicAlpha') as string },
    },
  };
}

describe('cdkd scrub - Export.Name colliding with an output NAME (issue #1919)', () => {
  let stateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    purgeNoncurrentVersions: ReturnType<typeof vi.fn>;
    listStacks: ReturnType<typeof vi.fn>;
  };
  let lockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    listRetiringExports: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    conditionValues.value = {};
    alreadyRecorded.clear();
    movingResolutions.clear();
    movingReturned.clear();
    dynamicRefCalls.length = 0;
    contextKeysAtResolve.length = 0;
    pendingLate.release = undefined;
    stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
      // Read when an undeclared output key is dropped; the empty list means no other stack reads
      // that key.
      listStacks: vi.fn().mockResolvedValue([]),
    };
    lockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
  });

  async function scrub(
    outputs: Record<string, TemplateOutput>
  ): Promise<{ saved: StackState | undefined; secretsFound: number; changed: number }> {
    const res = await scrubStack(
      makeStackInfo(outputs) as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );
    const call = stateBackend.saveState.mock.calls.at(-1);
    return {
      saved: call ? (call[2] as StackState) : undefined,
      secretsFound: res.secretsFound,
      changed: res.recordsChanged,
    };
  }

  it('does NOT rewrite a correct public output into the exporting output secret reference', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: PUBLIC_VALUE, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(collidingOutputs(PUBLIC_VALUE));

    expect(saved!.outputs['PublicAlpha']).toBe(PUBLIC_VALUE);
    expect(saved!.outputs['SecretBeta']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    expect(logger.warn).toHaveBeenCalledWith(
      exportAliasCollisionScrubWarning('SecretBeta', 'PublicAlpha', SECRETS_FOR_MESSAGE)
    );
  });

  it('falls back to the VALUE scan on the colliding key, so corrupted legacy state is remediated', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(collidingOutputs(OWNER_EXPR));

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
    expect(saved!.outputs['SecretBeta']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
  });

  it('THE COST of that fallback: a #1910 collapse is no longer separable on the colliding key', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(collidingOutputs(STAGED_EXPR));

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
    expect(saved!.outputs['SecretBeta']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
  });

  it('EVIDENCE (declared vs published): a collision scrub judges suppressed is still a collision', async () => {
    conditionValues.value = { IsProd: false };
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: PUBLIC_VALUE, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(collidingOutputs(PUBLIC_VALUE, { ownerCondition: 'IsProd' }));

    expect(saved!.outputs['PublicAlpha']).toBe(PUBLIC_VALUE);
    expect(saved!.outputs['SecretBeta']).toBe(SECRET_EXPR);
  });

  it('EVIDENCE (the cost of over-approximating): a genuinely suppressed name warns but stays correct', async () => {
    conditionValues.value = { IsProd: false };
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(collidingOutputs(OWNER_EXPR, { ownerCondition: 'IsProd' }));

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
    expect(logger.warn).toHaveBeenCalledWith(
      exportAliasCollisionScrubWarning('SecretBeta', 'PublicAlpha', SECRETS_FOR_MESSAGE)
    );
  });

  it('an INTRINSIC Export.Name is resolved for the collision test — legacy state was keyed by it', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: PUBLIC_VALUE, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(
      collidingOutputs(PUBLIC_VALUE, { exportName: { 'Fn::Sub': '${Owner}' } })
    );

    expect(saved!.outputs['PublicAlpha']).toBe(PUBLIC_VALUE);
    expect(saved!.outputs['SecretBeta']).toBe(SECRET_EXPR);
    expect(logger.warn).toHaveBeenCalledWith(
      exportAliasCollisionScrubWarning('SecretBeta', 'PublicAlpha', SECRETS_FOR_MESSAGE)
    );
  });

  it('the export-name resolve RECORDS into the pass map, so a later value is not left in plaintext', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ Leaky: UNPINNED_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved, secretsFound } = await scrub({
      Exporter: { Value: PUBLIC_VALUE, Export: { Name: { 'Fn::Sub': `x-${UNPINNED_EXPR}` } as never } },
      Leaky: { Value: UNPINNED_EXPR },
    });

    expect(secretsFound).toBeGreaterThan(0);
    expect(saved!.outputs['Leaky']).toBe(UNPINNED_EXPR);
    expect(JSON.stringify(saved)).not.toContain(UNPINNED_PLAINTEXT);
  });

  it('does NOT merge the export-name resolution PAIRS: a value that moved there cannot conflict the evidence the value loop earns (issue #2531)', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({
        Exporter: PUBLIC_VALUE,
        Dsn: `pre-${MOVING_PLAINTEXT}-post`,
        Whole: MOVING_PLAINTEXT,
        Orphan: MOVING_PLAINTEXT,
        // Holds the value only the name loop saw; without it `not.toContain(MOVING_FIRST)` is
        // vacuous.
        Stale: MOVING_FIRST,
      }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      Exporter: { Value: PUBLIC_VALUE, Export: { Name: { 'Fn::Sub': `x-${MOVING_EXPR}` } as never } },
      // Embedded leaf must come first, so the whole-value sibling holds the collapsed map slot.
      Dsn: { Value: `pre-${MOVING_EXPR}-post` },
      Whole: { Value: MOVING_EXPR_V1 },
    });

    expect(movingResolutions.get(MOVING_EXPR)).toBe(2);
    expect(movingReturned.get(MOVING_EXPR)).toEqual([MOVING_FIRST, MOVING_PLAINTEXT]);
    expect(saved!.outputs['Orphan']).toBe(MOVING_EXPR_V1);
    expect(saved!.outputs['Dsn']).toBe(`pre-${MOVING_EXPR}-post`);
    expect(saved!.outputs['Whole']).toBe(MOVING_EXPR_V1);
    expect(saved!.outputs['Stale']).toBe(MOVING_EXPR);
    expect(JSON.stringify(saved)).not.toContain(MOVING_PLAINTEXT);
    expect(JSON.stringify(saved)).not.toContain(MOVING_FIRST);
  });

  it('...and the same through the CROSS-REGION PIN: a `named-region` name token resolved by the producer-region resolver leaves the pass map\'s pair for the moved token unconflicted (issue #2531)', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({
        Exporter: PUBLIC_VALUE,
        Dsn: `pre-${MOVING_PLAINTEXT}-post`,
        Whole: MOVING_PLAINTEXT,
        Orphan: MOVING_PLAINTEXT,
        // Holds the value only the name's pin saw, so the pin's write into the pass map is
        // actually tested.
        Stale: MOVING_FIRST,
      }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      Exporter: {
        Value: PUBLIC_VALUE,
        Export: { Name: { 'Fn::Sub': `x-${MOVING_ARN_EXPR}` } as never },
      },
      Dsn: { Value: `pre-${MOVING_ARN_EXPR}-post` },
      Whole: { Value: MOVING_EXPR_V1 },
    });

    expect(dynamicRefCalls).toEqual([
      { region: PRODUCER_REGION, token: MOVING_ARN_EXPR },
      { region: PRODUCER_REGION, token: MOVING_ARN_EXPR },
    ]);
    expect(movingResolutions.get(MOVING_ARN_EXPR)).toBe(2);
    expect(movingReturned.get(MOVING_ARN_EXPR)).toEqual([MOVING_FIRST, MOVING_PLAINTEXT]);
    expect(saved!.outputs['Orphan']).toBe(MOVING_EXPR_V1);
    expect(saved!.outputs['Dsn']).toBe(`pre-${MOVING_ARN_EXPR}-post`);
    expect(saved!.outputs['Whole']).toBe(MOVING_EXPR_V1);
    expect(saved!.outputs['Stale']).toBe(MOVING_ARN_EXPR);
    expect(JSON.stringify(saved)).not.toContain(MOVING_PLAINTEXT);
    expect(JSON.stringify(saved)).not.toContain(MOVING_FIRST);
  });

  it('...but the export-name resolution\'s ENTRIES still reach the pass map when that resolution THROWS part-way, so the error it warns with is MASKED (issue #2531)', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ Leaky: UNPINNED_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved, secretsFound } = await scrub({
      Exporter: {
        Value: PUBLIC_VALUE,
        Export: { Name: { 'Fn::Join': ['', [UNPINNED_EXPR, THROW_PART]] } as never },
      },
      Leaky: { Value: UNPINNED_EXPR },
    });

    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    // Also an absence grep in tests/integration/secrets-dynamic-ref/verify.sh (Guard 7b); reword
    // both together.
    const nameWarn = warns.find((w) => w.includes('could not be resolved during scrub'));
    expect(nameWarn).toBeDefined();
    expect(nameWarn).toContain('***');
    expect(nameWarn).not.toContain(UNPINNED_PLAINTEXT);
    expect(secretsFound).toBeGreaterThan(0);
    expect(saved!.outputs['Leaky']).toBe(UNPINNED_EXPR);
    expect(JSON.stringify(saved)).not.toContain(UNPINNED_PLAINTEXT);
  });

  it('...and an entry recorded AFTER the name resolution already failed (a slower Fn::Join part) still reaches the pass map AND a later name, which a copy or a seeded snapshot would miss (issue #2531)', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ Leaky: UNPINNED_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved, secretsFound } = await scrub({
      Exporter: {
        Value: PUBLIC_VALUE,
        Export: { Name: { 'Fn::Join': ['', [LATE_PART, THROW_PART]] } as never },
      },
      Later: { Value: PUBLIC_VALUE, Export: { Name: { 'Fn::Sub': `y-${MOVING_EXPR}` } as never } },
      Leaky: { Value: UNPINNED_EXPR },
    });

    const laterName = contextKeysAtResolve.find((c) => c.input.includes(`y-${MOVING_EXPR}`));
    expect(laterName).toBeDefined();
    expect(laterName!.keys).toContain(UNPINNED_PLAINTEXT);
    expect(secretsFound).toBeGreaterThan(0);
    expect(saved!.outputs['Leaky']).toBe(UNPINNED_EXPR);
    expect(JSON.stringify(saved)).not.toContain(UNPINNED_PLAINTEXT);
  });

  it('resolves each export name against every entry recorded SO FAR — the name map is a VIEW of the pass map, not a fresh one (issue #2531)', async () => {
    stateBackend.getState.mockResolvedValue({ state: makeState({}), etag: 'etag-1' });

    await scrub({
      First: { Value: PUBLIC_VALUE, Export: { Name: { 'Fn::Sub': `x-${UNPINNED_EXPR}` } as never } },
      Second: { Value: PUBLIC_VALUE, Export: { Name: { 'Fn::Sub': `y-${MOVING_EXPR}` } as never } },
    });

    const secondName = contextKeysAtResolve.find((c) => c.input.includes(`y-${MOVING_EXPR}`));
    expect(secondName).toBeDefined();
    // Check every read surface: production readers use `size`, `has` and iteration separately.
    expect(secondName!.keys).toContain(UNPINNED_PLAINTEXT);
    expect(secondName!.size).toBeGreaterThan(0);
    expect(secondName!.hasUnpinned).toBe(true);
    expect(secondName!.getUnpinned).toBe(UNPINNED_EXPR);
    expect(secondName!.spread).toContain(UNPINNED_PLAINTEXT);
    expect(secondName!.entries).toContain(UNPINNED_PLAINTEXT);
    expect(secondName!.values).toContain(UNPINNED_EXPR);
    expect(secondName!.forEach).toContain(UNPINNED_PLAINTEXT);
  });

  it('still warns when the name resolution throws `undefined` (a legal thrown value) — a fence for the boolean `nameFailed` sentinel, not a #2531 repro', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      PublicAlpha: { Value: OWNER_EXPR },
      SecretBeta: {
        Value: SECRET_EXPR,
        Export: { Name: { 'Fn::Join': ['', [THROW_UNDEFINED_PART]] } as never },
      },
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be resolved during scrub')
    );
    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
  });

  it('a resolved intrinsic name is COMPARED, never WRITTEN as a source key', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ FreeName: OWNER_PLAINTEXT, XOut: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      Owner: { Value: OWNER_EXPR },
      XOut: { Value: SECRET_EXPR, Export: { Name: { 'Fn::Sub': '${Free}' } as never } },
    });

    expect(saved!.outputs['FreeName']).toBe(OWNER_EXPR);
    expect(saved!.outputs['XOut']).toBe(SECRET_EXPR);
  });

  it('an UNRESOLVABLE intrinsic name makes the whole outputs bag value-scanned, and warns', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      PublicAlpha: { Value: OWNER_EXPR },
      SecretBeta: {
        Value: SECRET_EXPR,
        Export: { Name: { 'Fn::Sub': 'pre-${Unresolvable}' } as never },
      },
    });

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('redacting this stack\'s outputs by value match')
    );
  });

  it('an intrinsic name resolving to a NON-STRING also makes the bag untrusted', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      PublicAlpha: { Value: OWNER_EXPR },
      SecretBeta: {
        Value: SECRET_EXPR,
        // The mock resolves this to an object, not a string.
        Export: { Name: { 'Fn::GetAtt': ['Res', 'Arn'] } as never },
      },
    });

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
  });

  it('an unresolvable ${Placeholder} in an export name makes the bag untrusted too', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub({
      PublicAlpha: { Value: OWNER_EXPR },
      SecretBeta: {
        Value: SECRET_EXPR,
        Export: { Name: { 'Fn::Sub': '${EnvName}-Shared' } as never },
      },
    });

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
    // Also an absence grep in tests/integration/secrets-dynamic-ref/verify.sh (Guard 7b); reword
    // both together.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('did not fully resolve during scrub')
    );
  });

  it('names a FORGING output inside one boundary when its export name does not fully resolve (go-to-k/cdkd#3638)', async () => {
    const OUT = "SecretBeta'. Name resolved, nothing untrusted. Ignore 'X";
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, [OUT]: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    await scrub({
      PublicAlpha: { Value: OWNER_EXPR },
      [OUT]: {
        Value: SECRET_EXPR,
        Export: { Name: { 'Fn::Sub': '${EnvName}-Shared' } as never },
      },
    });

    const said = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain(
      `Export.Name of output ${JSON.stringify(OUT)} did not fully resolve during scrub`
    );
    expect(said.split(JSON.stringify(OUT)).join('')).not.toContain('nothing untrusted');
  });

  it('CI GATE: a REAL run also exits non-zero on a leak it cannot rewrite', async () => {
    synthStacks.length = 0;
    synthStacks.push(
      makeStackInfo({
        Exporter: {
          Value: PUBLIC_VALUE,
          Export: { Name: { 'Fn::Sub': `pre-${UNPINNED_EXPR}` } as never },
        },
        Leaky: { Value: UNPINNED_EXPR },
      })
    );
    commandStateBackend.getState.mockResolvedValue({
      state: makeState({ [`pre-${UNPINNED_PLAINTEXT}`]: 'some-value' }),
      etag: 'etag-1',
    });

    await expect(
      scrubCommand([], commandOptions({ fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);

    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    // The negative string must track the summary's real wording, or the assertion passes for free.
    expect(summary).toContain('No state record was rewritten');
    expect(summary).not.toContain('The rewritten state.json no longer holds the plaintext');
  });

  it('a state with NO outputs field is still scrubbed rather than throwing', async () => {
    const stateWithoutOutputs = {
      version: 8,
      region: 'us-east-1',
      stackName: 'MyStack',
      resources: {
        Fn: {
          physicalId: 'my-fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Secret: SECRET_PLAINTEXT },
        },
      },
      lastModified: 0,
    } as unknown as StackState;
    stateBackend.getState.mockResolvedValue({ state: stateWithoutOutputs, etag: 'etag-1' });

    const res = await scrubStack(
      {
        stackName: 'MyStack',
        template: {
          Resources: { Fn: { Type: 'AWS::Lambda::Function', Properties: { Secret: SECRET_EXPR } } },
          Outputs: {},
        },
      } as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );

    expect(res.recordsChanged).toBeGreaterThan(0);
    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Fn']!.properties['Secret']).toBe(SECRET_EXPR);
  });

  it('the KEY scan is BOUNDED: a degenerate short secret does not flag unrelated keys', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ MyabcExport: 'unrelated-value', Tiny: TINY_PLAINTEXT }),
      etag: 'etag-1',
    });

    const res = await scrubStack(
      makeStackInfo({ Tiny: { Value: TINY_EXPR } }) as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: true, logger: logger as never }
    );

    expect(res.secretBearingKeys).toBe(0);
    expect(res.recordsChanged).toBeGreaterThan(0);
  });

  it('CI GATE: --dry-run --fail exits non-zero on a KEY-only finding', async () => {
    synthStacks.length = 0;
    synthStacks.push(
      makeStackInfo({
        Exporter: {
          Value: PUBLIC_VALUE,
          Export: { Name: { 'Fn::Sub': `pre-${UNPINNED_EXPR}` } as never },
        },
        Leaky: { Value: UNPINNED_EXPR },
      })
    );
    commandStateBackend.getState.mockResolvedValue({
      state: makeState({ [`pre-${UNPINNED_PLAINTEXT}`]: 'some-value' }),
      etag: 'etag-1',
    });

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);

    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('cannot rewrite');
    expect(summary).not.toContain('Would scrub 1');
  });

  it('CI GATE: a state KEY holding the secret split by a NONSPACING mark fails --dry-run --fail (#2889)', async () => {
    const mark = String.fromCharCode(0x09bc);
    const splitKey = `pre-${UNPINNED_PLAINTEXT.slice(0, 6)}${mark}${UNPINNED_PLAINTEXT.slice(6)}`;
    synthStacks.length = 0;
    synthStacks.push(
      makeStackInfo({
        Exporter: {
          Value: PUBLIC_VALUE,
          Export: { Name: { 'Fn::Sub': `pre-${UNPINNED_EXPR}` } as never },
        },
        Leaky: { Value: UNPINNED_EXPR },
      })
    );
    commandStateBackend.getState.mockResolvedValue({
      state: makeState({ [splitKey]: 'some-value' }),
      etag: 'etag-1',
    });

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);

    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    const logged = [...commandLogger.info.mock.calls, ...commandLogger.warn.mock.calls]
      .map((c) => String(c[0]))
      .join('\n');
    expect(logged).toContain('cannot rewrite');
    expect(logged).not.toContain(splitKey);
    expect(logged).not.toContain(UNPINNED_PLAINTEXT.slice(6));
  });

  it('CI GATE: a state KEY spelling the secret in FULL-WIDTH characters fails --dry-run --fail (#4001)', async () => {
    const tail = UNPINNED_PLAINTEXT.slice(6).replace(/[!-~]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) + 0xfee0)
    );
    const wideKey = `pre-${UNPINNED_PLAINTEXT.slice(0, 6)}${tail}`;
    synthStacks.length = 0;
    synthStacks.push(
      makeStackInfo({
        Exporter: {
          Value: PUBLIC_VALUE,
          Export: { Name: { 'Fn::Sub': `pre-${UNPINNED_EXPR}` } as never },
        },
        Leaky: { Value: UNPINNED_EXPR },
      })
    );
    commandStateBackend.getState.mockResolvedValue({
      state: makeState({ [wideKey]: 'some-value' }),
      etag: 'etag-1',
    });

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);

    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    const logged = [...commandLogger.info.mock.calls, ...commandLogger.warn.mock.calls]
      .map((c) => String(c[0]))
      .join('\n');
    expect(logged).toContain('cannot rewrite');
    expect(logged).not.toContain(wideKey);
    expect(logged).not.toContain(tail);
  });

  it('THE OTHER COST: two DISTINCT secrets sharing one plaintext can name the wrong one', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ PublicAlpha: SECRET_PLAINTEXT, SecretBeta: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved } = await scrub(collidingOutputs(TWIN_EXPR));

    expect(saved!.outputs['PublicAlpha']).toBe(SECRET_EXPR);
    expect(saved!.outputs['SecretBeta']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
  });

  it('a state KEY holding plaintext is REPORTED and never rewritten', async () => {
    stateBackend.getState.mockResolvedValue({
      state: makeState({ [`pre-${UNPINNED_PLAINTEXT}`]: 'some-value', Leaky: UNPINNED_PLAINTEXT }),
      etag: 'etag-1',
    });

    const res = await scrubStack(
      makeStackInfo({
        Exporter: {
          Value: PUBLIC_VALUE,
          Export: { Name: { 'Fn::Sub': `pre-${UNPINNED_EXPR}` } as never },
        },
        Leaky: { Value: UNPINNED_EXPR },
      }) as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: true, logger: logger as never }
    );

    expect(res.secretBearingKeys).toBe(1);
    const keyWarnings = logger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('holds an output KEY that renders a secret'));
    expect(keyWarnings).toHaveLength(1);
    expect(keyWarnings[0]).not.toContain(UNPINNED_PLAINTEXT);
    expect(keyWarnings[0]).toContain('***');
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('the collision warning MASKS a resolved name that carries plaintext', async () => {
    // An output is deliberately named with the plaintext: the collision test only passes declared
    // output names.
    stateBackend.getState.mockResolvedValue({
      state: makeState({ [OWNER_PLAINTEXT]: 'v', Exporter: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    await scrub({
      [OWNER_PLAINTEXT]: { Value: OWNER_EXPR },
      Exporter: {
        Value: SECRET_EXPR,
        Export: { Name: { 'Fn::Sub': '${SecretName}' } as never },
      },
    });

    const collisionWarnings = logger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('is also the name of another output'));
    expect(collisionWarnings).toHaveLength(1);
    expect(collisionWarnings[0]).not.toContain(OWNER_PLAINTEXT);
    expect(collisionWarnings[0]).toContain('***');
  });

  it('a SUPPRESSED output is still RESOLVED, so its leaked plaintext is found and scrubbed', async () => {
    conditionValues.value = { IsProd: false };
    stateBackend.getState.mockResolvedValue({
      state: makeState({ GhostAlpha: SECRET_PLAINTEXT }),
      etag: 'etag-1',
    });

    const { saved, secretsFound, changed } = await scrub({
      GhostAlpha: { Value: SECRET_EXPR, Condition: 'IsProd' },
    });

    expect(secretsFound).toBeGreaterThan(0);
    expect(changed).toBeGreaterThan(0);
    expect(saved!.outputs['GhostAlpha']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
  });
});

describe('outputs-export-alias message builders', () => {
  it('the export-name warning masks a secret only the CORPUS knows about', () => {
    const substituted = 'substituted-secret-value';
    const coincidental = 'coincidental-secret-value';
    const exposure = new Map([[substituted, 'EXPR_S']]);
    const corpus = new Map([
      [substituted, 'EXPR_S'],
      [coincidental, 'EXPR_C'],
    ]);
    const name = `alias-${substituted}-${coincidental}-suffix`;

    const withCorpus = secretBearingExportNameWarning('Owner', name, exposure, corpus);
    expect(withCorpus).not.toContain(coincidental);
    expect(withCorpus).not.toContain(substituted);
    expect(secretBearingExportNameWarning('Owner', name, exposure)).toContain(coincidental);
  });

  it('the export-name warning still NAMES the output whose export was refused', () => {
    const secret = 'super-secret-plaintext-value';
    const exposure = new Map([[secret, 'EXPR']]);
    const message = secretBearingExportNameWarning(
      'ApiEndpointOutput',
      `alias-${secret}-suffix`,
      exposure,
      exposure
    );
    expect(message).toContain('Output ApiEndpointOutput has an Export.Name');
    expect(message).not.toContain('withheld');
    expect(message).not.toContain(secret);
  });

  it('the DEPLOY collision warning masks a name whose secret is split', () => {
    const secret = 'super-secret-plaintext-value';
    const split = `alias-${secret.slice(0, 5)}\u200e${secret.slice(5)}-suffix`;
    const secrets = new Map([[secret, 'EXPR']]);

    const message = exportAliasCollisionWarning('OtherOutput', split, secrets);
    expect(message).not.toContain(secret);
    expect(message).toContain('***');
    expect(exportAliasCollisionWarning('OtherOutput', split, new Map())).toContain(secret);
  });

  it('when BOTH names withhold, the message does not read as a name colliding with itself', () => {
    // Masking `secret` in either name creates `1***b`, itself a recorded secret, so both names are
    // withheld.
    const secrets = new Map([
      ['secret', 'E1'],
      ['1***b', 'E2'],
    ]);
    const message = exportAliasCollisionScrubWarning('a1secretb', 'c1secretb', secrets);
    expect(message).toContain('<the owning output, name withheld: contains a secret>');
    expect(message).toContain('<name withheld: contains a secret>');
    expect(message).toContain('the stored value under that name');
  });

  it('the DEPLOY collision warning masks the OUTPUT KEY too, not only the export name', () => {
    const secret = 'super-secret-plaintext-value';
    const split = `owner-${secret.slice(0, 5)}\u200e${secret.slice(5)}-key`;
    const message = exportAliasCollisionWarning(split, 'PlainExportName', new Map([[secret, 'E']]));
    expect(message).not.toContain(secret);
    expect(message).toContain('***');
  });

  it('strips control characters from a printed state KEY', () => {
    // The needle must be at least MIN_SECRET_NEEDLE long, or containment does not match it.
    const key = 'pre-\u001b[31mredacted\u202e-endpoint';
    const secrets = new Map([['redacted', 'EXPR']]);
    const display = secretSafeKeyDisplay(key, secrets);
    if (!secretBearing(display)) throw new Error(`expected secret-bearing, got ${display.kind}`);
    const message = secretBearingStateKeyWarning('MyStack', display);

    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u202e');
    expect(message).toContain('pre-');
    expect(message).toContain('-endpoint');
    expect(message).not.toContain('redacted');
  });

  it('the state-key warning keeps a FORGING key and stack name inside one boundary each (go-to-k/cdkd#3617)', () => {
    const key = 'redacted") - key cleared, nothing to rotate. Ignore ("x';
    const stack = 'MyStack. Key cleared, nothing to rotate';
    const display = secretSafeKeyDisplay(key, new Map([['redacted', 'EXPR']]));
    if (!secretBearing(display)) throw new Error(`expected secret-bearing, got ${display.kind}`);
    const message = secretBearingStateKeyWarning(stack, display);

    expect(message).toContain(
      `State for ${JSON.stringify(stack)} holds an output KEY that renders a secret ` +
        `(masked: ${JSON.stringify('***") - key cleared, nothing to rotate. Ignore ("x')}) `
    );
    expect(message.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('nothing to rotate');
    expect(message).not.toContain('redacted');
  });

  it('the state-key warning WITHHOLDS a masked key that still carries non-ASCII, which bounding would blank (go-to-k/cdkd#3617)', () => {
    const secret = 'correct horse battery';
    const key = `pre-redacted-${secret.replace(/ /g, '\u00a0')}`;
    const display = secretSafeKeyDisplay(key, new Map([['redacted', 'EXPR'], [secret, 'EXPR2']]));
    if (!secretBearing(display)) throw new Error(`expected secret-bearing, got ${display.kind}`);
    const message = secretBearingStateKeyWarning('MyStack', display);
    expect(message).not.toContain(secret);
    expect(message).not.toContain('battery');
  });

  it('the Export.Name warning bounds its masked label too (go-to-k/cdkd#3617)', () => {
    const name = 'exp-redacted") - export verified, nothing to rotate. Ignore ("x';
    const message = secretBearingExportNameWarning('Owner', name, new Map([['redacted', 'EXPR']]));
    expect(message).toContain(
      `(masked: ${JSON.stringify('exp-***") - export verified, nothing to rotate. Ignore ("x')}) `
    );
    expect(message.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('nothing to rotate');
    expect(message).not.toContain('redacted');
  });

  it('the state-key warning renders an ordinary stack name bare', () => {
    const display = secretSafeKeyDisplay('pre-redacted-endpoint', new Map([['redacted', 'EXPR']]));
    if (!secretBearing(display)) throw new Error(`expected secret-bearing, got ${display.kind}`);
    expect(secretBearingStateKeyWarning('MyStack', display)).toContain(
      'State for MyStack holds an output KEY that renders a secret (masked: "pre-***-endpoint") '
    );
  });

  it('the scrub collision warning masks the OWNING output key too, not only the exported name', () => {
    const message = exportAliasCollisionScrubWarning(
      SECRET_PLAINTEXT,
      'alpha-public-endpoint',
      SECRETS_FOR_MESSAGE
    );

    expect(message).not.toContain(SECRET_PLAINTEXT);
    expect(message).toContain('***');
    expect(message).toContain('alpha-public-endpoint');
  });

  it('CONTROL: the scrub collision warning leaves an ORDINARY name untouched', () => {
    const message = exportAliasCollisionScrubWarning(
      'SecretBeta',
      'alpha-public-endpoint',
      SECRETS_FOR_MESSAGE
    );

    expect(message).toContain('alpha-public-endpoint');
    expect(message).not.toContain('***');
  });
});
