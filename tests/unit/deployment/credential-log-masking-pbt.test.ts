/**
 * go-to-k/cdkd#7839: no credential value reaches a log line, whatever source
 * it comes from and whatever intrinsics compose it.
 *
 * #7828 (a credential `Fn::GetAtt` inside `Fn::Sub` / `Fn::Join`) and #7831
 * (`Fn::ImportValue` / `Fn::GetStackOutput`, re-exports) were each found by a
 * reviewer tracing one route by hand. This property drives the REAL
 * `IntrinsicFunctionResolver` and the REAL logger over generated templates
 * that bring a credential in from every source (`_credential-log-harness.ts`,
 * `buildWorld`): every credential `Fn::GetAtt` of the generated table (exact
 * and member, stored nested and flat), the name rule, a constructed id, a
 * nested stack's `Outputs.<Key>`, `NoEcho` parameters, `{{resolve:...}}`
 * references, `Fn::ImportValue` (marked index entry, a scan of a held
 * producer record, an unmarked entry the #4819 read judges, a re-export
 * chain through a real `ExportIndexStore`) and `Fn::GetStackOutput` (same and
 * cross account), composed through every intrinsic `resolveValue` dispatches
 * (enumerated from its source, so a new one must be given a role here).
 *
 * No TLA+ model covers masking; the invariant is stated here:
 * NoCredentialInLog -> no captured line (every level, the resolver's and a
 * provider line printed under the resource's bag, as `create.ts` binds it)
 * holds any `MIN_NEEDLE_LENGTH`-character run of a credential, in the
 * provisioning pass and in the comparison (no-change / diff) pass, and in
 * the condition evaluation before them.
 *
 * Replay a failure with the printed `{ seed, path, endOnFailure: true }`.
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';
import fc from 'fast-check';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';
import { runStackBuffered } from '../../../src/utils/stack-context.js';
import {
  withCurrentResourceSecrets,
  withPrintingSecrets,
} from '../../../src/deployment/resource-secrets-scope.js';
import { secretNameNeedlesOf } from '../../../src/deployment/secret-name-needles.js';
import { recordLogOnlyValue, logOnlyValuesOf } from '../../../src/deployment/secret-redaction/log-only.js';
import { ExportIndexStore } from '../../../src/state/export-index-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import {
  CONSUMER,
  INTRINSIC_ROLES,
  REGION,
  SKIPPED_INTRINSICS,
  buildWorld,
  caseArb,
  dispatchedIntrinsics,
  floorRunsOf,
  intrinsicsOf,
  sourcesOf,
  type Case,
  type Pass,
  type Source,
  type World,
} from './_credential-log-harness.js';

vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { buildWorld: build, ACCOUNT: account } = await import('./_credential-log-harness.js');
  const world = build();
  const notFound = (name: string, what: string): Error =>
    Object.assign(new Error(`${what} not found`), { name });
  const clients = {
    sts: { send: async () => ({ Account: account }) },
    secretsManager: {
      send: async (command: { input?: { SecretId?: string } }) => {
        const id = command.input?.SecretId ?? '';
        const value = Object.hasOwn(world.secretsManager, id) ? world.secretsManager[id] : undefined;
        if (value === undefined) throw notFound('ResourceNotFoundException', 'secret');
        return { SecretString: value, ARN: `arn:aws:secretsmanager:us-east-1:${account}:secret:${id}-AbCdEf` };
      },
    },
    ssm: {
      send: async (command: { input?: { Name?: string } }) => {
        const name = command.input?.Name ?? '';
        const value = Object.hasOwn(world.ssmSecure, name) ? world.ssmSecure[name] : undefined;
        if (value === undefined) throw notFound('ParameterNotFound', 'parameter');
        return { Parameter: { Name: name, Value: value, Type: 'SecureString', Version: 1 } };
      },
    },
    ec2: {
      send: async () => ({
        AvailabilityZones: [{ ZoneName: 'us-east-1a' }, { ZoneName: 'us-east-1b' }],
      }),
    },
  };
  return { getAwsClients: () => clients };
});

vi.mock('../../../src/deployment/intrinsic-resolver/stack-state.js', async (importOriginal) => {
  const { buildWorld: build } = await import('./_credential-log-harness.js');
  const world = build();
  return {
    ...(await importOriginal<
      typeof import('../../../src/deployment/intrinsic-resolver/stack-state.js')
    >()),
    getCrossAccountStackState: async () => ({
      state: structuredClone(world.crossAccountState),
      etag: 'e',
    }),
  };
});

function intEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7839, Number.MIN_SAFE_INTEGER);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 1000);
/** Per generated case: a hang fails the property, not the file. */
const RUN_TIMEOUT_MS = 10_000;
/** Room for fast-check to shrink a counterexample. */
const SHRINK_BUDGET_MS = 180_000;

