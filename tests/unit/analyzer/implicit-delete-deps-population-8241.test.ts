/**
 * The baseline only shrinks. Fix a naming pair with a per-resource edge kind, never a type pair,
 * which can contradict the recorded graph.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  IMPLICIT_DELETE_DEPENDENCIES,
  IMPLICIT_DELETE_EDGE_KINDS,
} from '../../../src/analyzer/implicit-delete-deps.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/implicit-delete-deps-unreviewed-baseline.txt';
const BASELINE_CEILING = 2368;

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

const GENERIC = new Set(['Tags', 'Name', 'Description', 'Id', 'Arn', 'Type', 'Status', 'Region']);
const REFERENCE_SUFFIX = /^(Ids?|Names?|Arns?|ARNs?|Identifiers?)?$/;
const service = (type: string): string => type.split('::').slice(0, 2).join('::');
const shortName = (type: string): string => type.split('::')[2] ?? '';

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

function memberNames(key: string, prop: SpecProperty): Set<string> {
  const out = new Set<string>([key]);
  const leaf = (t: SpecType, seen: ReadonlySet<string>): void => {
    if ('element' in t) leaf(t.element, seen);
    else if ('types' in t) t.types.forEach((u) => leaf(u, seen));
    else if ('reference' in t && !seen.has(t.reference.$ref)) {
      const next = new Set([...seen, t.reference.$ref]);
      for (const [name, member] of Object.entries(
        SPEC.get('typeDefinition', t.reference.$ref).properties
      )) {
        out.add(name);
        leaf(member.type, next);
      }
    }
  };
  leaf(prop.type, new Set());
  return out;
}

function names(dependent: SpecResource, held: SpecResource): boolean {
  const y = held.cloudFormationType;
  const s = shortName(y);
  const ids = held.primaryIdentifier ?? [];
  const spells = (key: string): boolean =>
    (key.startsWith(s) && REFERENCE_SUFFIX.test(key.slice(s.length))) ||
    key === `${s}s` ||
    (ids.length === 1 && ids[0] === key && !GENERIC.has(key));
  return Object.entries(dependent.properties).some(([key, prop]) => {
    if (referencedTypes(prop).has(y)) return true;
    if (service(y) !== service(dependent.cloudFormationType)) return false;
    return [...memberNames(key, prop)].some(spells);
  });
}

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

/** Keyed `X Y`: X is deleted before Y. */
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

/** List a pair only if its edge kind orders EVERY way X can name Y. */
const EDGE_KIND_COVERED: Readonly<Record<string, string>> = {
  'AWS::ConnectCampaignsV2::Campaign AWS::ConnectCampaignsV2::InstanceOnboarding': 'connect-campaigns',
  'AWS::ConnectCampaignsV2::InstanceIntegration AWS::ConnectCampaignsV2::InstanceOnboarding': 'connect-campaigns',
  'AWS::Lambda::Function AWS::EC2::SecurityGroup': 'lambda-vpc-eni',
  'AWS::Lambda::Function AWS::EC2::Subnet': 'lambda-vpc-eni',
  'AWS::EC2::NatGateway AWS::EC2::EIP': 'nat-held-address',
};

/**
 * A reason must cover both delete directions; no blanket rule per held type (ids can be pasted,
 * holder cleanup may need the held resource).
 */
