import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState, ResourceState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';
import type { AbandonedResolution } from '../../../../src/deployment/intrinsic-function-resolver.js';

const LIVE_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
const LIVE_PLAINTEXT = 'the-real-resolved-db-password';
const DEAD_EXPR = '{{resolve:ssm-secure:/deleted/param}}';

/**
 * The mock must throw when no bag is passed, so a scrub that stops opting in fails instead of
 * passing.
 */
vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../../src/deployment/intrinsic-function-resolver.js')
  >()),
  IntrinsicFunctionResolver: vi.fn(() => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
    resolve: vi.fn().mockImplementation((value: unknown, ctx: ResolveCtx) => {
      if (resolveImpl !== undefined) return resolveImpl(value, ctx);
      const dead = (): Error =>
        Object.assign(new Error('Parameter /deleted/param not found.'), {
          name: 'ParameterNotFound',
        });
      let aborted: Error | undefined;
      const walkLeaf = (leaf: string): string => {
        let out = '';
        for (const token of leaf.split(/(\{\{resolve:[^}]*\}\})/)) {
          if (aborted !== undefined) return leaf;
          if (token === DEAD_EXPR) {
            if (ctx.abandonedResolutions === undefined) {
              aborted = dead();
              return leaf;
            }
            ctx.abandonedResolutions.push({
              unit: 'token',
              subject: DEAD_EXPR,
              message: 'Parameter /deleted/param not found.',
              error: dead(),
              carriedDynamicReference: true,
              carriedFetchableReference: true,
            });
            out += token;
          } else if (token === LIVE_EXPR) {
            ctx.recordedSecretValues?.set(LIVE_PLAINTEXT, LIVE_EXPR);
            out += LIVE_PLAINTEXT;
          } else {
            out += token;
          }
        }
        return out;
      };
      const walk = (v: unknown): unknown => {
        if (typeof v === 'string') return v.includes('{{resolve:') ? walkLeaf(v) : v;
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') {
          const out: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
          return out;
        }
        return v;
      };
      const resolved = walk(value);
      return aborted === undefined ? Promise.resolve(resolved) : Promise.reject(aborted);
    }),
  })),
}));

interface ResolveCtx {
  recordedSecretValues?: Map<string, string>;
  abandonedResolutions?: AbandonedResolution[];
}

let resolveImpl: ((value: unknown, ctx: ResolveCtx) => Promise<unknown>) | undefined;

import { scrubStack } from '../../../../src/cli/commands/scrub.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/**
 * Both references must share ONE leaf: properties resolve separately, so two would pass even
 * without the opt-in.
 */
const MIXED_LEAF = `${DEAD_EXPR}/${LIVE_EXPR}`;

function stackInfo(): { stackName: string; template: CloudFormationTemplate } {
  return {
    stackName: 'MyStack',
    template: {
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: {
            DBInstanceIdentifier: 'app-db',
            MasterUserPassword: MIXED_LEAF,
          },
        },
      },
    } as CloudFormationTemplate,
  };
}

