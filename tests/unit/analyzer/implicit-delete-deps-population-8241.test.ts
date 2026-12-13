/**
 * go-to-k/cdkd#8241: the type-based delete-ordering table
 * (`IMPLICIT_DELETE_DEPENDENCIES`) held to a population read from
 * `@aws-cdk/aws-service-spec`, not to the pairs someone happened to hit.
 *
 * A dependent X can keep Y from being deleted only if it holds Y, so a
 * CANDIDATE pair (X, Y) — "X deleted before Y" — is one where a top-level
 * property of X names Y: a `relationshipRefs` entry for Y at any depth of its
 * value, or, within Y's service, a property spelled
 * `<Y>` / `<Y>s` / `<Y>Id` / `<Y>Name` / `<Y>Arn` (and plurals), or Y's one
 * primary identifier (X never Y: a type pair cannot order a type against
 * itself). Written as `Ref` / `Fn::GetAtt`, the reference is a
 * recorded dependency and already orders X first; written as a literal name or
 * ARN (an L1 construct's input prop read back as a string), only this table
 * orders it.
 *
 * Every candidate carries a verdict: a table edge, a reviewed reason
 * ({@link reviewedVerdict}), or a line of {@link BASELINE_FILE}, which only
 * shrinks. The inputs are the spec and code only, never a daily-refreshed
 * capture (a type's provisionability), so only a spec bump or a code change
 * moves the population. Classifying one takes a probe
 * (delete Y while X still holds it by a literal; does the refusal outlast the
 * dependent-release retry budget while X's own delete completes?) or an API
 * reference saying Y's delete does not refuse. A spec bump that adds a
 * candidate fails here until someone classifies it.
 *
 * A table edge outside the population (an association the service keeps that
 * neither template names, like a NAT gateway's address against the internet
 * gateway) is listed in {@link HIDDEN_ASSOCIATIONS} with its reason, so no
 * edge enters the table unreviewed.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import { IMPLICIT_DELETE_DEPENDENCIES } from '../../../src/analyzer/implicit-delete-deps.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/implicit-delete-deps-unreviewed-baseline.txt';
const BASELINE_CEILING = 1639;

interface SpecProperty {
  readonly relationshipRefs?: ReadonlyArray<{ readonly cloudFormationType: string }>;
  readonly type: SpecType;
}
type SpecType =
  | { readonly type: 'array' | 'map'; readonly element: SpecType }
  | { readonly type: 'union'; readonly types: readonly SpecType[] }
  | { readonly type: 'ref'; readonly reference: { readonly $ref: string } }
  | { readonly type: string };
interface SpecResource {
  readonly cloudFormationType: string;
  readonly primaryIdentifier?: readonly string[];
  readonly properties: Record<string, SpecProperty>;
}

const SPEC = (
  createRequire(import.meta.url)('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => {
      all(kind: 'resource'): readonly SpecResource[];
      get(kind: 'typeDefinition', id: string): { readonly properties: Record<string, SpecProperty> };
    };
  }
).loadAwsServiceSpecSync();
const RESOURCES: readonly SpecResource[] = SPEC.all('resource').filter(
  (r) => !r.cloudFormationType.startsWith('AWS::Serverless::')
);
const BY_TYPE = new Map(RESOURCES.map((r) => [r.cloudFormationType, r]));

/** Member names too common to say one type names another. */
const GENERIC = new Set(['Tags', 'Name', 'Description', 'Id', 'Arn', 'Type', 'Status', 'Region']);
const REFERENCE_SUFFIX = /^(Ids?|Names?|Arns?|ARNs?|Identifiers?)?$/;
const service = (type: string): string => type.split('::').slice(0, 2).join('::');
const shortName = (type: string): string => type.split('::')[2] ?? '';

/** The types a property names through `relationshipRefs` at any depth of its value. */
function referencedTypes(prop: SpecProperty): Set<string> {
  const out = new Set<string>();
  const visit = (p: SpecProperty, seen: ReadonlySet<string>): void => {
    for (const ref of p.relationshipRefs ?? []) out.add(ref.cloudFormationType);
    const leaf = (t: SpecType): void => {
      if ('element' in t) leaf(t.element);
      else if ('types' in t) t.types.forEach(leaf);
      else if ('reference' in t && !seen.has(t.reference.$ref)) {
        const next = new Set([...seen, t.reference.$ref]);
        for (const member of Object.values(
          SPEC.get('typeDefinition', t.reference.$ref).properties
        )) {
          visit(member, next);
        }
      }
    };
    leaf(p.type);
  };
  visit(prop, new Set());
  return out;
}

/** Whether a top-level property of `dependent` names `held`. */
function names(dependent: SpecResource, held: SpecResource): boolean {
  const y = held.cloudFormationType;
  const s = shortName(y);
  const ids = held.primaryIdentifier ?? [];
  return Object.entries(dependent.properties).some(([key, prop]) => {
    if (referencedTypes(prop).has(y)) return true;
    if (service(y) !== service(dependent.cloudFormationType)) return false;
    return (
      (key.startsWith(s) && REFERENCE_SUFFIX.test(key.slice(s.length))) ||
      key === `${s}s` ||
      (ids.length === 1 && ids[0] === key && !GENERIC.has(key))
    );
  });
}

