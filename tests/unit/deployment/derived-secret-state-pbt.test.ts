/**
 * go-to-k/cdkd#7844: no secret, nor any text an intrinsic DERIVES from one,
 * reaches a persisted artifact, whatever intrinsics compose it; and a
 * redeploy of the unchanged template is a no-op. The state-side twin of
 * `credential-log-masking-pbt.test.ts` (#7839).
 *
 * A `Fn::Select` of a `Fn::Split` piece of a `{{resolve:secretsmanager:...}}`
 * secret was persisted in the clear, since redaction matched the resolved
 * secret by VALUE and no needle spells a piece. The fix decides by
 * PROVENANCE: the resolver stamps every intrinsic call with the secret
 * references it consumed, and a leaf a `transforms` intrinsic derived from
 * one is persisted as the mask (`secret-redaction/derived-secret-leaves.ts`).
 *
 * The REAL `DeployEngine`, resolver and diff run over generated templates
 * (sources: `secretsmanager` / `ssm-secure` references, a `NoEcho`
 * parameter; composed through every intrinsic `resolveValue` dispatches, read
 * from its source). Each case deploys (create), redeploys the same template,
 * then deploys an edited sibling whose update FAILS and rolls back.
 *
 * No TLA+ model covers redaction; the invariants are stated here:
 * NoSecretPersisted -> no state version saved, no rollback-journal segment and
 *   no exports-index write holds a `MIN_NEEDLE_LENGTH`-character run of a
 *   secret, raw or base64-decoded.
 * RedeployNoOp -> the second deploy of an unchanged template calls no
 *   provider create / update and saves no changed record.
 * DerivedLeavesMasked -> every `derivedSecretLeaves` coordinate the create
 *   wrote holds the mask in `properties`, so `cdkd drift`
 *   (`partitionDerivedSecretChanges`) never skips a real comparison; the
 *   per-source cases pin that each derived position is recorded.
 *
 * Replay a failure with the printed `{ seed, path, endOnFailure: true }`.
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  SECRET_OPERAND_ROLES,
  derivedSecretLeavesOf,
} from '../../../src/deployment/secret-redaction/derived-secret-leaves.js';
import { isWhollyMask } from '../../../src/deployment/secret-redaction/noecho-leaves.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { credentialFor, dispatchedIntrinsics, floorRunsOf, intrinsicsOf } from './_credential-log-harness.js';

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = (): Record<string, unknown> => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => quiet(),
    getLevel: () => 'info',
    setLevel: () => {},
  });
  return { getLogger: () => quiet() };
});

vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { credentialFor: secretOf } = await import('./_credential-log-harness.js');
  const notFound = (name: string): Error => Object.assign(new Error('not found'), { name });
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input?: { SecretId?: string } }) => {
        const id = command.input?.SecretId ?? '';
        if (!id.startsWith('pbt-7844-')) throw notFound('ResourceNotFoundException');
        return {
          SecretString: secretOf(`sm:${id}`),
          ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${id}-AbCdEf`,
        };
      },
    },
    ssm: {
      send: async (command: { input?: { Name?: string } }) => {
        const name = command.input?.Name ?? '';
        if (!name.startsWith('/pbt-7844/')) throw notFound('ParameterNotFound');
        return { Parameter: { Name: name, Value: secretOf(`ssm:${name}`), Type: 'SecureString', Version: 1 } };
      },
    },
    ec2: {
      send: async () => ({ AvailabilityZones: [{ ZoneName: 'us-east-1a' }, { ZoneName: 'us-east-1b' }] }),
    },
  };
  return { getAwsClients: () => clients };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
// A passed-secret MAC (go-to-k/cdkd#7050) would call KMS: refused, as the
// network fence would.
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FencedKMSClient {
    async send(): Promise<unknown> {
      throw Object.assign(new Error('fenced'), { name: 'AccessDeniedException' });
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FencedKMSClient };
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
const SEED = intEnv('CDKD_PBT_SEED', 7844, Number.MIN_SAFE_INTEGER);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 1000);
const RUN_TIMEOUT_MS = 20_000;
const SHRINK_BUDGET_MS = 600_000;

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

interface Source {
  readonly id: string;
  readonly kind: 'dynamic-reference' | 'noecho-parameter';
  readonly secret: string;
  /** The template expression reading it. */
  readonly leaf: unknown;
  /** Its spelling inside an `Fn::Sub` body. */
  readonly subText: string;
}

