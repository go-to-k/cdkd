/**
 * go-to-k/cdkd#8241: the "lost with its re-created parent" table
 * (`CHILD_STORED_IN_PARENT`, #4411 / #8229) held to a population read from
 * `@aws-cdk/aws-service-spec`, not to the children someone happened to probe.
 *
 * A child can be stored inside (or attached to) a parent only if it NAMES the
 * parent, so a CANDIDATE pair (child C, parent P) is one where a top-level
 * property of C names P: a `relationshipRefs` entry for P at any depth of its
 * value, or, within P's service (and P not C itself), a property spelled `<P>` / `<P>s` / `<P>Id` / `<P>Name` / `<P>Arn`
 * (and plurals), or P's one primary identifier.
 *
 * Every candidate carries a verdict: a table entry (`mayBeStoredIn`), a
 * {@link REVIEWED} reason, a mechanical verdict ({@link mechanicalVerdict}), or
 * a line of {@link BASELINE_FILE}, which only shrinks. Classifying one takes
 * the #8229 probe (delete the parent, re-create it at once under the same
 * name, read for the child); a documentation quote is not enough. A spec bump
 * that adds a candidate fails here until someone classifies it.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  childEntryProvenance,
  mayBeStoredIn,
} from '../../../src/deployment/child-of-recreated-parent.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/child-of-recreated-parent-unreviewed-baseline.txt';
const BASELINE_CEILING = 1934;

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
const RESOURCES: readonly SpecResource[] = SPEC.all('resource').filter((r) => !r.cloudFormationType.startsWith('AWS::Serverless::'));
const BY_TYPE = new Map(RESOURCES.map((r) => [r.cloudFormationType, r]));

/** Member names too common to say one type names another. */
const GENERIC = new Set(['Tags', 'Name', 'Description', 'Id', 'Arn', 'Type', 'Status', 'Region']);
const REFERENCE_SUFFIX = /^(Ids?|Names?|Arns?|ARNs?|Identifiers?)?$/;
const service = (type: string): string => type.split('::').slice(0, 2).join('::');
const shortName = (type: string): string => type.split('::')[2] ?? '';

/**
 * The types a top-level property names through a `relationshipRefs` entry at
 * any depth of its value (`ApiGateway::Method` `Integration.Uri` names a
 * function): the engine reads references anywhere in the value.
 */
function referencedTypes(prop: SpecProperty): Set<string> {
  const out = new Set<string>();
  const visit = (p: SpecProperty, seen: ReadonlySet<string>): void => {
    for (const ref of p.relationshipRefs ?? []) out.add(ref.cloudFormationType);
    const leaf = (t: SpecType): void => {
      if ('element' in t) leaf(t.element);
      else if ('types' in t) t.types.forEach(leaf);
      else if ('reference' in t && !seen.has(t.reference.$ref)) {
        const next = new Set([...seen, t.reference.$ref]);
        for (const member of Object.values(SPEC.get('typeDefinition', t.reference.$ref).properties)) {
          visit(member, next);
        }
      }
    };
    leaf(p.type);
  };
  visit(prop, new Set());
  return out;
}

/**
 * C's top-level properties that name P. A type naming its own type (an API
 * Gateway resource's `ParentId`, a read replica's `SourceDBInstanceIdentifier`)
 * counts through `relationshipRefs` only: its name spellings are its own.
 */
function linkProperties(child: SpecResource, parent: SpecResource): string[] {
  const p = parent.cloudFormationType;
  const s = shortName(p);
  const ids = parent.primaryIdentifier ?? [];
  const self = p === child.cloudFormationType;
  return Object.entries(child.properties)
    .filter(([key, prop]) => {
      if (referencedTypes(prop).has(p)) return true;
      if (self || service(p) !== service(child.cloudFormationType)) return false;
      return (
        (key.startsWith(s) && REFERENCE_SUFFIX.test(key.slice(s.length))) ||
        key === `${s}s` ||
        (ids.length === 1 && ids[0] === key && !GENERIC.has(key))
      );
    })
    .map(([key]) => key);
}