/** Every `X Y` pair where X names Y, X not Y. */
function deriveCandidates(): Set<string> {
  const byService = new Map<string, string[]>();
  for (const r of RESOURCES) {
    const list = byService.get(service(r.cloudFormationType)) ?? [];
    list.push(r.cloudFormationType);
    byService.set(service(r.cloudFormationType), list);
  }
  const out = new Set<string>();
  for (const dependent of RESOURCES) {
    const x = dependent.cloudFormationType;
    const heldTypes = new Set(byService.get(service(x)) ?? []);
    for (const prop of Object.values(dependent.properties)) {
      for (const t of referencedTypes(prop)) heldTypes.add(t);
    }
    heldTypes.delete(x);
    for (const y of heldTypes) {
      const held = BY_TYPE.get(y);
      if (held !== undefined && names(dependent, held)) out.add(`${x} ${y}`);
    }
  }
  return out;
}

/**
 * Table edges no template names, each with the association that holds Y while
 * X exists. Keyed `X Y` (X deleted before Y).
 */
const HIDDEN_ASSOCIATIONS: Readonly<Record<string, string>> = {
  'AWS::EC2::NatGateway AWS::EC2::InternetGateway':
    "a public NAT gateway's Elastic IP is a mapped public address of the VPC; EC2 refuses the " +
    "gateway's detach and delete (`has some mapped public address(es)`) until the NAT gateway is gone",
  'AWS::EC2::NatGateway AWS::EC2::VPCGatewayAttachment':
    'the same mapped-address refusal: DetachInternetGateway is the call that trips it',
  'AWS::EC2::InternetGateway AWS::EC2::VPC':
    'DeleteVpc refuses while a gateway is attached; the attachment names both, and this edge ' +
    'keeps the order for a record that no longer carries the attachment',
  'AWS::Lambda::EventSourceMapping AWS::IAM::Role':
    "Lambda removes a VPC mapping's interfaces only while the role they were made under exists " +
    '(#7936); the mapping names the function, the function names the role',
};

/**
 * Held types whose delete refuses for no holder outside the listed
 * exceptions (each API reference): every candidate `X <type>` is classified
 * by it. An exception is a candidate that needs its own verdict.
 */
const HELD_DELETE_NEVER_REFUSED: Readonly<
  Record<string, { readonly reason: string; readonly except: readonly string[] }>
> = {
  'AWS::IAM::Role': {
    reason:
      'IAM DeleteRole refuses (DeleteConflict) only for attached managed policies, inline ' +
      'policies and instance profiles; a resource that merely uses the role does not hold it',
    except: [
      'AWS::IAM::InstanceProfile',
      'AWS::IAM::ManagedPolicy',
      'AWS::IAM::Policy',
      'AWS::IAM::RolePolicy',
    ],
  },
  'AWS::SNS::Topic': {
    reason: 'SNS DeleteTopic deletes the topic and its subscriptions; no holder refuses it',
    except: [],
  },
  'AWS::SQS::Queue': {
    reason: "SQS DeleteQueue deletes a queue regardless of its contents or of who sends to it",
    except: [],
  },
  'AWS::KMS::Key': {
    reason:
      'KMS ScheduleKeyDeletion only schedules; a key in use, or a multi-Region primary with ' +
      'replicas (PendingReplicaDeletion), is accepted',
    except: [],
  },
};

/**
 * Held types whose identifier the service assigns at create (a random id), and
 * no dependent property takes a name of: no template in the stack can spell
 * it, so a dependent names it only through `Ref` / `Fn::GetAtt`, which the
 * record keeps as a dependency that orders the dependent first. A table edge
 * onto one is a redundant copy of that order (kept for a record written
 * without the dependency). A type whose dependents may take its NAME (a
 * security group's `GroupName` in an instance's `SecurityGroups`, a launch
 * template's name, a hosted zone's name) is not one.
 */
const HELD_IDENTITY_GENERATED: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::RestApi',
  'AWS::ApiGatewayV2::Api',
  'AWS::CloudFront::CachePolicy',
  'AWS::CloudFront::KeyGroup',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudFront::OriginRequestPolicy',
  'AWS::CloudFront::PublicKey',
  'AWS::CloudFront::ResponseHeadersPolicy',
  'AWS::Cognito::UserPool',
  'AWS::EC2::Instance',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::NetworkInterface',
  'AWS::EC2::RouteTable',
  'AWS::EC2::Subnet',
  'AWS::EC2::TransitGateway',
  'AWS::EC2::VPC',
]);