const NOECHO_VALUE = credentialFor('noecho:Np');

const SOURCES: readonly Source[] = [
  {
    id: 'secretsmanager',
    kind: 'dynamic-reference',
    secret: credentialFor('sm:pbt-7844-a'),
    leaf: '{{resolve:secretsmanager:pbt-7844-a}}',
    subText: '{{resolve:secretsmanager:pbt-7844-a}}',
  },
  {
    id: 'secretsmanager-b',
    kind: 'dynamic-reference',
    secret: credentialFor('sm:pbt-7844-b'),
    leaf: '{{resolve:secretsmanager:pbt-7844-b:SecretString}}',
    subText: '{{resolve:secretsmanager:pbt-7844-b:SecretString}}',
  },
  {
    id: 'ssm-secure',
    kind: 'dynamic-reference',
    secret: credentialFor('ssm:/pbt-7844/a'),
    leaf: '{{resolve:ssm-secure:/pbt-7844/a}}',
    subText: '{{resolve:ssm-secure:/pbt-7844/a}}',
  },
  {
    id: 'noecho-parameter',
    kind: 'noecho-parameter',
    secret: NOECHO_VALUE,
    leaf: { Ref: 'Np' },
    subText: '${Np}',
  },
];

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/** Lowercase literals: no four-character run of a secret can appear in one. */
const literalArb = fc.constantFrom('abc', 'prefix-', 'svc/path', 'x', 'value:one', 'host.example');
const delimiterArb = fc.constantFrom('', '-', ':', '/');
/** `-` first: it is each secret's own group separator. */
const splitDelimiterArb = fc.constantFrom('-', '-', ':', '/');

interface Case {
  /** The consumer resource's properties. */
  readonly properties: Record<string, unknown>;
  /** One exported output. */
  readonly output: unknown;
  readonly conditions: Record<string, unknown>;
}