const REVIEWED: Readonly<Record<string, string>> = {
  'AWS::CloudExtensions::ProfileEntry AWS::CloudExtensions::Profile':
    'measured (#8313): DeleteProfile succeeds with an entry present. Deleting the entry afterwards returns ResourceNotFoundException, an idempotent delete.',
  'AWS::BackupExternal::ApplianceNode AWS::BackupExternal::Appliance':
    'not measured (needs appliance software on EC2 or VMware). DeleteAppliance is how a whole appliance goes, refused only while a software update or a node delete is in progress, and the guide removes the node instances after it; for a node of a gone appliance DeleteNode documents ResourceNotFoundException (AWS Backup guide and API reference). The node is deleted first, as it names the appliance, and its Cloud Control delete returns only once the node is gone (the handler contract), so no node delete is in progress when DeleteAppliance runs (#8865).',
  'AWS::BackupExternal::ResourceProvider AWS::BackupExternal::Appliance':
    'not measured (needs appliance software). DeleteAppliance does not refuse over registered providers: they turn SYNC_FAILED and can then be deleted (AWS Backup guide, deleting an appliance) (#8865).',
  'AWS::CloudFormation::HookTypeConfig AWS::CloudFormation::TypePolicy':
    "TypeArn is a shared spelling only: the CFn schemas pin a hook config's to `type/hook/` and a type policy's to `type/resource/`, so neither names the other (#8865).",
  'AWS::CustomerProfiles::IntentDefinition AWS::CustomerProfiles::Domain':
    'measured (#9671): DeleteDomain succeeds with an intent definition present and deletes it. DeleteIntentDefinition afterwards returns ResourceNotFoundException, an idempotent delete.',
  'AWS::SES::MailManagerRuleSet AWS::SES::ConfigurationSet':
    'measured (#9671): DeleteConfigurationSet succeeds while a Reply action names the set, and the rule set keeps the name. The rule set then deletes with the configuration set gone.',
  'AWS::DSQL::Stream AWS::DSQL::Cluster':
    'measured (#8865): DeleteCluster succeeds with an ACTIVE stream and deletes it. DeleteStream afterwards returns ResourceNotFoundException.',
  'AWS::Lambda::Function AWS::Lambda::Layer':
    'measured (#8865): DeleteLayer succeeds while a function uses its version, and the function still invokes. DeleteFunction needs no layer.',
  'AWS::Lambda::LayerVersion AWS::Lambda::Layer':
    'measured (#8865): DeleteLayer succeeds with a version present and deletes it. DeleteLayerVersion afterwards succeeds, an idempotent delete.',
  'AWS::ObservabilityAdmin::Connector AWS::ObservabilityAdmin::TelemetryEnrichment':
    "Scope is a shared spelling only: a connector's nested Scope selects Azure resources, the enrichment's is the account (`ACCOUNT`), and neither delete handler calls the other's API (CFn schemas) (#8865).",
  'AWS::RedshiftServerless::Workgroup AWS::RedshiftServerless::ExpressConfiguration':
    'WorkgroupName is a shared spelling only. Deleting ExpressConfiguration resets express-default, independent of ordinary workgroup deletion (Redshift Serverless Express guide).',
};

function reviewedVerdict(pair: string): string | undefined {
  if (Object.hasOwn(REVIEWED, pair)) return REVIEWED[pair];
  if (Object.hasOwn(EDGE_KIND_COVERED, pair)) return `edge kind ${EDGE_KIND_COVERED[pair]}`;
  return undefined;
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
    for (const pair of [...Object.keys(REVIEWED), ...Object.keys(EDGE_KIND_COVERED)]) {
      expect(CANDIDATES.has(pair), pair).toBe(true);
      expect(inTable(pair), pair).toBe(false);
    }
    const kinds = new Set(IMPLICIT_DELETE_EDGE_KINDS.map((kind) => kind.name));
    for (const [pair, kind] of Object.entries(EDGE_KIND_COVERED)) {
      expect(kinds.has(kind), `${pair}: no edge kind ${kind}`).toBe(true);
    }
  });

  it('every candidate has a verdict', () => {
    const baseline = new Set(readBaseline());
    const unclassified = [...CANDIDATES]
      .filter((pair) => !inTable(pair) && reviewedVerdict(pair) === undefined)
      .filter((pair) => !baseline.has(pair))
      .sort();
    expect(
      unclassified,
      'a type naming another has no delete-order verdict: probe both directions (the header), then ' +
        'add a per-resource edge kind to IMPLICIT_DELETE_EDGE_KINDS (src/analyzer/' +
        'implicit-delete-deps.ts; never a type pair, #7888) and an EDGE_KIND_COVERED row, or a ' +
        `REVIEWED reason here (never a line of ${BASELINE_FILE})`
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
