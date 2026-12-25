import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

const SECRET_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';
const SECRET_PLAINTEXT = 'the-real-resolved-db-password';
/** A second, distinct secret so one row's needle map can be told apart from another's. */
const OTHER_EXPR = '{{resolve:secretsmanager:prod/api:SecretString:token}}';
const OTHER_PLAINTEXT = 'the-real-resolved-api-token';
/**
 * No other source in the run may know this secret, or the union of needles hides a lost per-row
 * map.
 */
const ROW_ONLY_EXPR = '{{resolve:secretsmanager:prod/legacy:SecretString:key}}';
const ROW_ONLY_PLAINTEXT = 'the-real-resolved-legacy-key';
/**
 * Same plaintext as `ROW_ONLY_PLAINTEXT` on purpose: the union keeps one expression, so only
 * per-row lookup is right.
 */
const COLLIDING_EXPR = '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:111122223333:secret:prod/legacy-AbCdEf:SecretString:key}}';
const RESOLVES: Record<string, string> = {
  [SECRET_EXPR]: SECRET_PLAINTEXT,
  [OTHER_EXPR]: OTHER_PLAINTEXT,
  [ROW_ONLY_EXPR]: ROW_ONLY_PLAINTEXT,
  [COLLIDING_EXPR]: ROW_ONLY_PLAINTEXT,
};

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
import { STATE_RESOURCES_MALFORMED } from '../../../../src/state/malformed-resources-bag.js';

const REGION = 'us-east-1';
const STACK = 'MyStack';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/**
 * Stored `outputs` hold the plaintext so a real run has a change to make and reaches the write
 * gate.
 */
const stackInfo = {
  stackName: STACK,
  template: {
    Resources: {
      Db: {
        Type: 'AWS::RDS::DBInstance',
        Properties: { DBInstanceIdentifier: 'app-db', MasterUserPassword: SECRET_EXPR },
      },
    },
    Outputs: { DbPassword: { Value: SECRET_EXPR } },
  } as CloudFormationTemplate,
};

function record(orphans: unknown): StackState {
  return {
    version: 10,
    stackName: STACK,
    region: REGION,
    resources: {
      Db: { physicalId: 'app-db', resourceType: 'AWS::RDS::DBInstance', properties: {} },
    },
    outputs: { DbPassword: SECRET_PLAINTEXT },
    orphans: orphans as StackState['orphans'],
    lastModified: 1,
  };
}

