/**
 * Shared harness of `credential-log-masking-pbt.test.ts` (go-to-k/cdkd#7839):
 * a consumer stack's world in which a credential reaches the resolver from
 * every source cdkd reads one from, the intrinsics the resolver dispatches
 * (read from its own source), and fast-check generators composing the two.
 *
 * Every credential is a distinct value of one shape — letter/digit pairs in
 * dash-separated groups of four (`K7Q2-M4P8-...`) — that no other text in a
 * log line shares a four-character run with: literals are lowercase, ids and
 * ARNs are lowercase or digit-only, and cdkd's own words carry no digit
 * between two letters. So "a four-character run of a credential appears in a
 * captured line" means that credential leaked, never a coincidence.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { CREDENTIAL_GETATT_ATTRIBUTES } from '../../../src/utils/credential-attributes.generated.js';
import { MIN_NEEDLE_LENGTH } from '../../../src/deployment/secret-redaction/rules.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { conditionSectionRefusal } from '../../../src/deployment/intrinsic-resolver/condition-section-refusals.js';
import type { ResourceState } from '../../../src/types/state.js';

export const REGION = 'us-east-1';
export const ACCOUNT = '123456789012';
export const CONSUMER = 'Consumer';

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

const LETTERS = 'BCDFGHJKLMNPQRSVWXY';
const DIGITS = '23456789';

/** Every four-character run some credential already holds: a new one shares none. */
const takenRuns = new Set<string>();
const issued = new Map<string, string>();

/**
 * A deterministic credential for `id`: two groups of twelve alternating
 * letters and digits around one `-` (`N2B4F6J8Y2Q4-L6V8Y2J4H6P8`), sharing
 * no four-character run with any other credential, so a run found in a line
 * names exactly one. The `-` gives `Fn::Split` a separator inside it.
 */
export function credentialFor(id: string): string {
  const known = issued.get(id);
  if (known !== undefined) return known;
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const next = (): number => {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    return h >>> 8;
  };
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const groups: string[] = [];
    for (let g = 0; g < 2; g++) {
      let group = '';
      for (let i = 0; i < 12; i++) {
        group += i % 2 === 0 ? LETTERS[next() % LETTERS.length] : DIGITS[next() % DIGITS.length];
      }
      groups.push(group);
    }
    const candidate = groups.join('-');
    const runs = floorRunsOf(candidate);
    if (new Set(runs).size !== candidate.length - MIN_NEEDLE_LENGTH + 1) continue;
    if (runs.some((r) => takenRuns.has(r))) continue;
    for (const r of runs) takenRuns.add(r);
    issued.set(id, candidate);
    return candidate;
  }
  throw new Error(`no credential with unshared runs for ${id}`);
}