function caseArb(maxDepth: number): fc.Arbitrary<Case> {
  const sourceArb = fc.constantFrom(...SOURCES);
  const leafArb = fc.oneof(
    { weight: 3, arbitrary: sourceArb.map((s) => s.leaf) },
    { weight: 1, arbitrary: literalArb },
    // A public attribute of a sibling resource and a plain parameter.
    { weight: 1, arbitrary: fc.constantFrom<unknown>({ 'Fn::GetAtt': ['Src', 'Arn'] }, { Ref: 'Plain' }) }
  );
  const tie = fc.letrec<{ str: unknown; list: unknown; condStr: unknown; cond: unknown }>((rec) => ({
    str: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth },
      { weight: 4, arbitrary: leafArb },
      {
        weight: 3,
        arbitrary: fc
          .tuple(delimiterArb, fc.array(rec('str'), { minLength: 1, maxLength: 3 }))
          .map(([d, parts]) => ({ 'Fn::Join': [d, parts] })),
      },
      {
        weight: 3,
        arbitrary: fc
          .array(
            fc.oneof(
              literalArb.map((l) => ({ text: l })),
              sourceArb.map((s) => ({ text: s.subText })),
              rec('str').map((v) => ({ bound: v }))
            ),
            { minLength: 1, maxLength: 3 }
          )
          .map((parts) => {
            let body = '';
            const vars: Record<string, unknown> = {};
            parts.forEach((p, i) => {
              const part = p as { text?: string; bound?: unknown };
              if (part.text !== undefined) body += part.text;
              else {
                vars[`V${i}`] = part.bound;
                body += `\${V${i}}`;
              }
            });
            return Object.keys(vars).length === 0 ? { 'Fn::Sub': body } : { 'Fn::Sub': [body, vars] };
          }),
      },
      // Index 0 most: a literal list holds one element at least, a split
      // secret two pieces.
      {
        weight: 4,
        arbitrary: fc
          .tuple(fc.constantFrom(0, 0, 0, 1), rec('list'))
          .map(([i, l]) => ({ 'Fn::Select': [i, l] })),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(fc.constantFrom('IsYes', 'IsNo', 'Gen0'), rec('str'), rec('str'))
          .map(([c, a, b]) => ({ 'Fn::If': [c, a, b] })),
      },
      { weight: 2, arbitrary: rec('str').map((v) => ({ 'Fn::Base64': v })) },
      {
        weight: 2,
        arbitrary: fc
          .tuple(fc.constantFrom('top', 'missing'), fc.oneof(fc.constant('second'), rec('str')), rec('str'))
          .map(([k1, k2, def]) => ({ 'Fn::FindInMap': ['Map', k1, k2, { DefaultValue: def }] })),
      },
      // A cross-stack read NAMED by a composed string: the index serves every
      // `pbt-` export; no producer has the composed output name (a refusal).
      {
        weight: 1,
        arbitrary: rec('str').map((v) => ({ 'Fn::ImportValue': { 'Fn::Join': ['', ['pbt-', v]] } })),
      },
      {
        weight: 1,
        arbitrary: rec('str').map((v) => ({
          'Fn::GetStackOutput': { StackName: 'Producer7844', OutputName: { 'Fn::Join': ['', ['o', v]] } },
        })),
      }
    ),
    list: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth },
      { weight: 2, arbitrary: fc.array(rec('str'), { minLength: 1, maxLength: 3 }) },
      {
        weight: 4,
        arbitrary: fc.tuple(splitDelimiterArb, rec('str')).map(([d, v]) => ({ 'Fn::Split': [d, v] })),
      },
      { weight: 1, arbitrary: rec('str').map((v) => ({ 'Fn::GetAZs': v })) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(fc.oneof(fc.constant('10.0.0.0/16'), rec('str')), fc.constantFrom(2, 4))
          .map(([ip, count]) => ({ 'Fn::Cidr': [ip, count, 8] })),
      }
    ),
    // A `Conditions` operand: CloudFormation allows parameters, mappings and
    // string intrinsics there, never a resource attribute.
    condStr: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth },
      sourceArb.map((src) => src.leaf),
      literalArb,
      fc.constant<unknown>({ Ref: 'Plain' }),
      fc
        .tuple(delimiterArb, fc.array(rec('condStr'), { minLength: 1, maxLength: 2 }))
        .map(([d, parts]) => ({ 'Fn::Join': [d, parts] })),
      fc
        .tuple(splitDelimiterArb, rec('condStr'))
        .map(([d, v]) => ({ 'Fn::Select': [0, { 'Fn::Split': [d, v] }] })),
      // A cross-stack read in a condition is recorded in `imports` like any
      // other (its name redacted with the condition pass's bag).
      rec('condStr').map((v) => ({ 'Fn::ImportValue': { 'Fn::Join': ['', ['pbt-', v]] } }))
    ),
    cond: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth },
      fc
        .tuple(rec('condStr'), fc.oneof(literalArb, rec('condStr')))
        .map(([a, b]) => ({ 'Fn::Equals': [a, b] })),
      fc.tuple(rec('cond'), rec('cond')).map(([a, b]) => ({ 'Fn::And': [a, b] })),
      fc.tuple(rec('cond'), rec('cond')).map(([a, b]) => ({ 'Fn::Or': [a, b] })),
      rec('cond').map((a) => ({ 'Fn::Not': [a] })),
      fc.constant({ Condition: 'IsYes' })
    ),
  }));
  return fc
    .record({
      props: fc.array(fc.oneof(tie.str, tie.list), { minLength: 1, maxLength: 3 }),
      output: tie.str,
      gen0: tie.cond,
    })
    .map(({ props, output, gen0 }) => ({
      properties: Object.fromEntries(props.map((p, i) => [`Prop${i}`, p])),
      output,
      conditions: { Gen0: gen0 },
    }));
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const STACK = 'pbt-7844';
const SRC_ARN = 'arn:aws:sns:us-east-1:123456789012:src-topic';