function deriveCandidates(): Set<string> {
  const byService = new Map<string, string[]>();
  for (const r of RESOURCES) {
    const list = byService.get(service(r.cloudFormationType)) ?? [];
    list.push(r.cloudFormationType);
    byService.set(service(r.cloudFormationType), list);
  }
  const out = new Set<string>();
  for (const child of RESOURCES) {
    const c = child.cloudFormationType;
    const parents = new Set(byService.get(service(c)) ?? []);
    for (const prop of Object.values(child.properties)) {
      for (const t of referencedTypes(prop)) parents.add(t);
    }
    for (const p of parents) {
      const parent = BY_TYPE.get(p);
      if (parent !== undefined && linkProperties(child, parent).length > 0) out.add(`${c} ${p}`);
    }
  }
  return out;
}

/**
 * A verdict read from the code, not reviewed by hand: cdkd refuses to create
 * the child or the parent (`isNonProvisionable`). Whether the parent keeps its
 * physical id across a re-create is NOT decided mechanically: an identity can
 * be deterministic without a name property (an account singleton, an ARN
 * derived from a URL, an EIP declaring its `Address`).
 */
function mechanicalVerdict(pair: string): string | undefined {
  const [child, parent] = pair.split(' ') as [string, string];
  if (isNonProvisionable(child) || isNonProvisionable(parent)) return 'not provisionable';
  return undefined;
}

/** Candidates decided by a measurement or an API reference, and NOT in the table. */
const REVIEWED: Readonly<Record<string, string>> = {
  'AWS::ConnectCampaignsV2::Campaign AWS::ConnectCampaignsV2::InstanceOnboarding':
    'measured (#8313): DeleteConnectInstanceConfig refused with InvalidStateException while an Initialized journey existed. The campaign and onboarding were both still readable.',
  'AWS::ConnectCampaignsV2::InstanceIntegration AWS::ConnectCampaignsV2::InstanceOnboarding':
    'measured (#8313): the Lambda integration and its invoke permission survive DeleteConnectInstanceConfig and re-onboarding under the same instance ID.',
  'AWS::CloudExtensions::ProfileEntry AWS::CloudExtensions::Profile':
    'measured (#8313): DeleteProfile drops entries, but creating the same name returns a new ProfileId. The create-only ProfileId on the entry changes, forcing replacement.',
  'AWS::RedshiftServerless::Workgroup AWS::RedshiftServerless::ExpressConfiguration':
    'an ordinary workgroup is independent of the service-managed express-default endpoint. Deleting ExpressConfiguration resets its settings only (Redshift Serverless Express guide).',
  'AWS::BackupExternal::ApplianceNode AWS::BackupExternal::Appliance':
    'an appliance ARN ends in a service-generated 36-character id (ApplianceId, read-only in the CFn schema), so a re-created appliance never keeps it; the create-only ApplianceArn changes, an ordinary replacement, so no same-id re-create exists to probe (#8865)',
  'AWS::BackupExternal::ResourceProvider AWS::BackupExternal::Appliance':
    'the re-created appliance gets a new service-generated ARN, so the create-only ApplianceArn changes, an ordinary replacement; DeleteAppliance leaves providers in SYNC_FAILED (AWS Backup guide, deleting an appliance); no same-id re-create exists to probe (#8865)',
  'AWS::CloudFormation::HookTypeConfig AWS::CloudFormation::TypePolicy':
    "TypeArn is a shared spelling only: the CFn schemas pin a hook config's to `type/hook/` and a type policy's to `type/resource/`, so a hook config never names a policy's type and is never stored in one; nothing to probe (#8865)",
  'AWS::DSQL::Stream AWS::DSQL::Cluster':
    'a cluster identifier is service-generated (CreateCluster takes none), so a re-created cluster never keeps it; the create-only ClusterIdentifier changes, an ordinary replacement. Measured (#8865): DeleteCluster also deletes its streams',
  'AWS::Lambda::Function AWS::Lambda::Layer':
    'measured (#8865): the function survives DeleteLayer and the layer re-created under the name, still invoking with its deleted version listed in Layers',
  'AWS::Lambda::EventInvokeConfig AWS::Lambda::Function':
    'measured (#8229): survives DeleteFunction and stays on the function re-created under the name',
  'AWS::Lambda::EventInvokeConfig AWS::Lambda::Version':
    "measured (#8229): a version's config survives DeleteFunction too",
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Function':
    'DeleteFunction does not delete it (Lambda API reference: "use DeleteEventSourceMapping")',
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Alias':
    'DeleteFunction does not delete it (Lambda API reference: "use DeleteEventSourceMapping")',
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Version':
    'DeleteFunction does not delete it (Lambda API reference: "use DeleteEventSourceMapping")',
  'AWS::Lambda::Url AWS::Lambda::Function':
    'deleted asynchronously with the function, and a function re-created at once may inherit the old URL, so a re-create can collide (child-of-recreated-parent.ts)',
};