function stateWithStoredPlaintext(): StackState {
  const db: ResourceState = {
    physicalId: 'app-db',
    resourceType: 'AWS::RDS::DBInstance',
    properties: {
      DBInstanceIdentifier: 'app-db',
      MasterUserPassword: `${DEAD_EXPR}/${LIVE_PLAINTEXT}`,
    },
  };
  return {
    version: 10,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources: { Db: db },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

describe('cdkd scrub opts in to per-unit recovery (go-to-k/cdkd#3181 / go-to-k/cdkd#3218)', () => {
  let stateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    purgeNoncurrentVersions: ReturnType<typeof vi.fn>;
  };
  let lockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    listRetiringExports: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveImpl = undefined;
    stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
    };
    lockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
  });

  async function scrub(): Promise<StackState | undefined> {
    stateBackend.getState.mockResolvedValue({ state: stateWithStoredPlaintext(), etag: 'etag-1' });
    await scrubStack(stackInfo() as never, 'us-east-1', stateBackend as never, lockManager as never, {
      dryRun: false,
      logger: logger as never,
    });
    const call = stateBackend.saveState.mock.calls.at(-1);
    return call ? (call[2] as StackState) : undefined;
  }

  it('redacts the reference sitting BESIDE an unfetchable one', async () => {
    const saved = await scrub();

    const stored = String(
      (saved?.resources?.['Db'] as ResourceState | undefined)?.properties?.['MasterUserPassword']
    );
    expect(
      stored,
      'the live reference sits AFTER an unfetchable one in the same leaf, so before scrub opted ' +
        'in to the recovery the token loop aborted, its needle was never recorded, and this ' +
        'stored plaintext survived a scrub that reported success (go-to-k/cdkd#3181).'
    ).not.toContain(LIVE_PLAINTEXT);
    expect(stored).toContain(LIVE_EXPR);
  });

  it('still reports the abandoned unit rather than going quiet about it', async () => {
    await scrub();

    const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(
      warned,
      'recovery bought the needle by going SILENT about the reference nobody fetched — so ' +
        '`--dry-run --fail` would exit 0 over it, undoing go-to-k/cdkd#3160.'
    ).toMatch(/scan|abandon|unverifiab/i);
  });

  it('gates on a real fetch failure recorded BEHIND a template-shape one', async () => {
    stateBackend.getState.mockResolvedValue({ state: stateWithStoredPlaintext(), etag: 'etag-1' });
    resolveImpl = (value: unknown, ctx: ResolveCtx) => {
      if (typeof value !== 'string' || !value.includes('{{resolve:')) return Promise.resolve(value);
      ctx.abandonedResolutions?.push(
        {
          unit: 'key',
          subject: 'A',
          message: 'Ref NoSuchThing not found',
          error: new Error('Ref NoSuchThing not found'),
          carriedDynamicReference: false,
          carriedFetchableReference: false,
        },
        {
          unit: 'token',
          subject: DEAD_EXPR,
          message: 'Parameter /deleted/param not found.',
          error: Object.assign(new Error('Parameter /deleted/param not found.'), {
            name: 'ParameterNotFound',
          }),
          carriedDynamicReference: true,
          carriedFetchableReference: true,
        }
      );
      return Promise.resolve({});
    };

    const res = await scrubStack(
      stackInfo() as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );

    expect(
      res.unverifiableLeaves,
      'a genuinely unfetched reference recorded AFTER a template-shape failure did not gate, so ' +
        '`cdkd scrub --dry-run --fail` would exit 0 over the plaintext behind it.'
    ).toBe(1);
  });

  it('does NOT gate on an abandoned key that carries no reference of its own', async () => {
    stateBackend.getState.mockResolvedValue({ state: stateWithStoredPlaintext(), etag: 'etag-1' });
    resolveImpl = (value: unknown, ctx: ResolveCtx) => {
      if (typeof value !== 'string' || !value.includes('{{resolve:')) return Promise.resolve(value);
      ctx.abandonedResolutions?.push({
        unit: 'key',
        subject: 'A',
        message: 'Ref NoSuchThing not found',
        error: new Error('Ref NoSuchThing not found'),
        carriedDynamicReference: false,
        carriedFetchableReference: false,
      });
      return Promise.resolve({});
    };

    const res = await scrubStack(
      stackInfo() as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );

    expect(res.unverifiableLeaves).toBe(0);
  });

  it('opts in on the ORPHAN-record walk too, not only on resource properties', async () => {
    // Keep the template reference-free, or the resource pass learns the needle and the orphan
    // walk's opt-in goes untested.
    const state = stateWithStoredPlaintext();
    state.resources = {};
    (state as unknown as { orphans: unknown[] }).orphans = [
      {
        logicalId: 'Gone',
        state: {
          physicalId: 'gone-phys',
          resourceType: 'AWS::RDS::DBInstance',
          properties: {
            ConnectionTemplate: MIXED_LEAF,
            MasterUserPassword: LIVE_PLAINTEXT,
          },
        },
      },
    ];
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });

    await scrubStack(
      { stackName: 'MyStack', template: { Resources: {} } } as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );

    const saved = stateBackend.saveState.mock.calls.at(-1)?.[2] as
      | { orphans?: Array<{ state: { properties: Record<string, unknown> } }> }
      | undefined;
    // Premise: without saved orphans `String(undefined)` holds no plaintext and the assertion
    // below passes vacuously.
    expect(
      saved?.orphans,
      'no orphan record reached saveState -- with no needle learned there is nothing to redact, ' +
        'so scrub saves nothing.'
    ).toHaveLength(1);
    const stored = String(saved?.orphans?.[0]?.state.properties['MasterUserPassword']);
    expect(
      stored,
      'the orphan record kept its stored plaintext: the orphan walk abandoned at the dead ' +
        'reference and never recorded a needle for the live one behind it. Nothing else in the ' +
        'run resolves this record, so only its own opt-in can learn that needle.'
    ).not.toContain(LIVE_PLAINTEXT);
  });

  it('opts in on the output-VALUE pass too', async () => {
    const state = stateWithStoredPlaintext();
    state.resources = {};
    state.outputs = { Conn: LIVE_PLAINTEXT };
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });

    await scrubStack(
      {
        stackName: 'MyStack',
        template: { Resources: {}, Outputs: { Conn: { Value: MIXED_LEAF } } },
      } as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );

    const saved = stateBackend.saveState.mock.calls.at(-1)?.[2] as
      | { outputs?: Record<string, unknown> }
      | undefined;
    expect(
      saved?.outputs,
      'no state reached saveState -- with no needle learned there is nothing to redact.'
    ).toBeDefined();
    expect(
      saved?.outputs?.['Conn'],
      "the output was not redacted onto its own expression: the output-VALUE pass either " +
        'abandoned at the dead reference and never recorded a needle for the live one behind ' +
        'it, or rewrote the key to something the template did not produce.'
    ).toBe(LIVE_EXPR);
  });

  it('WARNS without gating for a unit whose reference could never be fetched', async () => {
    stateBackend.getState.mockResolvedValue({ state: stateWithStoredPlaintext(), etag: 'etag-1' });
    resolveImpl = (value: unknown, ctx: ResolveCtx) => {
      if (typeof value !== 'string' || !value.includes('{{resolve:')) {
        return Promise.resolve(value);
      }
      ctx.abandonedResolutions?.push({
        unit: 'token',
        subject: '{{resolve:ssm-secure:/app/${Unbound}}}',
        message: 'key ${Unbound} not found',
        error: new Error('key ${Unbound} not found'),
        carriedDynamicReference: true,
        carriedFetchableReference: false,
      });
      return Promise.resolve(value);
    };

    const res = await scrubStack(
      stackInfo() as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );

    expect(
      res.unverifiableLeaves,
      'an unfetchable reference GATED the exit code. Nothing an operator can do makes it ' +
        'fetchable, so gating on it reds healthy stacks permanently.'
    ).toBe(0);
    const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(
      warned,
      'the abandonment went unsaid. It does not gate, but an operator still needs to see that ' +
        'the scan was cut short — silence is reserved for a unit carrying no reference at all.'
    ).toMatch(/scan|abandon|cut short/i);
  });

  it('does not leak a resolved plaintext into the warn or debug lines', async () => {
    await scrub();

    for (const call of [...logger.warn.mock.calls, ...logger.debug.mock.calls]) {
      expect(String(call[0])).not.toContain(LIVE_PLAINTEXT);
    }
  });
});