function templateOf(c: Case, sibling: string): CloudFormationTemplate {
  return {
    Parameters: {
      Np: { Type: 'String', NoEcho: true },
      Plain: { Type: 'String' },
    },
    Mappings: { Map: { top: { second: 'mapped-value' } } },
    Conditions: {
      IsYes: { 'Fn::Equals': ['a', 'a'] },
      IsNo: { 'Fn::Equals': ['a', 'b'] },
      ...c.conditions,
    },
    Resources: {
      Src: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: 'src-topic' } },
      R: {
        Type: 'AWS::SSM::Parameter',
        Properties: { ...structuredClone(c.properties), Sibling: sibling },
        DependsOn: ['Src'],
      },
    },
    Outputs: {
      Out: { Value: structuredClone(c.output), Export: { Name: 'pbt-7844-export' } },
    },
  } as unknown as CloudFormationTemplate;
}

interface Artifacts {
  /** Every persisted artifact, as JSON, labelled by where it was written. */
  readonly written: Array<{ where: string; json: string }>;
}

interface Run {
  readonly ok: boolean;
  readonly error?: unknown;
}

interface Harness {
  deploy(template: CloudFormationTemplate, failUpdate?: boolean): Promise<Run>;
  readonly artifacts: Artifacts;
  readonly provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  saves(): number;
  state(): StackState | null;
}

function harness(): Harness {
  let failUpdate = false;
  const artifacts: Artifacts = { written: [] };
  // What AWS holds per physical id: a readback echoes what was sent, as an
  // SSM parameter's `Value` does, plaintext pieces included.
  const live = new Map<string, Record<string, unknown>>();
  const provider = {
    create: vi.fn((_id: string, type: string, props: Record<string, unknown>) => {
      const physicalId = type === 'AWS::SNS::Topic' ? SRC_ARN : 'pbt-param';
      live.set(physicalId, structuredClone(props));
      return Promise.resolve(
        type === 'AWS::SNS::Topic'
          ? { physicalId, attributes: { Arn: SRC_ARN, TopicName: 'src-topic' } }
          : // Attributes echo the properties sent, as an SSM parameter's
            // `Value` does (the integ arm of go-to-k/cdkd#7844 found it).
            { physicalId, attributes: structuredClone(props) }
      );
    }),
    update: vi.fn(
      (_id: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
        if (failUpdate) return Promise.reject(new Error('update failed'));
        live.set(physicalId, structuredClone(props));
        return Promise.resolve({ physicalId, wasReplaced: false });
      }
    ),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn((physicalId: string, _type: string, attribute: string) =>
      Promise.resolve(attribute === 'Arn' ? physicalId : undefined)
    ),
    readCurrentState: vi.fn((physicalId: string) =>
      Promise.resolve(live.has(physicalId) ? structuredClone(live.get(physicalId)) : undefined)
    ),
    import: vi.fn().mockResolvedValue({ physicalId: 'p', attributes: {} }),
  };
  let state: StackState | null = null;
  let saves = 0;
  const backend = {
    getState: vi.fn((stack: string) =>
      Promise.resolve(stack === STACK ? { state, etag: state === null ? undefined : 'e' } : null)
    ),
    saveState: vi.fn((_stack: string, _region: string, saved: StackState) => {
      saves += 1;
      const json = JSON.stringify(saved);
      artifacts.written.push({ where: 'state.json', json });
      state = JSON.parse(json) as StackState;
      return Promise.resolve('etag');
    }),
    listStacks: vi.fn().mockResolvedValue([]),
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    appendRollbackJournalSegment: vi.fn((...args: unknown[]) => {
      artifacts.written.push({ where: 'rollback journal', json: JSON.stringify(args) });
      return Promise.resolve();
    }),
    popRollbackJournalSegment: vi.fn(),
    deleteRollbackJournal: vi.fn(),
  };
  const exportIndex = {
    prefetch: vi.fn().mockResolvedValue(undefined),
    lookup: vi.fn((name: string) =>
      Promise.resolve(
        name.startsWith('pbt-')
          ? { value: 'imported-value', producerStack: 'Producer7844', producerRegion: 'us-east-1' }
          : undefined
      )
    ),
    patchEntry: vi.fn().mockResolvedValue(true),
    updateForStack: vi.fn((...args: unknown[]) => {
      artifacts.written.push({ where: 'exports index', json: JSON.stringify(args.slice(0, 3)) });
      return Promise.resolve();
    }),
  };
  const levels = [['Src'], ['R']];
  const engine = (): DeployEngine =>
    new DeployEngine(
      backend as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue(levels),
        getDirectDependencies: vi.fn((_dag: unknown, id: string) => (id === 'R' ? ['Src'] : [])),
      } as never,
      new DiffCalculator() as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      {
        dryRun: false,
        noRollback: false,
        parameters: { Np: NOECHO_VALUE, Plain: 'plain-param' },
      } as never,
      'us-east-1',
      exportIndex as never
    );
  return {
    async deploy(template, fail = false) {
      failUpdate = fail;
      try {
        await engine().deploy(STACK, template);
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      }
    },
    artifacts,
    provider,
    saves: () => saves,
    state: () => state,
  };
}