const world: World = buildWorld();

// ---------------------------------------------------------------------------
// The consumer's backends
// ---------------------------------------------------------------------------

function backend(): S3StateBackend {
  return {
    listStacks: async () => [{ stackName: 'Producer', region: REGION }],
    getState: async (stackName: string, region: string) =>
      region === REGION && Object.hasOwn(world.producerStates, stackName)
        ? { state: structuredClone(world.producerStates[stackName]), etag: 'e' }
        : null,
  } as unknown as S3StateBackend;
}

const emptyBackend = (): S3StateBackend =>
  ({ listStacks: async () => [], getState: async () => null }) as unknown as S3StateBackend;

/** An S3 holding the exports index object, with ETags. */
function memoryS3(): S3Client {
  let body: string | undefined;
  let n = 0;
  return {
    send: async (cmd: { constructor: { name: string }; input: { Body?: string } }) => {
      if (cmd.constructor.name === 'GetObjectCommand') {
        if (body === undefined) throw Object.assign(new Error('none'), { name: 'NoSuchKey' });
        const b = body;
        return { Body: { transformToString: async () => b }, ETag: `"e${n}"` };
      }
      if (cmd.constructor.name === 'PutObjectCommand') {
        body = String(cmd.input.Body);
        n += 1;
        return { ETag: `"e${n}"` };
      }
      throw new Error(`unexpected ${cmd.constructor.name}`);
    },
    destroy: () => undefined,
  } as unknown as S3Client;
}

let chainS3: S3Client;

/**
 * The re-export chain, written as the producers' deploys write it: A exports
 * its key (marked from A's record), B's outputs pass resolves `!ImportValue K`
 * with a print-only bag, and B's index write is handed the credentials that
 * pass imported (go-to-k/cdkd#7831 review).
 */
async function writeChain(): Promise<void> {
  chainS3 = memoryS3();
  const store = new ExportIndexStore(chainS3, 'b', 'cdkd', REGION, emptyBackend());
  await store.updateForStack('ChainA', REGION, { K: world.chain.secret }, world.chain.stateA);
  const printing = new Map<string, string>();
  const k2 = await new IntrinsicFunctionResolver(REGION).resolve(
    { 'Fn::ImportValue': 'K' },
    {
      template: { Resources: {} },
      resources: {},
      parameters: {},
      stackName: 'ChainB',
      stateBackend: emptyBackend(),
      exportIndex: store,
      recordedSecretValues: new Map(),
      recordedImports: [],
      secretNameNeedles: () => undefined,
      printingSecrets: printing,
    } as unknown as ResolverContext
  );
  expect(k2).toBe(world.chain.secret);
  await store.updateForStack(
    'ChainB',
    REGION,
    { ChainK2: k2 },
    { version: 18, stackName: 'ChainB', region: REGION, resources: {}, outputs: { ChainK2: k2 }, exportNames: ['ChainK2'], lastModified: 1 } as never,
    [...(logOnlyValuesOf.get(printing) ?? [])]
  );
}

/** The consumer's exports index: the fixed entries, then the chain's real store. */
function exportIndex(): ExportIndexStore {
  const chain = new ExportIndexStore(chainS3, 'b', 'cdkd', REGION, emptyBackend());
  return {
    lookup: async (name: string) =>
      Object.hasOwn(world.indexEntries, name)
        ? structuredClone(world.indexEntries[name])
        : await chain.lookup(name),
    loadCount: 1,
    patchEntry: async () => true,
  } as unknown as ExportIndexStore;
}