function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

const CANDIDATES = deriveCandidates();
const inTable = (pair: string): boolean => {
  const [child, parent] = pair.split(' ') as [string, string];
  return mayBeStoredIn(child, parent);
};

describe('child-of-recreated-parent: one verdict per spec-derived candidate (#8241)', () => {
  it('derives a non-trivial population that holds every table entry', () => {
    expect(CANDIDATES.size).toBeGreaterThan(1000);
    const missed = childEntryProvenance().flatMap((entry) =>
      entry.parentTypes
        .map((parent) => `${entry.childType} ${parent}`)
        .filter((pair) => !CANDIDATES.has(pair))
    );
    expect(missed, 'a table pair the spec signal does not reach: widen linkProperties').toEqual([]);
  });

  it('every reviewed pair is a current candidate outside the table', () => {
    for (const pair of Object.keys(REVIEWED)) {
      expect(CANDIDATES.has(pair), pair).toBe(true);
      expect(inTable(pair), pair).toBe(false);
    }
  });

  it('every candidate has a verdict', () => {
    const baseline = new Set(readBaseline());
    const unclassified = [...CANDIDATES]
      .filter((pair) => !inTable(pair) && !Object.hasOwn(REVIEWED, pair))
      .filter((pair) => mechanicalVerdict(pair) === undefined)
      .filter((pair) => !baseline.has(pair))
      .sort();
    expect(
      unclassified,
      'a child naming a parent has no verdict: probe a same-name delete-then-re-create of the ' +
        'parent (#8229) and add a CHILD_STORED_IN_PARENT entry (src/deployment/' +
        `child-of-recreated-parent.ts) or a REVIEWED reason here (never a line of ${BASELINE_FILE})`
    ).toEqual([]);
  });
});

/**
 * Registry types the spec does not carry: no candidate can be derived for
 * them, so they are named here rather than dropped silently. A type the spec
 * gains leaves this list (its pairs then become candidates above); a registry
 * type new to the snapshot and missing from the spec is added here, in the
 * PR that refreshes the snapshot.
 */
const REGISTRY_TYPES_NOT_IN_SPEC: readonly string[] = [
  'AWS::Connect::AnalyticsDashboard',
  'AWS::Connect::AnalyticsWidget',
  'AWS::Connect::ContactFlowAlias',
  'AWS::CustomerProfiles::IntentDefinition',
  'AWS::IAM::WorkloadIdentityProvider',
  'AWS::IAM::WorkloadIdentityTemplate',
  'AWS::IoTManagedIntegrations::AccountAssociation',
  'AWS::IoTManagedIntegrations::CloudConnector',
  'AWS::IoTManagedIntegrations::CredentialLocker',
  'AWS::IoTManagedIntegrations::ManagedThing',
  'AWS::IoTManagedIntegrations::OtaTask',
  'AWS::IoTManagedIntegrations::ProvisioningProfile',
  'AWS::QuickSight::Account',
  'AWS::ResilienceHubV2::ScoringConfiguration',
  'AWS::ResilienceHubV2::TestTemplate',
];

describe('registry types outside the spec (#8241)', () => {
  it('are exactly the named list', () => {
    const absent = [...WRITE_ONLY_PATHS_SNAPSHOT.keys()]
      .filter((t) => !t.startsWith('AWS::Serverless::') && !BY_TYPE.has(t))
      .sort();
    expect(absent, 'update REGISTRY_TYPES_NOT_IN_SPEC').toEqual(REGISTRY_TYPES_NOT_IN_SPEC);
  });
});

describe(`${BASELINE_FILE} (#8241)`, () => {
  it('holds only unclassified current candidates, once each, and only shrinks', () => {
    const baseline = readBaseline();
    const stale = baseline.filter(
      (pair) =>
        !CANDIDATES.has(pair) ||
        inTable(pair) ||
        Object.hasOwn(REVIEWED, pair) ||
        mechanicalVerdict(pair) !== undefined
    );
    expect(stale, `remove the classified or vanished lines from ${BASELINE_FILE}`).toEqual([]);
    expect(new Set(baseline).size, `${BASELINE_FILE} lists an entry twice`).toBe(baseline.length);
    expect(baseline.length, 'lower BASELINE_CEILING with the baseline').toBe(BASELINE_CEILING);
  });
});