// ---------------------------------------------------------------------------
// The invariants
// ---------------------------------------------------------------------------

const BASE64_TOKEN = /[A-Za-z0-9+/]{8,}={0,2}/g;
const PRINTABLE = /^[\x20-\x7e]*$/;

/** `text` with each printable base64 run decoded in place, three levels deep. */
function decoded(text: string): string {
  let out = text;
  for (let depth = 0; depth < 3; depth++) {
    const next = out.replace(BASE64_TOKEN, (token) => {
      if (token.length % 4 !== 0) return token;
      const plain = Buffer.from(token, 'base64').toString('latin1');
      return PRINTABLE.test(plain) && plain.length > 0 ? `${token}[b64:${plain}]` : token;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

interface Leak {
  readonly source: string;
  readonly where: string;
  readonly run: string;
  /** The text around it, the secret's own runs masked, to name the position. */
  readonly near: string;
}

function leaksIn(artifacts: Artifacts): Leak[] {
  const leaks: Leak[] = [];
  for (const { where, json } of artifacts.written) {
    // JSON escapes nothing a secret holds; decode base64 renderings too.
    const text = decoded(json);
    for (const source of SOURCES) {
      const run = floorRunsOf(source.secret).find((r) => text.includes(r));
      if (run !== undefined) {
        const at = text.indexOf(run);
        const near = text
          .slice(Math.max(0, at - 120), at + 20)
          .replace(new RegExp(floorRunsOf(source.secret).join('|'), 'g'), '<run>');
        leaks.push({ source: source.id, where, run, near });
      }
    }
  }
  return leaks;
}

/** The resources' records of a state, without bookkeeping fields that move per save. */
function recordsOf(state: StackState | null): string {
  const resources = state?.resources ?? {};
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(resources).map(([id, r]) => [
        id,
        { properties: r.properties, attributes: r.attributes, physicalId: r.physicalId },
      ])
    )
  );
}

/**
 * Each `derivedSecretLeaves` coordinate of a saved record that does NOT hold
 * the mask in `properties`: `cdkd drift` would skip a real comparison there.
 */
function unmaskedDerivedLeaves(state: StackState | null): string[] {
  const out: string[] = [];
  for (const [id, record] of Object.entries(state?.resources ?? {})) {
    for (const coordinate of derivedSecretLeavesOf(record) ?? []) {
      let cursor: unknown = record.properties;
      for (const segment of coordinate) {
        cursor =
          cursor !== null && typeof cursor === 'object'
            ? (cursor as Record<string | number, unknown>)[segment]
            : undefined;
      }
      if (!isWhollyMask(cursor)) out.push(`${id}.${coordinate.join('.')}`);
    }
  }
  return out;
}

/** The `derivedSecretLeaves` of a saved record, as dotted paths. */
function derivedPathsOf(state: StackState | null, id: string): string[] {
  const record = state?.resources[id];
  return (record === undefined ? [] : (derivedSecretLeavesOf(record) ?? [])).map((c) => c.join('.'));
}

interface CaseOutcome {
  /** Which persist paths this case wrote to (`state.json` observed baseline counted apart). */
  readonly wrote: ReadonlySet<string>;
  readonly created: boolean;
  readonly createError?: string;
  readonly leaks: Leak[];
  readonly redeploy?: { creates: number; updates: number; before: string; after: string };
  /** `derivedSecretLeaves` coordinates the create wrote that hold no mask. */
  readonly unclassified: string[];
  /** R's `derivedSecretLeaves` after the create, as dotted paths. */
  readonly derivedPaths: string[];
}

async function runCase(c: Case): Promise<CaseOutcome> {
  const h = harness();
  const first = await h.deploy(templateOf(c, 'one'));
  const created = first.ok;
  let redeploy: CaseOutcome['redeploy'];
  const unclassified = created ? unmaskedDerivedLeaves(h.state()) : [];
  const derivedPathsOfCreate = created ? derivedPathsOf(h.state(), 'R') : [];
  if (created) {
    const before = recordsOf(h.state());
    const creates = h.provider.create.mock.calls.length;
    const updates = h.provider.update.mock.calls.length;
    await h.deploy(templateOf(c, 'one'));
    redeploy = {
      creates: h.provider.create.mock.calls.length - creates,
      updates: h.provider.update.mock.calls.length - updates,
      before,
      after: recordsOf(h.state()),
    };
    // An edited sibling whose update FAILS: the journal and the rollback.
    await h.deploy(templateOf(c, 'two'), true);
  }
  const wrote = new Set(h.artifacts.written.map((a) => a.where));
  if (h.artifacts.written.some((a) => a.where === 'state.json' && a.json.includes('"observedProperties"'))) {
    wrote.add('observedProperties');
  }
  return {
    wrote,
    unclassified,
    derivedPaths: created ? derivedPathsOfCreate : [],
    created,
    ...(!created && { createError: causeChain(first.error) }),
    leaks: leaksIn(h.artifacts),
    ...(redeploy && { redeploy }),
  };
}

function causeChain(error: unknown): string {
  const parts: string[] = [];
  for (let e = error, depth = 0; e !== undefined && depth < 5; depth++) {
    parts.push(e instanceof Error ? e.message : String(e));
    e = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
  }
  return parts.join(' <- ');
}

function sourcesIn(c: Case): Source[] {
  const text = JSON.stringify(c);
  return SOURCES.filter((s) => text.includes(JSON.stringify(s.leaf).slice(1, -1)) || text.includes(s.subText));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('the intrinsics the resolver dispatches (go-to-k/cdkd#7844)', () => {
  it('every dispatched intrinsic has a secret-operand role, and every role names one', () => {
    const dispatched = dispatchedIntrinsics();
    expect(dispatched.length).toBeGreaterThanOrEqual(18);
    for (const key of dispatched) {
      expect(
        Object.hasOwn(SECRET_OPERAND_ROLES, key),
        `${key} is dispatched by resolveValue but has no role in SECRET_OPERAND_ROLES`
      ).toBe(true);
    }
    for (const key of Object.keys(SECRET_OPERAND_ROLES)) {
      expect(dispatched, `${key} has a role but resolveValue no longer dispatches it`).toContain(key);
    }
  });
});

describe('each source, bare and transformed, persists no secret text (go-to-k/cdkd#7844)', () => {
  for (const source of SOURCES) {
    it(source.id, async () => {
      const piece = (i: number): unknown => ({ 'Fn::Select': [i, { 'Fn::Split': ['-', source.leaf] }] });
      const c: Case = {
        properties: {
          Bare: source.leaf,
          Piece0: piece(0),
          Piece1: piece(1),
          Whole: { 'Fn::Split': ['-', source.leaf] },
          Joined: { 'Fn::Join': [':', ['prefix', piece(0)]] },
          Subbed: { 'Fn::Sub': ['host=${P}', { P: piece(1) }] },
          Encoded: { 'Fn::Base64': source.leaf },
          EncodedPiece: { 'Fn::Base64': piece(0) },
        },
        output: piece(1),
        conditions: { Gen0: { Condition: 'IsYes' } },
      };
      const outcome = await runCase(c);
      expect(outcome.createError).toBeUndefined();
      expect(outcome.leaks).toEqual([]);
      expect(outcome.unclassified).toEqual([]);
      // Each derived position is recorded for drift; the bare reference
      // (a token) is not. A `NoEcho` value's positions are `noEchoLeaves`.
      if (source.kind === 'dynamic-reference') expect(outcome.derivedPaths).toEqual(
        expect.arrayContaining(['Piece0', 'Piece1', 'Whole', 'Joined', 'Subbed', 'EncodedPiece'])
      );
      expect(outcome.derivedPaths).not.toContain('Bare');
      expect(outcome.redeploy!.creates + outcome.redeploy!.updates, 'the redeploy sends nothing').toBe(0);
      expect(outcome.redeploy!.after).toBe(outcome.redeploy!.before);
    });
  }
});

describe('no secret reaches a persisted artifact through any composition (go-to-k/cdkd#7844)', () => {
  it('holds over generated templates: create, unchanged redeploy, failed update and rollback', async () => {
    const reachedIntrinsics = new Map<string, number>();
    const reachedSources = new Map<string, number>();
    let createdCases = 0;
    const reachedPaths = new Map<string, number>();
    await fc.assert(
      fc.asyncProperty(caseArb(4), async (c) => {
        intrinsicsOf(c, reachedIntrinsics);
        for (const s of sourcesIn(c)) reachedSources.set(s.id, (reachedSources.get(s.id) ?? 0) + 1);
        const outcome = await runCase(c);
        for (const where of outcome.wrote) reachedPaths.set(where, (reachedPaths.get(where) ?? 0) + 1);
        if (outcome.leaks.length > 0) {
          throw new Error(`secret text persisted:\n${JSON.stringify(outcome.leaks, null, 2)}`);
        }
        if (outcome.unclassified.length > 0) {
          throw new Error(`a derived coordinate holds no mask: ${outcome.unclassified.join(', ')}`);
        }
        if (outcome.redeploy !== undefined) {
          createdCases += 1;
          const { creates, updates, before, after } = outcome.redeploy;
          if (creates + updates !== 0 || before !== after) {
            throw new Error(
              `the unchanged redeploy was not a no-op (creates ${creates}, updates ${updates}):\n` +
                `before ${before}\nafter  ${after}`
            );
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
    );
    // Reach floors at the CI seed.
    for (const key of Object.keys(SECRET_OPERAND_ROLES)) {
      expect(reachedIntrinsics.get(key) ?? 0, `${key} reached`).toBeGreaterThanOrEqual(5);
    }
    for (const s of SOURCES) {
      expect(reachedSources.get(s.id) ?? 0, `${s.id} reached`).toBeGreaterThanOrEqual(10);
    }
    expect(createdCases, 'cases whose create succeeded').toBeGreaterThanOrEqual(Math.floor(NUM_RUNS / 4));
    // Every persist path the property guards was written by many cases.
    for (const where of ['state.json', 'observedProperties', 'rollback journal', 'exports index']) {
      expect(reachedPaths.get(where) ?? 0, `${where} written`).toBeGreaterThanOrEqual(
        Math.floor(NUM_RUNS / 10)
      );
    }
  }, SHRINK_BUDGET_MS);
});