function harness(state: StackState) {
  const saveState = vi.fn().mockResolvedValue('etag-2');
  const stateBackend = {
    getState: vi.fn().mockResolvedValue({ state, etag: 'etag-1' }),
    saveState,
    purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
  };
  const lockManager = {
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn().mockResolvedValue(undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
  return { saveState, stateBackend, lockManager };
}

async function scrub(state: StackState, dryRun: boolean, info: unknown = stackInfo) {
  const h = harness(state);
  const result = await scrubStack(
    info as never,
    REGION,
    h.stateBackend as never,
    h.lockManager as never,
    { dryRun, logger: logger as never }
  ).catch((e: unknown) => e);
  const call = h.saveState.mock.calls.at(-1);
  return { result, saved: call ? (call[2] as StackState) : undefined, saveState: h.saveState };
}

const MALFORMED: Array<[string, unknown]> = [
  ['a string container', 'abc'],
  ['a number container', 5],
  ['a plain object container', {}],
  ['an object carrying length', { length: 1 }],
  ['a null container', null],
];

describe('cdkd scrub over an unreadable orphans container (go-to-k/cdkd#3379)', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const [label, orphans] of MALFORMED) {
    it(`refuses ${label} on a REAL run, saving nothing`, async () => {
      const { result, saveState } = await scrub(record(orphans), false);
      expect(result).toBeInstanceOf(Error);
      expect((result as { code?: string }).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((result as Error).message).toContain("'orphans'");
      expect(
        saveState,
        'scrub wrote the record while refusing, so the damaged container was laundered'
      ).not.toHaveBeenCalled();
    });

    it(`reports ${label} under --dry-run instead of refusing`, async () => {
      const { result, saveState } = await scrub(record(orphans), true);
      expect(result).not.toBeInstanceOf(Error);
      expect((result as { malformedOrphans?: true }).malformedOrphans).toBe(true);
      expect(saveState).not.toHaveBeenCalled();
      const warned = logger.warn.mock.calls.map((args) => String(args[0])).join('\n');
      expect(warned).toContain("'orphans'");
    });
  }

  it('CONTROL: a readable container scrubs and SAVES, so the refusal is not blanket', async () => {
    const { result, saved, saveState } = await scrub(record([]), false);
    expect(result).not.toBeInstanceOf(Error);
    expect(saveState).toHaveBeenCalled();
    expect(saved!.outputs['DbPassword']).toBe(SECRET_EXPR);
    expect(saved!.orphans).toEqual([]);
  });

  it('never persists a repaired empty list: an ABSENT container stays absent', async () => {
    const state = record(undefined);
    delete (state as Partial<StackState>).orphans;
    const { result, saved, saveState } = await scrub(state, false);
    expect(result).not.toBeInstanceOf(Error);
    expect(saveState).toHaveBeenCalled();
    expect(
      saved !== undefined && 'orphans' in saved && saved.orphans !== undefined,
      'scrub wrote an `orphans` key onto a record that had none'
    ).toBe(false);
  });
});

describe('cdkd scrub over an unusable orphan ROW (go-to-k/cdkd#3500)', () => {
  beforeEach(() => vi.clearAllMocks());

  const healthy = {
    logicalId: 'Keep',
    orphanedAt: 1,
    state: { physicalId: 'live-keep', resourceType: 'AWS::SQS::Queue', properties: {} },
  };

  const UNUSABLE: Array<[string, unknown]> = [
    ['a null row', null],
    ['a number row', 5],
    ['a row with no `state`', { logicalId: 'Gone', orphanedAt: 1 }],
    ['a row whose `logicalId` is not a string', { logicalId: 5, orphanedAt: 1, state: healthy.state }],
    [
      'a row whose `state.properties` is not an object',
      {
        logicalId: 'Gone',
        orphanedAt: 1,
        state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' },
      },
    ],
    ['an empty-object row', {}],
    [
      'a row whose `state.attributes` is not an object',
      {
        logicalId: 'Gone',
        orphanedAt: 1,
        state: {
          physicalId: 'p',
          resourceType: 'AWS::SQS::Queue',
          properties: {},
          attributes: 'abcdef',
        },
      },
    ],
  ];

  for (const [label, row] of UNUSABLE) {
    it(`refuses ${label} on a REAL run, saving nothing`, async () => {
      const h = await scrub(record([healthy, row]), false);
      expect(h.result).toBeInstanceOf(Error);
      expect((h.result as { code?: string }).code).toBe(STATE_RESOURCES_MALFORMED);
      expect(String((h.result as Error).message)).toContain('rollback-orphan record(s)');
      expect(String((h.result as Error).message)).not.toContain("has no readable 'orphans' list");
      expect(
        h.saveState,
        'the real run rewrote the record it could not fully read'
      ).not.toHaveBeenCalled();
    });

    it(`drops and REPORTS ${label} under --dry-run instead of refusing`, async () => {
      const h = await scrub(record([healthy, row]), true);
      expect(h.result, `--dry-run refused: ${String(h.result)}`).not.toBeInstanceOf(Error);
      expect(
        (h.result as unknown as { malformedOrphanRows?: true }).malformedOrphanRows,
        'scrubStack did not report the dropped row'
      ).toBe(true);
      const warned = logger.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(warned, 'the dropped row was never named to the operator').toContain(
        'rollback-orphan record'
      );
      expect(warned, "scrub's warning omits the map causes it rejects on").toContain(
        "'properties' or 'attributes' map that is not an object"
      );
      expect(warned, "scrub's warning states diff's consequence").toContain(
        'excluded from the secret scan'
      );
      expect(warned).not.toContain('previewed for adoption');
      expect(
        (h.result as unknown as { malformedOrphans?: true }).malformedOrphans
      ).toBeUndefined();
      expect(h.saveState).not.toHaveBeenCalled();
    });
  }

  it('reports the dropped row on a record that resolves NO secret', async () => {
    const clean = record([healthy, 5]);
    clean.outputs = {};
    // This template must declare no secret reference, so the run takes the zero-secret early
    // return.
    const noSecret = {
      stackName: STACK,
      template: {
        Resources: {
          Db: { Type: 'AWS::RDS::DBInstance', Properties: { DBInstanceIdentifier: 'app-db' } },
        },
      } as CloudFormationTemplate,
    };
    const h = await scrub(clean, true, noSecret);
    expect(h.result, `--dry-run refused: ${String(h.result)}`).not.toBeInstanceOf(Error);
    expect(
      (h.result as unknown as { secretsFound: number }).secretsFound,
      'this case no longer takes the zero-needle return, so the OTHER return site is unfenced'
    ).toBe(0);
    expect(
      (h.result as unknown as { malformedOrphanRows?: true }).malformedOrphanRows,
      'the zero-secret return dropped the finding'
    ).toBe(true);
    expect(h.saveState).not.toHaveBeenCalled();
  });

  it('the shared fixture takes the OTHER return, so the pair covers both sites', async () => {
    const h = await scrub(record([healthy, 5]), true);
    expect(
      (h.result as unknown as { secretsFound: number }).secretsFound,
      'the shared fixture stopped resolving a secret, so both cases now take one return'
    ).toBeGreaterThan(0);
  });

  it('CONTROL: a list whose every row is usable scrubs and SAVES', async () => {
    const h = await scrub(record([healthy]), false);
    expect(h.result, `refused a usable list: ${String(h.result)}`).not.toBeInstanceOf(Error);
    expect(h.saveState, 'the control never saved, so it proves nothing').toHaveBeenCalled();
    expect(h.saved?.orphans).toHaveLength(1);
  });

  it('the REAL run refuses BEFORE any drop, so it cannot launder the list', async () => {
    const state = record([healthy, 5]);
    const h = await scrub(state, false);
    expect(h.result).toBeInstanceOf(Error);
    expect((state.orphans as unknown as unknown[]).length, 'the real run dropped a row').toBe(2);
    expect(h.saveState).not.toHaveBeenCalled();
  });
});

describe('orphan rows sharing a `logicalId` (go-to-k/cdkd#3500 security, go-to-k/cdkd#3643)', () => {
  beforeEach(() => vi.clearAllMocks());

  const dupRows = [
    {
      logicalId: 'Dup',
      orphanedAt: 1,
      state: {
        physicalId: 'live-one',
        resourceType: 'AWS::SQS::Queue',
        properties: { Password: ROW_ONLY_EXPR },
        attributes: { CachedPassword: ROW_ONLY_PLAINTEXT },
      },
    },
    {
      logicalId: 'Dup',
      orphanedAt: 2,
      state: {
        physicalId: 'live-two',
        resourceType: 'AWS::SQS::Queue',
        properties: { Token: OTHER_EXPR },
        attributes: { CachedToken: OTHER_PLAINTEXT },
      },
    },
  ];

  it('a REAL run refuses two rows sharing a `logicalId`, naming both and saving nothing', async () => {
    const h = await scrub(record(dupRows), false);
    expect(h.result, 'scrub accepted two rows sharing a logicalId').toBeInstanceOf(Error);
    expect((h.result as { code?: string }).code).toBe(STATE_RESOURCES_MALFORMED);
    const message = String((h.result as Error).message);
    expect(message).toContain('2 rollback-orphan record(s)');
    expect(message).toContain('Dup, Dup');
    expect(message).toContain('shares it with another row');
    expect(h.saveState, 'the real run rewrote a record holding a shared id').not.toHaveBeenCalled();
  });

  it('--dry-run DROPS both rows, names them, and reports the finding', async () => {
    const state = record(dupRows);
    const h = await scrub(state, true);
    expect(h.result, `--dry-run refused: ${String(h.result)}`).not.toBeInstanceOf(Error);
    expect((h.result as unknown as { malformedOrphanRows?: true }).malformedOrphanRows).toBe(true);
    const warned = logger.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(warned).toContain('2 rollback-orphan record(s)');
    expect(warned).toContain('share it with another row');
    expect(state.orphans, 'a row sharing its id survived the dry-run drop').toEqual([]);
    expect(h.saveState).not.toHaveBeenCalled();
  });

  it('CONTROL: the same two rows under DISTINCT ids are both redacted and saved', async () => {
    const distinct = [dupRows[0]!, { ...dupRows[1]!, logicalId: 'Other' }];
    const h = await scrub(record(distinct), false);
    expect(h.result, `refused distinct ids: ${String(h.result)}`).not.toBeInstanceOf(Error);
    expect(h.saveState, 'the run never saved, so it pins nothing').toHaveBeenCalled();
    const saved = h.saved?.orphans as unknown as Array<{
      state: { attributes: Record<string, unknown> };
    }>;
    expect(saved).toHaveLength(2);
    expect(saved[0]!.state.attributes['CachedPassword']).toBe(ROW_ONLY_EXPR);
    expect(saved[1]!.state.attributes['CachedToken']).toBe(OTHER_EXPR);
    expect(JSON.stringify(h.saved)).not.toContain(ROW_ONLY_PLAINTEXT);
    expect(JSON.stringify(h.saved)).not.toContain(OTHER_PLAINTEXT);
  });
  it("CONTROL: each row keeps its OWN expression when two distinct ids' secrets COLLIDE", async () => {
    const colliding = [
      {
        logicalId: 'One',
        orphanedAt: 1,
        state: {
          physicalId: 'live-one',
          resourceType: 'AWS::SQS::Queue',
          properties: { Key: ROW_ONLY_EXPR },
          attributes: { CachedKey: ROW_ONLY_PLAINTEXT },
        },
      },
      {
        logicalId: 'Two',
        orphanedAt: 2,
        state: {
          physicalId: 'live-two',
          resourceType: 'AWS::SQS::Queue',
          properties: { Key: COLLIDING_EXPR },
          attributes: { CachedKey: ROW_ONLY_PLAINTEXT },
        },
      },
    ];
    const h = await scrub(record(colliding), false);
    expect(h.result, `refused colliding rows: ${String(h.result)}`).not.toBeInstanceOf(Error);
    const saved = h.saved?.orphans as unknown as Array<{
      state: { attributes: Record<string, unknown> };
    }>;
    expect(saved).toHaveLength(2);
    expect(saved[0]!.state.attributes['CachedKey']).toBe(ROW_ONLY_EXPR);
    expect(saved[1]!.state.attributes['CachedKey']).toBe(COLLIDING_EXPR);
    expect(JSON.stringify(h.saved)).not.toContain(ROW_ONLY_PLAINTEXT);
  });
});