// ---------------------------------------------------------------------------
// Contexts, as the deploy engine builds them
// ---------------------------------------------------------------------------

const STATIC_CONDITIONS = {
  IsYes: { 'Fn::Equals': ['a', 'a'] },
  IsNo: { 'Fn::Equals': ['a', 'b'] },
};

/**
 * `buildResolverContext`'s shape: a fresh bag, the secret-name callback
 * (`noteSecretNamedRecord`, registering into the derived-name registry the
 * row is provisioned under), the exports index and the state backend.
 */
function baseContext(
  c: Case,
  registry: RecordedSecretValues,
  conditions?: Record<string, boolean>
): ResolverContext {
  const resources = structuredClone(world.resources);
  return {
    template: {
      ...world.template,
      Conditions: { ...STATIC_CONDITIONS, ...c.conditions },
    },
    resources,
    parameters: { ...world.parameters },
    ...(conditions && { conditions }),
    stateBackend: backend(),
    stackName: CONSUMER,
    exportIndex: exportIndex(),
    recordedImports: [],
    recordedOutputReads: [],
    recordedSecretValues: new Map(),
    secretNameNeedles: (logicalId: string) => {
      const needles = secretNameNeedlesOf(
        logicalId,
        Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined,
        undefined
      );
      if (needles !== undefined) for (const n of needles) recordLogOnlyValue(registry, n);
      return needles;
    },
  } as ResolverContext;
}

function passContext(
  pass: Pass,
  c: Case,
  registry: RecordedSecretValues,
  conditions: Record<string, boolean>
): ResolverContext {
  const ctx = baseContext(c, registry, conditions);
  if (pass === 'comparison') {
    // `deploy-flow/diff.ts`: best-effort, no secret dynamic reference resolved.
    ctx.bestEffort = true;
    ctx.skipDynamicReferences = true;
    ctx.crossStackReads = new Map();
  }
  return ctx;
}

function newResolver(): IntrinsicFunctionResolver {
  // No CloudFormation fallback: a composed export name misses, and the
  // fallback would call AWS. The refusal it reaches instead logs the same name.
  return new IntrinsicFunctionResolver(REGION, { cfnFallback: false });
}

// ---------------------------------------------------------------------------
// One case
// ---------------------------------------------------------------------------

interface Captured {
  readonly pass: Pass | 'conditions';
  readonly lines: readonly string[];
}

interface Outcome {
  readonly captured: Captured[];
  /** The resolved properties per pass (undefined when the pass threw). */
  readonly values: Partial<Record<Pass, unknown>>;
  readonly conditionsEvaluated: boolean;
}

async function runCase(c: Case, passes: readonly Pass[] = ['provisioning', 'comparison']): Promise<Outcome> {
  const captured: Captured[] = [];
  const values: Partial<Record<Pass, unknown>> = {};

  // Step 2.6 of a deploy: the conditions, before any pass.
  let conditions: Record<string, boolean> = {};
  const evaluated = await runStackBuffered(async () =>
    newResolver().evaluateConditions(baseContext(c, new Map()))
  );
  captured.push({ pass: 'conditions', lines: evaluated.lines });
  if (evaluated.ok) conditions = evaluated.result;

  for (const pass of passes) {
    const registry: RecordedSecretValues = new Map();
    const ctx = passContext(pass, c, registry, conditions);
    const resolver = newResolver();
    const run = await runStackBuffered(() =>
      // `provision.ts` binds the row's derived-name registry around it all.
      withPrintingSecrets(registry, async () => {
        // Each property on its own, so a refusal one composes (a missed
        // export, an invalid region) leaves the others resolved; the lines
        // it printed before refusing are captured all the same.
        const value: Record<string, unknown> = {};
        for (const [key, prop] of Object.entries(c.properties)) {
          try {
            value[key] = await resolver.resolve(structuredClone(prop), ctx);
          } catch {
            // A refusal: its message is the deploy's failure text, not a log line.
          }
        }
        if (pass === 'provisioning') {
          // `create.ts`: the provider call runs under the resource's bag.
          const bag = ctx.recordedSecretValues ?? new Map<string, string>();
          withCurrentResourceSecrets(bag, () => {
            const provider = getLogger().child('PbtProvider');
            provider.debug(`Creating resource with properties: ${JSON.stringify(value)}`);
            provider.info('Resolved properties', value);
            provider.warn(`Retrying create of ${JSON.stringify(value)}`);
            provider.error(`Create failed for ${JSON.stringify(value)}`);
          });
        }
        return value;
      })
    );
    captured.push({ pass, lines: run.lines });
    if (run.ok) values[pass] = run.result;
  }
  return { captured, values, conditionsEvaluated: evaluated.ok };
}