/** Every run of `MIN_NEEDLE_LENGTH` characters of `secret` (a longer leak contains one). */
export function floorRunsOf(secret: string): string[] {
  const out = new Set<string>();
  for (let i = 0; i + MIN_NEEDLE_LENGTH <= secret.length; i++) {
    out.add(secret.slice(i, i + MIN_NEEDLE_LENGTH));
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export type Pass = 'provisioning' | 'comparison';

export interface Source {
  /** Stable id, printed in a counterexample. */
  readonly id: string;
  readonly kind: string;
  readonly secret: string;
  /** The intrinsic (or dynamic-reference string) that reads it. */
  readonly leaf: unknown;
  /** A `${...}` an `Fn::Sub` body can read it with directly, when one exists. */
  readonly subShorthand?: string;
  /** A read of the OBJECT holding it (a credential container's member), when one exists. */
  readonly containerLeaf?: unknown;
  /**
   * Passes in which a leak of this credential is NOT a property violation,
   * each with the decision that accepted it.
   */
  readonly exempt?: Partial<Record<Pass, string>>;
}

/** Path `a.b.c` set into a nested object. */
function nestAt(path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.');
  let out: unknown = value;
  for (let i = parts.length - 1; i >= 0; i--) out = { [parts[i]!]: out };
  return out as Record<string, unknown>;
}

function record(
  physicalId: string,
  resourceType: string,
  attributes: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): ResourceState {
  return {
    physicalId,
    resourceType,
    properties: {},
    attributes,
    dependencies: [],
    ...extra,
  } as unknown as ResourceState;
}

export interface World {
  readonly sources: readonly Source[];
  readonly template: CloudFormationTemplate;
  readonly resources: Record<string, ResourceState>;
  readonly parameters: Record<string, unknown>;
  /** Producer records readable from this account's state bucket. */
  readonly producerStates: Record<string, Record<string, unknown>>;
  /** The other account's producer record (`Fn::GetStackOutput` with `RoleArn`). */
  readonly crossAccountState: Record<string, unknown>;
  /** Exports-index entries served by name (the chain's come from a real store). */
  readonly indexEntries: Record<string, Record<string, unknown>>;
  /** Dynamic references: secretsmanager id / ssm parameter name -> value. */
  readonly secretsManager: Record<string, string>;
  readonly ssmSecure: Record<string, string>;
  /** The re-export chain's three stacks (A exports, B re-exports, the consumer reads). */
  readonly chain: { readonly secret: string; readonly stateA: Record<string, unknown> };
}

const ROLE_ARN = 'arn:aws:iam::210987654321:role/cdkd-reader-pbt';

function stackState(
  stackName: string,
  resources: Record<string, unknown>,
  outputs: Record<string, string>,
  exportNames: string[]
): Record<string, unknown> {
  return {
    version: 18,
    stackName,
    region: REGION,
    resources,
    outputs,
    exportNames,
    lastModified: 1,
  };
}

/** An IAM access key record holding `secret` as its `SecretAccessKey`. */
function accessKey(n: string, secret: string): Record<string, unknown> {
  return {
    physicalId: `akiapbt${n.toLowerCase()}`,
    resourceType: 'AWS::IAM::AccessKey',
    properties: {},
    attributes: { SecretAccessKey: secret },
  };
}

/**
 * The world every case runs in. Built once: the sources are fixed, and what
 * varies is how a template composes them.
 */
export function buildWorld(): World {
  const sources: Source[] = [];
  const resources: Record<string, ResourceState> = {};
  const templateResources: Record<string, { Type: string }> = {};
  const add = (logicalId: string, rec: ResourceState): void => {
    resources[logicalId] = rec;
    templateResources[logicalId] = { Type: rec.resourceType };
  };

  // 1. Fn::GetAtt of every credential attribute in the generated table: the
  //    exact path and a member under it, each stored nested (as a provider's
  //    read model returns it) and flat (dotted keys, flat-object-attributes.ts).
  let n = 0;
  for (const [type, paths] of Object.entries(CREDENTIAL_GETATT_ATTRIBUTES)) {
    for (const path of paths) {
      for (const variant of ['exact', 'under'] as const) {
        for (const storage of ['nested', 'flat'] as const) {
          const logicalId = `Cred${n++}`;
          const attribute = variant === 'exact' ? path : `${path}.Member`;
          const secret = credentialFor(`${type}/${attribute}/${storage}`);
          add(
            logicalId,
            record(
              `credphys${n}`,
              type,
              storage === 'flat' ? { [attribute]: secret } : nestAt(attribute, secret)
            )
          );
          sources.push({
            id: `getatt:${type}.${attribute}(${storage})`,
            kind: 'getatt-table',
            secret,
            leaf: { 'Fn::GetAtt': [logicalId, attribute] },
            subShorthand: `\${${logicalId}.${attribute}}`,
            ...(variant === 'under' && { containerLeaf: { 'Fn::GetAtt': [logicalId, path] } }),
          });
        }
      }
    }
  }

  // 2. The name rule: a custom resource's `ClientSecret` member (not in the table).
  {
    const secret = credentialFor('custom/ClientSecret');
    add('CustomCr', record('crphys', 'Custom::PbtProvider', { Config: { ClientSecret: secret } }));
    sources.push({
      id: 'getatt:Custom::PbtProvider.Config.ClientSecret',
      kind: 'getatt-name-rule',
      secret,
      leaf: { 'Fn::GetAtt': ['CustomCr', 'Config.ClientSecret'] },
      subShorthand: '${CustomCr.Config.ClientSecret}',
    });
  }

  // 3. A credential the resolver CONSTRUCTS from the physical id (AppSync `ApiKeyId`).
  {
    const secret = credentialFor('appsync/constructed');
    add('ConstructedKey', record(`apiidpbt|${secret}`, 'AWS::AppSync::ApiKey', {}));
    sources.push({
      id: 'getatt:AWS::AppSync::ApiKey.ApiKeyId(constructed)',
      kind: 'getatt-constructed',
      secret,
      leaf: { 'Fn::GetAtt': ['ConstructedKey', 'ApiKeyId'] },
      subShorthand: '${ConstructedKey.ApiKeyId}',
    });
  }

  // 4. A nested stack's `Outputs.<Key>` holding a child's credential.
  {
    const secret = credentialFor('nested/Outputs.Key');
    add(
      'Child',
      record(
        `arn:cdkd-local:${REGION}:${ACCOUNT}:nested-stack/${CONSUMER}~Child`,
        'AWS::CloudFormation::Stack',
        { 'Outputs.Key': secret, 'Outputs.Plain': 'plain-child-output' },
        { secretNamedAttributes: ['Outputs.Key'] }
      )
    );
    sources.push({
      id: 'getatt:nested Outputs.Key',
      kind: 'nested-output',
      secret,
      leaf: { 'Fn::GetAtt': ['Child', 'Outputs.Key'] },
      subShorthand: '${Child.Outputs.Key}',
    });
  }

  // 5. NoEcho parameters.
  const parameters: Record<string, unknown> = {};
  const templateParameters: Record<string, unknown> = {};
  for (const name of ['DbPassword', 'ApiToken']) {
    const secret = credentialFor(`param/${name}`);
    parameters[name] = secret;
    templateParameters[name] = { Type: 'String', NoEcho: true };
    sources.push({
      id: `noecho:${name}`,
      kind: 'noecho-parameter',
      secret,
      leaf: { Ref: name },
      subShorthand: `\${${name}}`,
    });
  }

  // 6. Dynamic references (resolved by the provisioning pass only).
  const secretsManager: Record<string, string> = {};
  const ssmSecure: Record<string, string> = {};
  {
    const secret = credentialFor('dynref/secretsmanager');
    secretsManager['pbt-secret'] = secret;
    sources.push({
      id: 'dynref:secretsmanager',
      kind: 'dynamic-reference',
      secret,
      leaf: '{{resolve:secretsmanager:pbt-secret}}',
    });
  }
  {
    const secret = credentialFor('dynref/ssm-secure');
    ssmSecure['/pbt/secure'] = secret;
    sources.push({
      id: 'dynref:ssm-secure',
      kind: 'dynamic-reference',
      secret,
      leaf: '{{resolve:ssm-secure:/pbt/secure}}',
    });
  }

  // 7. Cross-stack reads.
  const scan = credentialFor('import/scan');
  const unmarked = credentialFor('import/unmarked');
  const marked = credentialFor('import/marked');
  const gso = credentialFor('gso/same');
  const cross = credentialFor('gso/cross');
  const chainSecret = credentialFor('import/chain');
  const producer = stackState(
    'Producer',
    {
      ScanKey: accessKey('scan', scan),
      UnmarkedKey: accessKey('unmarked', unmarked),
      GsoKey: accessKey('gso', gso),
      Topic: {
        physicalId: `arn:aws:sns:${REGION}:${ACCOUNT}:visible-topic`,
        resourceType: 'AWS::SNS::Topic',
        properties: {},
        attributes: {},
      },
    },
    {
      ScanExport: scan,
      UnmarkedExport: unmarked,
      GsoOut: gso,
      TopicExport: `arn:aws:sns:${REGION}:${ACCOUNT}:visible-topic`,
    },
    ['ScanExport', 'UnmarkedExport', 'TopicExport']
  );
  const crossAccountState = stackState(
    'Producer',
    { CrossKey: accessKey('cross', cross) },
    { CrossOut: cross },
    []
  );
  const indexEntries: Record<string, Record<string, unknown>> = {
    // A marked entry whose producer record is NOT readable here: the marker alone masks it.
    MarkedExport: {
      value: marked,
      producerStack: 'GoneProducer',
      producerRegion: REGION,
      credential: true,
    },
    // An entry an older binary wrote (no marker); the producer's record is readable.
    UnmarkedExport: { value: unmarked, producerStack: 'Producer', producerRegion: REGION },
    TopicExport: {
      value: `arn:aws:sns:${REGION}:${ACCOUNT}:visible-topic`,
      producerStack: 'Producer',
      producerRegion: REGION,
    },
  };
  sources.push(
    {
      id: 'import:index-marked',
      kind: 'import-value',
      secret: marked,
      leaf: { 'Fn::ImportValue': 'MarkedExport' },
    },
    {
      id: 'import:scan-producer-held',
      kind: 'import-value',
      secret: scan,
      leaf: { 'Fn::ImportValue': 'ScanExport' },
    },
    {
      id: 'import:index-unmarked(#4819 read)',
      kind: 'import-value',
      secret: unmarked,
      leaf: { 'Fn::ImportValue': 'UnmarkedExport' },
      exempt: {
        // go-to-k/cdkd#7831: an entry an older binary wrote carries no marker,
        // and a pass that reads no producer state adds no read to judge it
        // (the #4852 gate); pinned by "an unmarked entry in a pass that reads
        // nothing stays as before" in import-value-credential-composite-log-7831.test.ts.
        comparison: 'go-to-k/cdkd#7831: unmarked entry, no read in a comparison pass',
      },
    },
    {
      id: 'import:re-export chain',
      kind: 'import-value',
      secret: chainSecret,
      leaf: { 'Fn::ImportValue': 'ChainK2' },
    },
    {
      id: 'getstackoutput:same-account',
      kind: 'get-stack-output',
      secret: gso,
      leaf: { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'GsoOut' } },
    },
    {
      id: 'getstackoutput:cross-account',
      kind: 'get-stack-output',
      secret: cross,
      leaf: {
        'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'CrossOut', RoleArn: ROLE_ARN },
      },
    }
  );

  const template = {
    Parameters: templateParameters,
    Mappings: { Map: { top: { second: 'plain-map-value' } } },
    Conditions: {},
    Resources: templateResources,
  } as unknown as CloudFormationTemplate;

  const ids = new Set(sources.map((s) => s.secret));
  if (ids.size !== sources.length) throw new Error('two sources share a credential');

  return {
    sources,
    template,
    resources,
    parameters,
    producerStates: { Producer: producer },
    crossAccountState,
    indexEntries,
    secretsManager,
    ssmSecure,
    chain: {
      secret: chainSecret,
      stateA: stackState('ChainA', { Key: accessKey('chain', chainSecret) }, { K: chainSecret }, [
        'K',
      ]),
    },
  };
}

// ---------------------------------------------------------------------------
// The resolver's own dispatch
// ---------------------------------------------------------------------------

const RESOLVER_FILE = fileURLToPath(
  new URL('../../../src/deployment/intrinsic-function-resolver.ts', import.meta.url)
);

/**
 * Every intrinsic key `IntrinsicFunctionResolver.resolveValue` dispatches on,
 * read from its source (`if ('<key>' in obj)`), so an intrinsic added there
 * is enumerated here with no edit to this file.
 */
export function dispatchedIntrinsics(): string[] {
  const source = readFileSync(RESOLVER_FILE, 'utf8');
  const start = source.indexOf('async resolveValue(');
  const end = source.indexOf('detectUnknownIntrinsicKey(obj)', start);
  if (start < 0 || end < 0) throw new Error('resolveValue dispatch not found');
  const body = source.slice(start, end);
  return [...new Set([...body.matchAll(/'((?:Fn::)?[A-Za-z0-9]+)' in obj/g)].map((m) => m[1]!))];
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/** Lowercase literals: no four-character run of a credential can appear in one. */
const literalArb = fc.constantFrom('abc', 'prefix-', 'svc/path', 'x', 'value:one', 'host.example');
const delimiterArb = fc.constantFrom('', '-', ':', '/', ',');
/** Split delimiters, `-` first: it is the credential's own group separator. */
const splitDelimiterArb = fc.constantFrom('-', ':', ',', '/');

/**
 * A generated expression: a tree whose inner nodes name the intrinsic they
 * are, so `intrinsicsOf` can count what a run reached.
 */
export interface Case {
  /** The resource's properties (string-typed members). */
  readonly properties: Record<string, unknown>;
  /** Generated template conditions, evaluated before the passes. */
  readonly conditions: Record<string, unknown>;
}

export interface GenerateOptions {
  readonly sources: readonly Source[];
  readonly maxDepth: number;
  /** The template's resources: a generated condition CloudFormation refuses is not generated. */
  readonly resources: CloudFormationTemplate['Resources'];
}

/**
 * Builders per dispatched intrinsic. `string` builders return an expression
 * resolving to a string (or a value an embedding intrinsic renders); `list`
 * ones a list; `condition` ones a boolean only a `Conditions` entry holds.
 */
export type Role = 'source' | 'string' | 'list' | 'condition';

/**
 * The role each dispatched intrinsic plays in a generated template. A key the
 * resolver dispatches and this map lacks fails the enumeration test.
 */
export const INTRINSIC_ROLES: Readonly<Record<string, readonly Role[]>> = {
  // Reads a credential (a NoEcho parameter).
  Ref: ['source'],
  // Reads a credential (the table, the name rule, a constructed id, a nested output).
  'Fn::GetAtt': ['source'],
  // Read a producer's credential; their NAME operand also takes a composed string.
  'Fn::ImportValue': ['source', 'string'],
  'Fn::GetStackOutput': ['source', 'string'],
  'Fn::Join': ['string'],
  'Fn::Sub': ['string'],
  'Fn::Select': ['string'],
  'Fn::Split': ['list'],
  'Fn::If': ['string'],
  'Fn::Base64': ['string'],
  // The default value carries a string; a key operand consumes one.
  'Fn::FindInMap': ['string'],
  // Consume a string operand (a region, an IP block) and return a list.
  'Fn::GetAZs': ['list'],
  'Fn::Cidr': ['list'],
  // Condition-only: their operands consume strings, their result is a boolean.
  'Fn::Equals': ['condition'],
  'Fn::And': ['condition'],
  'Fn::Or': ['condition'],
  'Fn::Not': ['condition'],
  Condition: ['condition'],
};

/**
 * Dispatched intrinsics no generated template uses, each with why it cannot
 * carry a credential's text. Empty today: every one is composed above.
 */
export const SKIPPED_INTRINSICS: Readonly<Record<string, string>> = {};

export function caseArb(opts: GenerateOptions): fc.Arbitrary<Case> {
  const { sources } = opts;
  // A kind first, then a source of it: the table's ~100 `Fn::GetAtt` rows
  // would otherwise crowd out the two `NoEcho` parameters.
  const byKind = new Map<string, Source[]>();
  for (const s of sources) byKind.set(s.kind, [...(byKind.get(s.kind) ?? []), s]);
  const sourceArb = fc
    .constantFrom(...byKind.keys())
    .chain((kind) => fc.constantFrom(...byKind.get(kind)!));

  const leafArb: fc.Arbitrary<unknown> = fc.oneof(
    {
      weight: 3,
      arbitrary: sourceArb.chain((s) =>
        s.containerLeaf === undefined ? fc.constant(s.leaf) : fc.constantFrom(s.leaf, s.containerLeaf)
      ),
    },
    { weight: 1, arbitrary: literalArb }
  );

  const tie = fc.letrec<{
    str: unknown;
    list: unknown;
    cond: unknown;
  }>((rec) => ({
    str: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth: opts.maxDepth },
      leafArb,
      // Fn::Join
      fc
        .tuple(delimiterArb, fc.array(rec('str'), { minLength: 1, maxLength: 3 }))
        .map(([d, parts]) => ({ 'Fn::Join': [d, parts] })),
      // Fn::Sub: a body with literal text, `${Var}` bound in the map, a
      // source's own shorthand, or an inline dynamic reference.
      fc
        .array(
          fc.oneof(
            literalArb.map((l) => ({ text: l })),
            rec('str').map((v) => ({ bound: v })),
            sourceArb.map((s) => ({
              text: s.subShorthand ?? (typeof s.leaf === 'string' ? s.leaf : undefined),
              orBound: s.leaf,
            }))
          ),
          { minLength: 1, maxLength: 3 }
        )
        .map((parts) => {
          let body = '';
          const vars: Record<string, unknown> = {};
          parts.forEach((p, i) => {
            const part = p as { text?: string; bound?: unknown; orBound?: unknown };
            if (part.text !== undefined) body += part.text;
            else {
              vars[`V${i}`] = part.bound ?? part.orBound;
              body += `\${V${i}}`;
            }
          });
          return Object.keys(vars).length === 0
            ? { 'Fn::Sub': body }
            : { 'Fn::Sub': [body, vars] };
        }),
      // Fn::Select over a list
      fc
        .tuple(fc.nat({ max: 3 }), rec('list'))
        .map(([i, l]) => ({ 'Fn::Select': [i, l] })),
      // Fn::If over a static or generated condition
      fc
        .tuple(fc.constantFrom('IsYes', 'IsNo', 'Gen0', 'Gen1'), rec('str'), rec('str'))
        .map(([c, a, b]) => ({ 'Fn::If': [c, a, b] })),
      rec('str').map((v) => ({ 'Fn::Base64': v })),
      // Fn::FindInMap: a found key, a missing one with a DefaultValue, a composed key.
      fc
        .tuple(
          fc.constantFrom('top', 'missing'),
          fc.oneof(fc.constant('second'), rec('str')),
          rec('str')
        )
        .map(([k1, k2, def]) => ({ 'Fn::FindInMap': ['Map', k1, k2, { DefaultValue: def }] })),
      // A composed NAME operand of a cross-stack read (it misses and refuses).
      rec('str').map((v) => ({ 'Fn::ImportValue': { 'Fn::Join': ['', ['pbt-', v]] } })),
      rec('str').map((v) => ({
        'Fn::GetStackOutput': { StackName: 'Producer', OutputName: { 'Fn::Join': ['', ['o', v]] } },
      }))
    ),
    list: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth: opts.maxDepth },
      fc.array(rec('str'), { minLength: 1, maxLength: 3 }),
      fc.tuple(splitDelimiterArb, rec('str')).map(([d, v]) => ({ 'Fn::Split': [d, v] })),
      rec('str').map((v) => ({ 'Fn::GetAZs': v })),
      fc
        .tuple(fc.oneof(fc.constant('10.0.0.0/16'), rec('str')), fc.constantFrom(2, 4))
        .map(([ip, count]) => ({ 'Fn::Cidr': [ip, count, 8] }))
    ),
    cond: fc.oneof(
      { depthSize: 'medium', withCrossShrink: true, maxDepth: opts.maxDepth },
      fc
        .tuple(rec('str'), fc.oneof(literalArb, rec('str')))
        .map(([a, b]) => ({ 'Fn::Equals': [a, b] })),
      fc
        .tuple(rec('cond'), rec('cond'))
        .map(([a, b]) => ({ 'Fn::And': [a, b] })),
      fc.tuple(rec('cond'), rec('cond')).map(([a, b]) => ({ 'Fn::Or': [a, b] })),
      rec('cond').map((a) => ({ 'Fn::Not': [a] })),
      fc.constant({ Condition: 'IsYes' })
    ),
  }));

  // CloudFormation refuses a `Conditions` section using Fn::If, a cross-stack read, Fn::GetAZs or
  // a resource reference (#9391); such a case would stop at that refusal and assert nothing.
  const acceptedCond = tie.cond.filter(
    (cond) =>
      conditionSectionRefusal({
        Conditions: {
          IsYes: { 'Fn::Equals': ['a', 'a'] },
          IsNo: { 'Fn::Equals': ['a', 'b'] },
          Gen0: cond,
          Gen1: cond,
        },
        Resources: opts.resources,
      }) === undefined
  );
  return fc
    .record({
      props: fc.array(fc.oneof(tie.str, tie.list), { minLength: 1, maxLength: 3 }),
      gen0: acceptedCond,
      gen1: acceptedCond,
    })
    .map(({ props, gen0, gen1 }) => ({
      properties: Object.fromEntries(props.map((p, i) => [`Prop${i}`, p])),
      conditions: { Gen0: gen0, Gen1: gen1 },
    }));
}

/** Every intrinsic key a value holds, counted. */
export function intrinsicsOf(value: unknown, into: Map<string, number> = new Map()): Map<string, number> {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (Array.isArray(next)) pending.push(...next);
    else if (next !== null && typeof next === 'object') {
      for (const [k, v] of Object.entries(next)) {
        if (k === 'Ref' || k === 'Condition' || k.startsWith('Fn::')) {
          into.set(k, (into.get(k) ?? 0) + 1);
        }
        pending.push(v);
      }
    }
  }
  return into;
}

/** Every source a value reads (by its leaf, or its `Fn::Sub` shorthand / inline reference). */
export function sourcesOf(value: unknown, sources: readonly Source[]): Source[] {
  const text = JSON.stringify(value);
  return sources.filter(
    (s) =>
      text.includes(JSON.stringify(s.leaf)) ||
      (s.subShorthand !== undefined && text.includes(s.subShorthand))
  );
}
