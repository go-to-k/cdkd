import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState, ResourceState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate, TemplateOutput } from '../../../../src/types/resource.js';

/** SECRET_EXPR deliberately contains `prod` (ENV_PLAINTEXT) for the double-scan case. */
const SECRET_PLAINTEXT = 'the-real-resolved-db-password';
const SECRET_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
/** ENV_PLAINTEXT is 4 chars: exactly the needle floor. */
const ENV_PLAINTEXT = 'prod';
const ENV_EXPR = '{{resolve:ssm:/app/env}}';
const SHARED_PLAINTEXT = 'shared-collision-plaintext';
const OUTPUT_SHARED_EXPR = '{{resolve:secretsmanager:app/shared:SecretString:token:AWSCURRENT}}';
const RESOURCE_SHARED_EXPR = '{{resolve:secretsmanager:app/shared-res:SecretString:token:AWSCURRENT}}';
/** Must stay below MIN_NEEDLE_LENGTH (4). */
const SHORT_PLAINTEXT = 'ab1';
const SHORT_EXPR = '{{resolve:secretsmanager:app/pin:SecretString:pin}}';
/** Must be exactly MIN_NEEDLE_LENGTH. */
const FLOOR_PLAINTEXT = 'ab12';
const FLOOR_EXPR = '{{resolve:secretsmanager:app/floor:SecretString:pin}}';
const PUBLIC_VALUE = 'app-public-endpoint.example.com';

const RESOLVES: Record<string, string> = {
  [SECRET_EXPR]: SECRET_PLAINTEXT,
  [ENV_EXPR]: ENV_PLAINTEXT,
  [OUTPUT_SHARED_EXPR]: SHARED_PLAINTEXT,
  [RESOURCE_SHARED_EXPR]: SHARED_PLAINTEXT,
  [SHORT_EXPR]: SHORT_PLAINTEXT,
  [FLOOR_EXPR]: FLOOR_PLAINTEXT,
};

// Keep the spread: `scrub.ts` also imports pure helpers from this module.
vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/deployment/intrinsic-function-resolver.js')>()),
  IntrinsicFunctionResolver: vi.fn(() => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
    resolve: vi
      .fn()
      .mockImplementation((value: unknown, ctx: { recordedSecretValues?: Map<string, string> }) => {
        const walk = (v: unknown): unknown => {
          if (typeof v === 'string' && RESOLVES[v] !== undefined) {
            ctx.recordedSecretValues?.set(RESOLVES[v]!, v);
            return RESOLVES[v]!;
          }
          if (Array.isArray(v)) return v.map(walk);
          if (v && typeof v === 'object') {
            const keys = Object.keys(v as Record<string, unknown>);
            // Like the real `resolveSub`, keep an unresolvable `${Foo}` in the string instead of
            // throwing.
            if (keys.length === 1 && keys[0] === 'Fn::Sub') {
              return (v as Record<string, unknown>)['Fn::Sub'];
            }
            const out: Record<string, unknown> = {};
            for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
            return out;
          }
          return v;
        };
        return Promise.resolve(walk(value));
      }),
  })),
}));

import { scrubStack } from '../../../../src/cli/commands/scrub.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

interface StackOpts {
  /** `null` = an ordinary literal. */
  resourceSecret?: string | null;
  extraResourceSecrets?: Record<string, string>;
}

function makeStackInfo(
  outputs: Record<string, TemplateOutput>,
  opts: StackOpts = {}
): { stackName: string; template: CloudFormationTemplate } {
  const resourceSecret = opts.resourceSecret === undefined ? SECRET_EXPR : opts.resourceSecret;
  return {
    stackName: 'MyStack',
    template: {
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: {
            DBInstanceIdentifier: 'app-db',
            MasterUserPassword: resourceSecret ?? 'a-literal-password',
            ...(opts.extraResourceSecrets ?? {}),
          },
        },
      },
      Outputs: outputs,
    } as CloudFormationTemplate,
  };
}