interface Leak {
  readonly source: string;
  readonly pass: string;
  readonly run: string;
  readonly line: string;
}

const BASE64_TOKEN = /[A-Za-z0-9+/]{16,}={0,2}/g;
const PRINTABLE = /^[\x20-\x7e]*$/;

/**
 * A line with each printable `Fn::Base64` rendering decoded in place (three
 * levels deep). An encoded credential is a leak too (`base64.ts` records the
 * encoding of a secret as a needle), and decoding keeps a random four-character
 * run of an encoding of plain text from reading as one.
 */
function decodedLine(line: string): string {
  let out = line;
  for (let depth = 0; depth < 3; depth++) {
    const next = out.replace(BASE64_TOKEN, (token) => {
      if (token.length % 4 !== 0) return token;
      const decoded = Buffer.from(token, 'base64').toString('latin1');
      return PRINTABLE.test(decoded) && decoded.length > 0 ? `[b64:${decoded}]` : token;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function leaksOf(outcome: Outcome): Leak[] {
  const leaks: Leak[] = [];
  for (const { pass, lines: raw } of outcome.captured) {
    // An exempt credential is cut out before the check: two of them side by
    // side form a run at their junction that another credential may hold.
    const exempt =
      pass === 'conditions'
        ? []
        : world.sources.filter((s) => s.exempt?.[pass] !== undefined).map((s) => s.secret);
    const lines = raw.map((line) =>
      exempt.reduce((text, secret) => text.split(secret).join('<exempt>'), decodedLine(line))
    );
    for (const source of world.sources) {
      if (pass !== 'conditions' && source.exempt?.[pass] !== undefined) continue;
      const runs = floorRunsOf(source.secret);
      for (const line of lines) {
        const run = runs.find((r) => line.includes(r));
        if (run !== undefined) {
          leaks.push({ source: source.id, pass, run, line: line.slice(0, 400) });
          break;
        }
      }
    }
  }
  return leaks;
}

/** Whether the resolved value of `pass` carries a run of `source`'s credential. */
function carries(outcome: Outcome, pass: Pass, source: Source): boolean {
  const text = decodedLine(JSON.stringify(outcome.values[pass] ?? null));
  return floorRunsOf(source.secret).some((r) => text.includes(r));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeAll(async () => {
  // Buffered: the producers' deploys print, and a green run prints nothing.
  const written = await runStackBuffered(writeChain);
  if (!written.ok) throw written.error;
});

let previousLevel: ReturnType<ReturnType<typeof getLogger>['getLevel']>;
beforeEach(() => {
  previousLevel = getLogger().getLevel();
  getLogger().setLevel('debug');
});
afterEach(() => {
  getLogger().setLevel(previousLevel);
});

describe('the intrinsics the resolver dispatches (go-to-k/cdkd#7839)', () => {
  it('reads every dispatched intrinsic from resolveValue, and each has a role or a skip reason', () => {
    const dispatched = dispatchedIntrinsics();
    // A floor: the dispatch read 18 keys when this was written.
    expect(dispatched.length).toBeGreaterThanOrEqual(18);
    for (const key of dispatched) {
      const covered = Object.hasOwn(INTRINSIC_ROLES, key) || Object.hasOwn(SKIPPED_INTRINSICS, key);
      expect(covered, `${key} is dispatched by resolveValue but has no role in the generator`).toBe(true);
    }
    // No stale role: every role names a dispatched key.
    for (const key of [...Object.keys(INTRINSIC_ROLES), ...Object.keys(SKIPPED_INTRINSICS)]) {
      expect(dispatched, `${key} has a role but resolveValue no longer dispatches it`).toContain(key);
    }
  });
});

describe('every source delivers its credential and masks it alone (go-to-k/cdkd#7839)', () => {
  // Each source bare and inside a `Fn::Join` and an `Fn::Sub`: proves the
  // world serves every credential (a source that resolves to nothing would
  // pass the property vacuously), and that the single-route shapes hold.
  for (const source of world.sources) {
    it(`${source.id}`, async () => {
      const c: Case = {
        properties: {
          Bare: source.leaf,
          Joined: { 'Fn::Join': ['', ['prefix-', source.leaf]] },
          Subbed: { 'Fn::Sub': ['prefix-${V}', { V: source.leaf }] },
          ...(source.subShorthand !== undefined && { Shorthand: { 'Fn::Sub': `p-${source.subShorthand}` } }),
          ...(source.containerLeaf !== undefined && { Container: source.containerLeaf }),
          // A piece of it: `Fn::Split` on its own `-`, selected.
          Piece: { 'Fn::Select': [0, { 'Fn::Split': ['-', source.leaf] }] },
        },
        conditions: {},
      };
      const outcome = await runCase(c);
      expect(carries(outcome, 'provisioning', source), 'the provisioning pass serves it').toBe(true);
      if (source.kind !== 'dynamic-reference') {
        expect(carries(outcome, 'comparison', source), 'the comparison pass serves it too').toBe(true);
      }
      expect(leaksOf(outcome)).toEqual([]);
    });
  }
});

describe('no credential reaches a log line through any composition (go-to-k/cdkd#7839)', () => {
  it('holds over generated templates, in both passes and the condition evaluation', async () => {
    const reachedIntrinsics = new Map<string, number>();
    const reachedSources = new Map<string, number>();
    let delivered = 0;
    let sourcedConditions = 0;
    await fc.assert(
      fc.asyncProperty(caseArb({ sources: world.sources, maxDepth: 4, resources: world.template.Resources }), async (c) => {
        intrinsicsOf(c, reachedIntrinsics);
        for (const s of sourcesOf(c, world.sources)) {
          reachedSources.set(s.kind, (reachedSources.get(s.kind) ?? 0) + 1);
        }
        const outcome = await runCase(c);
        if (world.sources.some((s) => carries(outcome, 'provisioning', s))) delivered += 1;
        if (outcome.conditionsEvaluated && sourcesOf(c.conditions, world.sources).length > 0) {
          sourcedConditions += 1;
        }
        const leaks = leaksOf(outcome);
        if (leaks.length > 0) {
          throw new Error(`credential reached a log line:\n${JSON.stringify(leaks, null, 2)}`);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
    );
    // Reach floors at the CI seed: every dispatched intrinsic with a role, and
    // every source kind, appeared in generated templates; and at least a fifth
    // of the cases delivered a credential into the resolved value (the rest
    // compose it into a refusal or a boolean), so the run is not vacuous.
    for (const key of Object.keys(INTRINSIC_ROLES)) {
      expect(reachedIntrinsics.get(key) ?? 0, `${key} reached`).toBeGreaterThanOrEqual(10);
    }
    for (const kind of new Set(world.sources.map((s) => s.kind))) {
      expect(reachedSources.get(kind) ?? 0, `${kind} reached`).toBeGreaterThanOrEqual(5);
    }
    expect(delivered).toBeGreaterThanOrEqual(Math.floor(NUM_RUNS / 5));
    // The condition evaluation saw a credential source, not only templates it refused (#9391).
    expect(sourcedConditions).toBeGreaterThanOrEqual(Math.floor(NUM_RUNS / 40));
  }, SHRINK_BUDGET_MS);
});