/** Candidates decided by a measurement or an API reference, and NOT table edges. */
const REVIEWED: Readonly<Record<string, string>> = {
  'AWS::IAM::ManagedPolicy AWS::IAM::Role':
    "cdkd's role delete detaches every managed policy before DeleteRole " +
    '(src/provisioning/providers/iam-role/delete.ts step 1), as the CloudFormation handler does',
  'AWS::IAM::Policy AWS::IAM::Role':
    "cdkd's role delete deletes every inline policy before DeleteRole (iam-role/delete.ts step 2)",
  'AWS::IAM::RolePolicy AWS::IAM::Role':
    "cdkd's role delete deletes every inline policy before DeleteRole (iam-role/delete.ts step 2)",
  'AWS::IAM::InstanceProfile AWS::IAM::Role':
    'CloudFormation parity: its role handler holds no RemoveRoleFromInstanceProfile and refuses ' +
    'too; a Ref orders the profile first, and iam-role/delete.ts step 3 says why cdkd leaves it',
};

/** The reviewed reason for `pair`, from {@link REVIEWED} or a held-type rule. */
function reviewedVerdict(pair: string): string | undefined {
  if (Object.hasOwn(REVIEWED, pair)) return REVIEWED[pair];
  const [x, y] = pair.split(' ') as [string, string];
  const rule = Object.hasOwn(HELD_DELETE_NEVER_REFUSED, y) ? HELD_DELETE_NEVER_REFUSED[y] : undefined;
  if (rule !== undefined && !rule.except.includes(x)) return rule.reason;
  return HELD_IDENTITY_GENERATED.has(y)
    ? `${y} has a service-assigned id: only a Ref / Fn::GetAtt (a recorded dependency) names it`
    : undefined;
}

function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

const CANDIDATES = deriveCandidates();
const TABLE_PAIRS: readonly string[] = Object.entries(IMPLICIT_DELETE_DEPENDENCIES).flatMap(
  ([after, firsts]) => firsts.map((first) => `${first} ${after}`)
);
const inTable = (pair: string): boolean => TABLE_PAIRS.includes(pair);

describe('implicit-delete-deps: one verdict per spec-derived candidate (#8241)', () => {
  it('derives a non-trivial population', () => {
    expect(CANDIDATES.size).toBeGreaterThan(1000);
  });

  it('every table edge is a candidate or a reviewed hidden association, never both', () => {
    const unexplained = TABLE_PAIRS.filter(
      (pair) => !CANDIDATES.has(pair) && !Object.hasOwn(HIDDEN_ASSOCIATIONS, pair)
    );
    expect(
      unexplained,
      'a table edge the spec does not show as a reference: name the association that holds ' +
        'the later type in HIDDEN_ASSOCIATIONS, or widen names()'
    ).toEqual([]);
    for (const pair of Object.keys(HIDDEN_ASSOCIATIONS)) {
      expect(inTable(pair), `${pair} left the table: drop it from HIDDEN_ASSOCIATIONS`).toBe(true);
      expect(CANDIDATES.has(pair), `${pair} is now a candidate: drop it from HIDDEN_ASSOCIATIONS`).toBe(
        false
      );
    }
  });

  it('every reviewed pair is a current candidate outside the table', () => {
    for (const pair of Object.keys(REVIEWED)) {
      expect(CANDIDATES.has(pair), pair).toBe(true);
      expect(inTable(pair), pair).toBe(false);
    }
    for (const [held, rule] of Object.entries(HELD_DELETE_NEVER_REFUSED)) {
      expect(BY_TYPE.has(held), held).toBe(true);
      for (const x of rule.except) {
        expect(CANDIDATES.has(`${x} ${held}`), `stale exception ${x} ${held}`).toBe(true);
      }
      const ruled = [...CANDIDATES].filter((pair) => pair.endsWith(` ${held}`));
      expect(ruled.filter(inTable), `a table edge onto ${held} contradicts its rule`).toEqual([]);
    }
    for (const held of HELD_IDENTITY_GENERATED) expect(BY_TYPE.has(held), held).toBe(true);
  });

  it('every candidate has a verdict', () => {
    const baseline = new Set(readBaseline());
    const unclassified = [...CANDIDATES]
      .filter((pair) => !inTable(pair) && reviewedVerdict(pair) === undefined)
      .filter((pair) => !baseline.has(pair))
      .sort();
    expect(
      unclassified,
      'a type naming another has no delete-order verdict: probe whether the held type\'s delete ' +
        'refuses while the dependent holds it by a literal, then add an IMPLICIT_DELETE_DEPENDENCIES ' +
        `edge (src/analyzer/implicit-delete-deps.ts) or a REVIEWED reason here (never a line of ${BASELINE_FILE})`
    ).toEqual([]);
  });
});

describe(`${BASELINE_FILE} (#8241)`, () => {
  it('holds only unclassified current candidates, once each, and only shrinks', () => {
    const baseline = readBaseline();
    const stale = baseline.filter(
      (pair) =>
        !CANDIDATES.has(pair) ||
        inTable(pair) ||
        reviewedVerdict(pair) !== undefined
    );
    expect(stale, `remove the classified or vanished lines from ${BASELINE_FILE}`).toEqual([]);
    expect(new Set(baseline).size, `${BASELINE_FILE} lists an entry twice`).toBe(baseline.length);
    expect(baseline.length, 'lower BASELINE_CEILING with the baseline').toBe(BASELINE_CEILING);
  });
});