function dbRecord(masterPassword: unknown): ResourceState {
  return {
    physicalId: 'app-db',
    resourceType: 'AWS::RDS::DBInstance',
    properties: { DBInstanceIdentifier: 'app-db', MasterUserPassword: masterPassword },
  };
}

function makeState(
  outputs: Record<string, unknown> | undefined,
  masterPassword: unknown = SECRET_EXPR
): StackState {
  return {
    version: 8,
    region: 'us-east-1',
    stackName: 'MyStack',
    resources: { Db: dbRecord(masterPassword) },
    // `outputs` can be absent at runtime; the absent-bag cases need that.
    outputs: outputs as StackState['outputs'],
    lastModified: 0,
  };
}

describe('cdkd scrub - a stored output key the template cannot account for (issue #2005)', () => {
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
    state: StackState,
    outputs: Record<string, TemplateOutput>,
    opts: StackOpts & { dryRun?: boolean } = {}
  ): Promise<{ saved: StackState | undefined; changed: number }> {
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });
    const res = await scrubStack(
      makeStackInfo(outputs, opts) as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: opts.dryRun ?? false, logger: logger as never }
    );
    const call = stateBackend.saveState.mock.calls.at(-1);
    return { saved: call ? (call[2] as StackState) : undefined, changed: res.recordsChanged };
  }

  it('REWRITES a stored output the template no longer declares onto its own expression', async () => {
    const { saved, changed } = await scrub(makeState({ DbPassword: SECRET_PLAINTEXT }), {});

    expect(saved!.outputs['DbPassword']).toBe(SECRET_EXPR);
    expect(saved!.outputs['DbPassword']).not.toBe(SECRET_PLAINTEXT);
    expect(JSON.stringify(saved!.outputs)).not.toContain(SECRET_PLAINTEXT);
    expect(changed).toBeGreaterThan(0);
  });

  it('REWRITES a deleted output whose stored value merely EMBEDS the plaintext', async () => {
    const { saved } = await scrub(
      makeState({ DbUrl: `postgres://admin:${SECRET_PLAINTEXT}@app-db:5432/app` }),
      {}
    );

    expect(saved!.outputs['DbUrl']).toBe(`postgres://admin:${SECRET_EXPR}@app-db:5432/app`);
    expect(JSON.stringify(saved!.outputs)).not.toContain(SECRET_PLAINTEXT);
  });

  it('REWRITES a plaintext that sits inside a `{{resolve:...}}` span of an unresolvable service (issue #2743)', async () => {
    const { saved, changed } = await scrub(
      makeState({
        Whole: `{{resolve:${SECRET_PLAINTEXT}}}`,
        Embedded: `x-{{resolve:${SECRET_PLAINTEXT}}}-y`,
      }),
      {}
    );

    expect(saved!.outputs['Whole']).toBe(`{{resolve:${SECRET_EXPR}}}`);
    expect(saved!.outputs['Embedded']).toBe(`x-{{resolve:${SECRET_EXPR}}}-y`);
    expect(JSON.stringify(saved!.outputs)).not.toContain(SECRET_PLAINTEXT);
    expect(changed).toBeGreaterThan(0);
  });

  it('REWRITES a deleted output nested inside an OBJECT-valued stored output', async () => {
    const { saved } = await scrub(
      makeState({
        DeletedConn: { url: `postgres://admin:${SECRET_PLAINTEXT}@app-db`, port: 5432 },
      }),
      {}
    );

    expect(saved!.outputs['DeletedConn']).toEqual({
      url: `postgres://admin:${SECRET_EXPR}@app-db`,
      port: 5432,
    });
    expect(JSON.stringify(saved!.outputs)).not.toContain(SECRET_PLAINTEXT);
  });

  it('runs BOTH passes in one scrub: a DECLARED output is positioned, a deleted one value-matched', async () => {
    const state = makeState({ Endpoint: SECRET_PLAINTEXT, DbPassword: SECRET_PLAINTEXT });
    const { saved } = await scrub(state, { Endpoint: { Value: SECRET_EXPR } });

    expect(saved!.outputs['Endpoint']).toBe(SECRET_EXPR);
    expect(saved!.outputs['DbPassword']).toBe(SECRET_EXPR);
  });

  it('does NOT splice a union needle INTO the expression the positioning pass inserted', async () => {
    const state = makeState({ DbUrl: `postgres://admin:${SECRET_PLAINTEXT}@app-db:5432/app` });
    const { saved } = await scrub(
      state,
      {
        DbPassword: { Value: SECRET_EXPR },
      },
      // `prod` occurs inside the db expression; without this needle a double scan goes undetected.
      { extraResourceSecrets: { EnvName: ENV_EXPR } }
    );

    expect(saved!.outputs['DbUrl']).toBe(`postgres://admin:${SECRET_EXPR}@app-db:5432/app`);
    expect(saved!.outputs['DbUrl']).not.toContain(ENV_EXPR);
    expect(JSON.stringify(saved!.outputs)).not.toContain(SECRET_PLAINTEXT);
  });

  it('prefers the OUTPUT expression when an output and a resource resolve one plaintext', async () => {
    const state = makeState({ DeletedShared: SHARED_PLAINTEXT });
    const { saved } = await scrub(
      state,
      { Shared: { Value: OUTPUT_SHARED_EXPR } },
      { extraResourceSecrets: { SharedToken: RESOURCE_SHARED_EXPR } }
    );

    expect(saved!.outputs['DeletedShared']).toBe(OUTPUT_SHARED_EXPR);
    expect(saved!.outputs['DeletedShared']).not.toBe(RESOURCE_SHARED_EXPR);
  });

  it('keeps the POSITIONED value for a non-scalar the union scan cannot match', async () => {
    const state = makeState({ DeletedList: [SHORT_PLAINTEXT, PUBLIC_VALUE] });
    const { saved } = await scrub(state, { Pin: { Value: SHORT_EXPR } });

    expect(saved!.outputs['DeletedList']).toEqual([SHORT_EXPR, PUBLIC_VALUE]);
    expect(JSON.stringify(saved!.outputs)).not.toContain(SHORT_PLAINTEXT);
  });

  it('still repairs a SCALAR unaccounted key holding a sub-floor OUTPUT secret (the floor narrows nothing)', async () => {
    const state = makeState({ DeletedPin: SHORT_PLAINTEXT });
    const { saved } = await scrub(state, { Pin: { Value: SHORT_EXPR } });

    expect(saved!.outputs['DeletedPin']).toBe(SHORT_EXPR);
    expect(JSON.stringify(saved!.outputs)).not.toContain(SHORT_PLAINTEXT);
  });

  it('does NOT use a plaintext shorter than the needle floor as a cross-resource needle', async () => {
    const state = makeState({ DeletedPin: SHORT_PLAINTEXT });
    const { saved, changed } = await scrub(
      state,
      {},
      { extraResourceSecrets: { Pin: SHORT_EXPR } }
    );

    expect(saved!.outputs).not.toHaveProperty('DeletedPin');
    expect(JSON.stringify(saved!.outputs)).not.toContain(SHORT_EXPR);
    expect(changed).toBe(1);
  });

  it('DOES use a plaintext exactly at the needle floor', async () => {
    const state = makeState({ DeletedPin: FLOOR_PLAINTEXT });
    const { saved } = await scrub(state, {}, { extraResourceSecrets: { Pin: FLOOR_EXPR } });

    expect(saved!.outputs['DeletedPin']).toBe(FLOOR_EXPR);
  });

  it('walks past the `totalSecrets === 0` early return with an EMPTY union when every secret is sub-floor', async () => {
    // The resource assertion proves the run got past the `totalSecrets === 0` early return.
    const state = makeState({ DeletedPin: SHORT_PLAINTEXT }, SHORT_PLAINTEXT);
    const { saved } = await scrub(state, {}, { resourceSecret: SHORT_EXPR });

    expect(saved!.resources['Db']!.properties['MasterUserPassword']).toBe(SHORT_EXPR);
    expect(saved!.outputs).not.toHaveProperty('DeletedPin');
    expect(JSON.stringify(saved!.outputs)).not.toContain(SHORT_EXPR);
  });

  it('REPAIRS a stored key whose `Export.Name` did not fully resolve', async () => {
    const state = makeState({ 'prefix-${Foo}': SECRET_PLAINTEXT });
    const { saved } = await scrub(state, {
      Endpoint: { Value: PUBLIC_VALUE, Export: { Name: { 'Fn::Sub': 'prefix-${Foo}' } as never } },
    });

    expect(saved!.outputs['prefix-${Foo}']).toBe(SECRET_EXPR);
  });

  it('never REWRITES a stored output matching NO recorded secret onto an expression', async () => {
    const { saved } = await scrub(
      makeState({ DeletedEndpoint: PUBLIC_VALUE, DbPassword: SECRET_PLAINTEXT }),
      {}
    );

    expect(saved!.outputs).not.toHaveProperty('DeletedEndpoint');
    expect(saved!.outputs['DbPassword']).toBe(SECRET_EXPR);
  });

  it('leaves the plaintext untouched when nothing recorded it this run (OUTCOME only - fences no guard)', async () => {
    const state = makeState({ DbPassword: SECRET_PLAINTEXT }, 'a-literal-password');
    const { saved, changed } = await scrub(state, {}, { resourceSecret: null });

    expect(saved).toBeUndefined();
    expect(changed).toBe(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(state.outputs['DbPassword']).toBe(SECRET_PLAINTEXT);
  });

  it('does NOT rewrite a DECLARED output whose literal coincides with a resource secret', async () => {
    const state = makeState({ Coincidence: SECRET_PLAINTEXT });
    const { saved, changed } = await scrub(state, { Coincidence: { Value: SECRET_PLAINTEXT } });

    expect(saved?.outputs['Coincidence'] ?? state.outputs['Coincidence']).toBe(SECRET_PLAINTEXT);
    expect(changed).toBe(0);
  });

  it('does NOT rewrite an EXPORT alias key of a surviving output', async () => {
    const state = makeState({ Endpoint: SECRET_PLAINTEXT, 'MyStack-Endpoint': SECRET_PLAINTEXT });
    const { saved, changed } = await scrub(state, {
      Endpoint: { Value: PUBLIC_VALUE, Export: { Name: 'MyStack-Endpoint' } },
    });

    expect(saved?.outputs['MyStack-Endpoint'] ?? state.outputs['MyStack-Endpoint']).toBe(
      SECRET_PLAINTEXT
    );
    expect(changed).toBe(0);
  });

  it('scrubs a state record that has NO outputs bag at all', async () => {
    const state = makeState(undefined, SECRET_PLAINTEXT);
    const { saved, changed } = await scrub(state, {});

    expect(changed).toBeGreaterThan(0);
    expect(saved!.resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
    expect(saved!.outputs).toBeUndefined();
  });

  it('scrubs a record with NO outputs bag while the template DOES declare outputs', async () => {
    // The declared output makes `outputSecrets` non-empty, so both outputs passes run with an
    // absent bag.
    const state = makeState(undefined, SECRET_PLAINTEXT);
    const { saved, changed } = await scrub(state, { DbPassword: { Value: SECRET_EXPR } });

    expect(changed).toBeGreaterThan(0);
    expect(saved!.resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
    expect(saved!.outputs).toBeUndefined();
  });

  it('under --dry-run reports the repair without taking the lock or writing state', async () => {
    const state = makeState({ DbPassword: SECRET_PLAINTEXT });
    const { saved, changed } = await scrub(state, {}, { dryRun: true });

    expect(changed).toBeGreaterThan(0);
    expect(saved).toBeUndefined();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(lockManager.acquireLockWithRetry).not.toHaveBeenCalled();
    expect(state.outputs['DbPassword']).toBe(SECRET_PLAINTEXT);
  });
});
