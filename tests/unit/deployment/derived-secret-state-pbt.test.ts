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
 * NoPublicMask -> a property reading no secret source persists as sent, in
 *   `properties` and its `attributes` echo (no exemption since #7847).
 * DerivedLeavesMasked -> every `derivedSecretLeaves` coordinate the create
 *   wrote holds the mask in `properties`, so `cdkd drift`
 *   (`partitionDerivedSecretChanges`) never skips a real comparison; the
 *   per-source cases pin that each derived position is recorded.
 * EveryMaskListed -> every `***` in a saved record's `properties` stands at a position
 *   `derivedSecretLeaves` or `noEchoLeaves` names, whatever masked it.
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
import { credentialFor, dispatchedIntrinsics, floorRunsOf } from './_credential-log-harness.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { REFUSED_FINGERPRINT } from '../../../src/deployment/masked-property-fingerprints/core.js';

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
        // A JSON secret whose pieces split on `"` include common words.
        const value =
          id === 'pbt-7844-json'
            ? `{"username":"admin","password":"${secretOf(`sm:${id}`)}"}`
            : id === 'pbt-7844-cidr'
              ? `10.0.0.0/16-${secretOf(`sm:${id}`)}`
              : secretOf(`sm:${id}`);
        return {
          SecretString: value,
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

/**
 * Every intrinsic key the resolver DISPATCHED in this file's deploys, counted
 * (review round 1, item F): reach is read from resolution, never from the
 * template text, so an intrinsic in an unselected `Fn::If` branch or behind a
 * refused read does not count.
 */
const resolvedIntrinsics = new Map<string, number>();
{
  const proto = IntrinsicFunctionResolver.prototype as unknown as {
    resolveValue: (value: unknown, context: unknown) => Promise<unknown>;
  };
  const original = proto.resolveValue;
  proto.resolveValue = function (this: unknown, value: unknown, context: unknown) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      const key = keys.length === 1 ? keys[0]! : undefined;
      if (key !== undefined && (key === 'Ref' || key === 'Condition' || key.startsWith('Fn::'))) {
        resolvedIntrinsics.set(key, (resolvedIntrinsics.get(key) ?? 0) + 1);
      }
    }
    return original.call(this, value, context);
  };
}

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
    // Its leak runs are the password's alone: the JSON scaffolding and the
    // username (`admin`) are words public siblings spell too.
    id: 'secretsmanager-json',
    kind: 'dynamic-reference',
    secret: credentialFor('sm:pbt-7844-json'),
    leaf: '{{resolve:secretsmanager:pbt-7844-json}}',
    subText: '{{resolve:secretsmanager:pbt-7844-json}}',
  },
  {
    // CDK's `secret.secretValue` shape: the token ASSEMBLED by a join, no
    // template string spells it (the integ arm of review round 1 found it).
    id: 'secretsmanager-assembled',
    kind: 'dynamic-reference',
    secret: credentialFor('sm:pbt-7844-asm'),
    leaf: { 'Fn::Join': ['', ['{{resolve:secretsmanager:', 'pbt-7844-asm', '}}']] },
    subText: '{{resolve:secretsmanager:pbt-7844-asm}}',
  },
  {
    id: 'secretsmanager-cidr',
    kind: 'dynamic-reference',
    secret: credentialFor('sm:pbt-7844-cidr'),
    leaf: '{{resolve:secretsmanager:pbt-7844-cidr}}',
    subText: '{{resolve:secretsmanager:pbt-7844-cidr}}',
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
const literalArb = fc.constantFrom(
  'abc',
  'prefix-',
  'svc/path',
  'x',
  'value:one',
  'host.example',
  // Words a JSON secret's pieces share (review round 1, item A).
  'admin',
  'username',
  'password',
  'admin user, username lookup',
  '/app/password-rotation'
);
const delimiterArb = fc.constantFrom('', '-', ':', '/');
/** `-` first: it is each secret's own group separator. */
const splitDelimiterArb = fc.constantFrom('-', '-', ':', '/', '"');

interface Case {
  /** The consumer resource's properties. */
  readonly properties: Record<string, unknown>;
  /** Which {@link OVER_MASK_SHAPES} entry was merged into `properties`, if any. */
  readonly shape?: string;
  /** One exported output. */
  readonly output: unknown;
  readonly conditions: Record<string, unknown>;
}

const JSON_REF = '{{resolve:secretsmanager:pbt-7844-json}}';
const CIDR_REF = '{{resolve:secretsmanager:pbt-7844-cidr}}';
const PUBLIC_BLOCK = { 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', 2, 8] }] };

/**
 * Review round 1, item A: shapes in which a value derived from a secret SPELLS
 * a public sibling's text, so an over-broad needle would mask the sibling
 * (NoPublicMask). One is merged into a case's properties with some weight.
 */
const OVER_MASK_SHAPES: Readonly<Record<string, Record<string, unknown>>> = {
  // A JSON secret split on `"`: `admin` is a piece AND a sibling literal.
  'json-word': { Words: { 'Fn::Split': ['"', JSON_REF] }, User: 'admin', Desc: 'admin user, username lookup' },
  // The reviewer's probe: the password piece beside words its JSON spells.
  'json-password': {
    Pw: { 'Fn::Select': [7, { 'Fn::Split': ['"', JSON_REF] }] },
    Name: '/app/password-rotation',
  },
  // A public CIDR block joined to a secret and split out again.
  'public-element': {
    Parts: { 'Fn::Split': ['|', { 'Fn::Join': ['|', [PUBLIC_BLOCK, '{{resolve:secretsmanager:pbt-7844-a}}']] }] },
    Public: PUBLIC_BLOCK,
  },
  // A public-domain call (`Fn::Cidr`) over a piece of a secret.
  'public-domain': {
    Subnet: { 'Fn::Select': [0, { 'Fn::Cidr': [{ 'Fn::Select': [0, { 'Fn::Split': ['-', CIDR_REF] }] }, 2, 8] }] },
    Public: PUBLIC_BLOCK,
  },
  // go-to-k/cdkd#7847: an encoding of template text a split-out piece spells
  // (the position twin is keyed by value).
  'json-base64': {
    Words: { 'Fn::Split': ['"', JSON_REF] },
    Enc: { 'Fn::Base64': 'admin' },
    EncSelect: { 'Fn::Base64': { 'Fn::Select': [0, ['username', 'x']] } },
    EncSub: { 'Fn::Base64': { 'Fn::Sub': 'admin' } },
  },
  // go-to-k/cdkd#7847: a `NoEcho` leaf holding a JSON key (`username`) beside
  // a public property whose attribute echo embeds it.
  'noecho-word': {
    Piece: { 'Fn::Select': [1, { 'Fn::Split': ['"', { 'Fn::Join': ['', [{ Ref: 'Np' }, JSON_REF]] }] }] },
    Desc: 'admin user, username lookup',
  },
};

/** An intrinsic call with a sibling key the resolver ignores (go-to-k/cdkd#7847 review). */
function withSiblingKey(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  if (keys.length !== 1 || !(keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) return value;
  return { ...(value as Record<string, unknown>), Note: 'sibling' };
}

/** Does the case hold a multi-key intrinsic ({@link withSiblingKey})? */
function holdsMultiKeyIntrinsic(c: Case): boolean {
  return JSON.stringify(c.properties).includes('"Note":"sibling"');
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
      // A parameter that holds a reference, then a reference the template spells.
      {
        weight: 2,
        arbitrary: sourceArb.map((s) => ({ 'Fn::Join': ['/', [{ Ref: 'Pointed' }, s.leaf]] })),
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
      // go-to-k/cdkd#7847 review: a MULTI-KEY intrinsic. The resolver
      // dispatches on the key's presence and ignores the sibling, so every
      // provenance walker must read it as that intrinsic, never as a plain
      // object whose `Fn::Sub` text or `Ref` name is a literal.
      { weight: 2, arbitrary: rec('str').map(withSiblingKey) },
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
      output: fc.oneof(tie.str, fc.constantFrom('admin', 'password', '10.0.0.0/24')),
      gen0: tie.cond,
      shape: fc.option(fc.constantFrom(...Object.keys(OVER_MASK_SHAPES)), { freq: 2 }),
    })
    .map(({ props, output, gen0, shape }) => ({
      properties: {
        ...Object.fromEntries(props.map((p, i) => [`Prop${i}`, p])),
        ...(shape !== null && structuredClone(OVER_MASK_SHAPES[shape]!)),
      },
      ...(shape !== null && { shape }),
      output,
      conditions: { Gen0: gen0 },
    }));
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const STACK = 'pbt-7844';
const SRC_ARN = 'arn:aws:sns:us-east-1:123456789012:src-topic';

function templateOf(c: Case, sibling: string, extra?: unknown): CloudFormationTemplate {
  return {
    Parameters: {
      Np: { Type: 'String', NoEcho: true },
      Plain: { Type: 'String' },
      Pointed: { Type: 'String', Default: '{{resolve:secretsmanager:pbt-7844-ptr}}' },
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
      // A second reader, provisioned after R: the successful update that adds
      // a derived value, then the update that fails, so R's successful update
      // is rolled back (the replay restore). R's baseline replays only where
      // it holds no mask (a mask refuses the replay, `refuseMaskedReplayBaseline`).
      R2: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          ...structuredClone(c.properties),
          Sibling: sibling,
          ...(extra !== undefined && { Extra: structuredClone(extra) }),
        },
        DependsOn: ['R'],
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
  /** `failUpdate`: the logical ids whose update rejects. */
  deploy(template: CloudFormationTemplate, failUpdate?: readonly string[]): Promise<Run>;
  readonly artifacts: Artifacts;
  readonly provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  saves(): number;
  state(): StackState | null;
  /** The resolved properties the latest create / update of `id` sent. */
  sent(id: string): Record<string, unknown> | undefined;
}

function harness(): Harness {
  let failUpdate: readonly string[] = [];
  const artifacts: Artifacts = { written: [] };
  // What AWS holds per physical id: a readback echoes what was sent, as an
  // SSM parameter's `Value` does, plaintext pieces included.
  const live = new Map<string, Record<string, unknown>>();
  // What each logical id's latest create / update SENT (the resolved values).
  const sent = new Map<string, Record<string, unknown>>();
  const provider = {
    create: vi.fn((id: string, type: string, props: Record<string, unknown>) => {
      const physicalId = type === 'AWS::SNS::Topic' ? SRC_ARN : `pbt-param-${id}`;
      sent.set(id, structuredClone(props));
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
      (id: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
        if (failUpdate.includes(id)) return Promise.reject(new Error('update failed'));
        sent.set(id, structuredClone(props));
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
    loadCount: 1,
    patchEntry: vi.fn().mockResolvedValue(true),
    updateForStack: vi.fn((...args: unknown[]) => {
      artifacts.written.push({ where: 'exports index', json: JSON.stringify(args.slice(0, 3)) });
      return Promise.resolve();
    }),
  };
  const levels = [['Src'], ['R'], ['R2']];
  const engine = (): DeployEngine =>
    new DeployEngine(
      backend as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn(), listRetiringExports: vi.fn(async () => undefined) } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue(levels),
        getDirectDependencies: vi.fn((_dag: unknown, id: string) =>
          id === 'R' ? ['Src'] : id === 'R2' ? ['R'] : []
        ),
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
    async deploy(template, fail = []) {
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
    sent: (id: string) => sent.get(id),
    saves: () => saves,
    state: () => state,
  };
}

// ---------------------------------------------------------------------------
// The invariants
// ---------------------------------------------------------------------------

const BASE64_RUN = /[A-Za-z0-9+/]{8,}={0,2}/g;

/**
 * `text` followed by the decoding of every base64 run in it at each of the
 * four alignments (an encoding embedded after an alphanumeric prefix,
 * `abcSGVsbG8=`, starts mid-run), and of those decodings once more. Decoded
 * bytes are appended whatever they are: a credential's run in random bytes is
 * not a coincidence the generator can produce.
 */
function decoded(text: string): string {
  const parts = [text];
  let frontier = [text];
  for (let depth = 0; depth < 2; depth++) {
    const next: string[] = [];
    for (const chunk of frontier) {
      for (const match of chunk.matchAll(BASE64_RUN)) {
        const run = match[0].replace(/=+$/, '');
        for (let offset = 0; offset < 4; offset++) {
          const body = run.slice(offset);
          const usable = body.slice(0, body.length - (body.length % 4));
          if (usable.length < 8) continue;
          next.push(Buffer.from(usable, 'base64').toString('latin1'));
        }
      }
    }
    parts.push(...next);
    frontier = next;
  }
  return parts.join('\n');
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

/** `***` positions in `properties` that no list of the record names (EveryMaskListed). */
function unlistedMasks(state: StackState | null): string[] {
  const out: string[] = [];
  for (const [id, record] of Object.entries(state?.resources ?? {})) {
    const listed = [...(record.derivedSecretLeaves ?? []), ...(record.noEchoLeaves ?? [])].map((c) =>
      JSON.stringify(c)
    );
    const walk = (node: unknown, path: (string | number)[]): void => {
      if (listed.includes(JSON.stringify(path))) return;
      if (node === '***') out.push(`${id}.${path.join('.')}`);
      else if (Array.isArray(node)) node.forEach((item, i) => walk(item, [...path, i]));
      else if (node !== null && typeof node === 'object') {
        for (const [key, child] of Object.entries(node)) walk(child, [...path, key]);
      }
    };
    walk(record.properties, []);
  }
  return out;
}

/** Does `value` read no secret source (no reference, no `NoEcho` parameter)? */
function readsNoSource(value: unknown): boolean {
  const text = JSON.stringify(value ?? null);
  return !['{{resolve:', '"Np"', '${Np}', '"Pointed"'].some((source) => text.includes(source));
}

/**
 * NoPublicMask (review round 1, item A): each top-level property of R whose
 * template value reads no secret source persists exactly as it was SENT, in
 * `properties` and in its `attributes` echo, and a literal output persists as
 * written. A derived piece of a secret (a JSON key, `admin`) must not mask a
 * public value that spells the same text. No exemption (go-to-k/cdkd#7847):
 * an `Fn::Base64` over such text, and an attribute echoing a public property
 * beside a `NoEcho` leaf, are covered too.
 */
function maskedPublicValues(c: Case, h: Harness): string[] {
  const out: string[] = [];
  const record = h.state()?.resources['R'];
  const sent = h.sent('R');
  if (record === undefined || sent === undefined) return out;
  for (const [key, template] of Object.entries(c.properties)) {
    if (!readsNoSource(template) || !Object.hasOwn(sent, key)) continue;
    const expected = JSON.stringify(sent[key]);
    if (JSON.stringify(record.properties[key]) !== expected) out.push(`properties.${key}`);
    if (JSON.stringify(record.attributes?.[key]) !== expected) out.push(`attributes.${key}`);
  }
  const outputs = h.state()?.outputs as Record<string, unknown> | undefined;
  if (typeof c.output === 'string' && readsNoSource(c.output) && outputs?.['Out'] !== c.output) {
    out.push('outputs.Out');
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
  /** `***` positions a deploy of the case saved that no list names. */
  readonly unlisted: string[];
  /** R's `derivedSecretLeaves` after the create, as dotted paths. */
  readonly derivedPaths: string[];
  /** Public values the create persisted other than as sent (NoPublicMask). */
  readonly maskedPublic: string[];
  /** The R/R2 step's rollback replayed R's update (a second `update` call for R). */
  readonly replayedR: boolean;
}

async function runCase(c: Case): Promise<CaseOutcome> {
  const h = harness();
  const first = await h.deploy(templateOf(c, 'one'));
  const created = first.ok;
  let redeploy: CaseOutcome['redeploy'];
  let replayedR = false;
  const unclassified = created ? unmaskedDerivedLeaves(h.state()) : [];
  const unlisted = created ? unlistedMasks(h.state()) : [];
  const derivedPathsOfCreate = created ? derivedPathsOf(h.state(), 'R') : [];
  const maskedPublic = created ? maskedPublicValues(c, h) : [];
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
    // A SUCCESSFUL update that sends a new derived value to R2 (the update save).
    await h.deploy(templateOf(c, 'two', EXTRA));
    // Both readers edited; R's update succeeds and R2's FAILS: the journal,
    // and the rollback replay that restores R.
    const rUpdates = (): number =>
      h.provider.update.mock.calls.filter((call) => call[0] === 'R').length;
    const before4 = rUpdates();
    await h.deploy(templateOf(c, 'three', EXTRA), ['R2']);
    // R's forward update, then the rollback's replay of it.
    replayedR = rUpdates() - before4 >= 2;
  }
  const wrote = new Set(h.artifacts.written.map((a) => a.where));
  if (h.artifacts.written.some((a) => a.where === 'state.json' && a.json.includes('"observedProperties"'))) {
    wrote.add('observedProperties');
  }
  return {
    wrote,
    replayedR,
    maskedPublic,
    unclassified,
    unlisted: [...new Set([...unlisted, ...unlistedMasks(h.state())])],
    derivedPaths: created ? derivedPathsOfCreate : [],
    created,
    ...(!created && { createError: causeChain(first.error) }),
    leaks: leaksIn(h.artifacts),
    ...(redeploy && { redeploy }),
  };
}

/** The derived value the third deploy adds to R. */
const EXTRA = {
  'Fn::Join': [':', ['extra', { 'Fn::Select': [1, { 'Fn::Split': ['-', '{{resolve:secretsmanager:pbt-7844-a}}'] }] }]],
};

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
      expect(outcome.unlisted).toEqual([]);
      expect(outcome.maskedPublic).toEqual([]);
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
    // Reach counted from what the resolver actually DISPATCHED, not from the
    // template text: an intrinsic in an unselected branch never ran.
    const reachedIntrinsics = resolvedIntrinsics;
    reachedIntrinsics.clear();
    const reachedSources = new Map<string, number>();
    let createdCases = 0;
    const reachedShapes = new Map<string, number>();
    let replayedCases = 0;
    let multiKeyCases = 0;
    let pointedCases = 0;
    const reachedPaths = new Map<string, number>();
    await fc.assert(
      fc.asyncProperty(caseArb(4), async (c) => {
        for (const s of sourcesIn(c)) reachedSources.set(s.id, (reachedSources.get(s.id) ?? 0) + 1);
        const outcome = await runCase(c);
        for (const where of outcome.wrote) reachedPaths.set(where, (reachedPaths.get(where) ?? 0) + 1);
        if (outcome.leaks.length > 0) {
          throw new Error(`secret text persisted:\n${JSON.stringify(outcome.leaks, null, 2)}`);
        }
        if (outcome.maskedPublic.length > 0) {
          throw new Error(`a public value was persisted masked: ${outcome.maskedPublic.join(', ')}`);
        }
        if (outcome.unclassified.length > 0) {
          throw new Error(`a derived coordinate holds no mask: ${outcome.unclassified.join(', ')}`);
        }
        if (outcome.unlisted.length > 0) {
          throw new Error(`a masked position is in no list: ${outcome.unlisted.join(', ')}`);
        }
        if (JSON.stringify(c.properties).includes('"Pointed"')) pointedCases += 1;
        if (outcome.redeploy !== undefined) {
          createdCases += 1;
          if (outcome.replayedR) replayedCases += 1;
          if (holdsMultiKeyIntrinsic(c)) multiKeyCases += 1;
          if (c.shape !== undefined) reachedShapes.set(c.shape, (reachedShapes.get(c.shape) ?? 0) + 1);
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
    // The partial-failure step really replays R (the restore path is written).
    expect(multiKeyCases, 'created cases holding a multi-key intrinsic').toBeGreaterThanOrEqual(
      Math.floor(NUM_RUNS / 20)
    );
    expect(pointedCases, 'cases reading a parameter that holds a reference').toBeGreaterThanOrEqual(
      Math.floor(NUM_RUNS / 20)
    );
    expect(replayedCases, 'cases whose rollback replayed R').toBeGreaterThanOrEqual(
      Math.floor(NUM_RUNS / 20)
    );
    for (const shape of Object.keys(OVER_MASK_SHAPES)) {
      expect(reachedShapes.get(shape) ?? 0, `${shape} shape created`).toBeGreaterThanOrEqual(10);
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

describe('public text beside a secret persists as sent (go-to-k/cdkd#7847)', () => {
  const base = { output: 'x', conditions: { Gen0: { Condition: 'IsYes' } } };
  const b64 = (text: string): string => Buffer.from(text).toString('base64');
  type Rec = NonNullable<ReturnType<Harness['state']>>['resources'][string];
  /** Deploy `c` once and return R's record. */
  async function created(c: Case): Promise<Rec> {
    const h = harness();
    const run = await h.deploy(templateOf(c, 'one'));
    expect(run.ok, causeChain(run.error)).toBe(true);
    return h.state()!.resources['R']!;
  }

  it('an Fn::Base64 over template text equal to a split-out piece is not masked', async () => {
    const c: Case = { ...base, properties: structuredClone(OVER_MASK_SHAPES['json-base64']!) };
    const record = await created(c);
    for (const [key, text] of [
      ['Enc', 'admin'],
      ['EncSelect', 'username'],
      ['EncSub', 'admin'],
    ] as const) {
      expect(record.properties[key], key).toBe(b64(text));
      expect(record.attributes?.[key], key).toBe(b64(text));
    }
    const outcome = await runCase(c);
    expect(outcome.leaks).toEqual([]);
    expect(outcome.maskedPublic).toEqual([]);
    expect(outcome.redeploy!.creates + outcome.redeploy!.updates).toBe(0);
  });

  /**
   * The record the pre-#7847 binary wrote for the over-masked encodings:
   * `***`, with the refused fingerprint it stamps on a key whose template
   * value holds text a secret also spells (or, from a pre-#4451 writer, no
   * fingerprint at all).
   */
  function oldBinaryRecord(h: Harness, fingerprint: 'refused' | 'none'): void {
    for (const id of ['R', 'R2']) {
      const record = h.state()!.resources[id]!;
      record.properties = { ...record.properties, Enc: '***', EncSelect: '***', EncSub: '***' };
      const rest = { ...(record.maskedPropertyFingerprints ?? {}) };
      for (const key of ['Enc', 'EncSelect', 'EncSub']) {
        if (fingerprint === 'refused') rest[key] = REFUSED_FINGERPRINT;
        else delete rest[key];
      }
      record.maskedPropertyFingerprints = rest;
    }
  }

  it('an older binary over-mask: one UPDATE per resource after the upgrade, then a no-op (review round 2)', async () => {
    const c: Case = { ...base, properties: structuredClone(OVER_MASK_SHAPES['json-base64']!) };
    const h = harness();
    expect((await h.deploy(templateOf(c, 'one'))).ok).toBe(true);
    oldBinaryRecord(h, 'refused');
    const updatesOf = (): string[] => h.provider.update.mock.calls.map((call) => String(call[0]));
    const before = updatesOf().length;
    expect((await h.deploy(templateOf(c, 'one'))).ok).toBe(true);
    // The accepted cost: the encoding is sent once (an EC2 `UserData` may
    // stop and start its instance), and the record is unmasked.
    expect(updatesOf().slice(before).sort()).toEqual(['R', 'R2']);
    expect(h.state()!.resources['R']!.properties['Enc']).toBe(b64('admin'));
    const after = updatesOf().length;
    expect((await h.deploy(templateOf(c, 'one'))).ok).toBe(true);
    expect(updatesOf().length - after, 'the second deploy is a no-op').toBe(0);
  });

  it('an older binary over-mask with no fingerprint and an edit: the edit is sent (review round 2)', async () => {
    const c: Case = { ...base, properties: structuredClone(OVER_MASK_SHAPES['json-base64']!) };
    const h = harness();
    expect((await h.deploy(templateOf(c, 'one'))).ok).toBe(true);
    oldBinaryRecord(h, 'none');
    const edited: Case = {
      ...c,
      properties: { ...structuredClone(c.properties), Enc: { 'Fn::Base64': 'admin-2' } },
    };
    const before = h.provider.update.mock.calls.length;
    expect((await h.deploy(templateOf(edited, 'one'))).ok).toBe(true);
    expect(h.provider.update.mock.calls.length - before).toBe(2);
    expect(h.sent('R')?.['Enc']).toBe(b64('admin-2'));
    expect(h.state()!.resources['R']!.properties['Enc']).toBe(b64('admin-2'));
  });


  it('a multi-key intrinsic is read as the resolver dispatches it, by every walker (review round 1)', async () => {
    const sm = '{{resolve:secretsmanager:pbt-7844-a}}';
    const c: Case = {
      ...base,
      properties: {
        NoEchoRef: { Ref: 'Np', Note: 'x' },
        NoEchoSub: { 'Fn::Sub': 'x-${Np}', Note: 'x' },
        Piece: { 'Fn::Select': [1, { 'Fn::Split': ['-', sm] }], Note: 'x' },
        PieceInner: { 'Fn::Select': [1, { 'Fn::Split': ['-', sm], Note: 'x' }] },
        Encoded: { 'Fn::Base64': sm, Note: 'x' },
      },
    };
    const record = await created(c);
    for (const key of Object.keys(c.properties)) {
      expect(record.properties[key], key).toBe('***');
      expect(record.attributes?.[key], key).toBe('***');
    }
    expect(record.noEchoLeaves).toEqual(expect.arrayContaining([['NoEchoRef'], ['NoEchoSub']]));
    expect(derivedPathsOf({ resources: { R: record } } as unknown as StackState, 'R')).toEqual(
      expect.arrayContaining(['Piece', 'PieceInner', 'Encoded'])
    );
    const outcome = await runCase(c);
    expect(outcome.leaks).toEqual([]);
    expect(outcome.redeploy!.creates + outcome.redeploy!.updates).toBe(0);
  });

  it('a public parameter split beside an encoding of a secret it is joined to stays as sent (review round 1, seed 1)', async () => {
    const sm = '{{resolve:secretsmanager:pbt-7844-a}}';
    const c: Case = {
      ...base,
      properties: {
        Public: { 'Fn::Split': ['-', { Ref: 'Plain' }] },
        Derived: {
          'Fn::Split': [
            '-',
            { 'Fn::Sub': ['${V0}${V1}', { V0: { 'Fn::Join': ['', [{ Ref: 'Plain' }, sm]] }, V1: { 'Fn::Base64': sm } }] },
          ],
        },
      },
    };
    const record = await created(c);
    expect(record.properties['Public']).toEqual(['plain', 'param']);
    expect(record.properties['Derived']).toBe('***');
    const outcome = await runCase(c);
    expect(outcome.leaks).toEqual([]);
    expect(outcome.maskedPublic).toEqual([]);
  });

  it('an Fn::Base64 over a piece of the secret is still masked', async () => {
    const c: Case = {
      ...base,
      properties: { Enc: { 'Fn::Base64': { 'Fn::Select': [7, { 'Fn::Split': ['"', JSON_REF] }] } } },
    };
    const record = await created(c);
    expect(record.properties['Enc']).toBe('***');
    expect(record.attributes?.['Enc']).toBe('***');
    expect((await runCase(c)).leaks).toEqual([]);
  });

  it('an attribute echoing a public property beside a NoEcho leaf is not named NoEcho', async () => {
    const c: Case = { ...base, properties: structuredClone(OVER_MASK_SHAPES['noecho-word']!) };
    const record = await created(c);
    expect(record.noEchoLeaves).toEqual([['Piece']]);
    expect(record.attributes?.['Desc']).toBe('admin user, username lookup');
    // The leaf's own echo keeps its mask and its declaration.
    expect(record.attributes?.['Piece']).toBe('***');
    expect(record.noEchoAttributeNames).toEqual(['Piece']);
    const outcome = await runCase(c);
    expect(outcome.leaks).toEqual([]);
    expect(outcome.maskedPublic).toEqual([]);
    expect(outcome.redeploy!.creates + outcome.redeploy!.updates).toBe(0);
  });

  it('an attribute echoing a NoEcho value, or a property holding one, is still named and masked', async () => {
    const c: Case = {
      ...base,
      properties: {
        Conn: { 'Fn::Join': ['', ['user:', { Ref: 'Np' }]] },
        Note: { 'Fn::Sub': 'see ${Np} here' },
      },
    };
    const record = await created(c);
    expect(record.attributes?.['Conn']).toBe('***');
    expect(record.attributes?.['Note']).toBe('***');
    expect(record.noEchoAttributeNames).toEqual(['Conn', 'Note']);
    expect((await runCase(c)).leaks).toEqual([]);
  });
});
