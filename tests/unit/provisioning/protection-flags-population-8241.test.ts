/**
 * go-to-k/cdkd#8241: the deletion-protection tables — `PROTECTION_PROPERTY_BY_TYPE`
 * (`protection-flags.ts`, read by the destroy prompt and the stateful
 * replacement refusals) and the `--remove-protection` types
 * (`remove-protection-types.ts`: the SDK list plus the Cloud Control registry)
 * — held to a population read from the whole spec, not to the types someone
 * happened to know.
 *
 * A CANDIDATE is a property path (any depth) that may keep AWS from deleting
 * its resource:
 *
 * - in `@aws-cdk/aws-service-spec`, a member whose NAME says deletion or
 *   termination protection ({@link NAME}), or whose DOCUMENTATION says the
 *   resource is protected from, prevented from, or cannot be deleted,
 *   terminated or removed ({@link DOC});
 * - in the registry capture `tests/fixtures/cfn-registry-top-level-properties.json`,
 *   a top-level property matching {@link NAME}, and in
 *   `cfn-registry-closed-objects.json` a nested member matching it: the
 *   captures carry types and members the spec does not have yet.
 *
 * Every candidate carries a verdict: a table row (the type's locator reads the
 * path, and `--remove-protection` covers the type), a {@link REVIEWED} reason,
 * a mechanical verdict (not provisionable), or a line of {@link BASELINE_FILE},
 * which only shrinks. Taking a line out needs a live check: a Cloud Control
 * entry is added only once its flip is verified on AWS
 * (`cc-protection-properties.ts`). A spec bump (Dependabot) or a weekly schema
 * refresh that adds a candidate fails here until someone classifies it.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  PROTECTION_ACTIVE_PREDICATE_BY_TYPE,
  PROTECTION_PROPERTY_BY_TYPE,
} from '../../../src/provisioning/protection-flags.js';
import { removeProtectionTypes } from '../../../src/provisioning/remove-protection-types.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/protection-flag-unmeasured-baseline.txt';
const BASELINE_CEILING = 20;

/**
 * A member name that says deletion or termination protection, a protection
 * switch (`...ProtectionEnabled`, `...ProtectionStatus`), or a lock
 * (`LockConfiguration`, not `...BlockConfiguration`).
 */
const NAME =
  /(delet\w*|terminat\w*)protect|protect\w*(delet|terminat)|disableapitermination|protect\w*(enabled|status)$|(?<![Bb])lockconfiguration$/i;
/** Documentation saying the resource cannot be deleted while the member says so. */
const DOC =
  /\b(deletion|delete|termination|terminate|removal) protection\b|\bprotect\w*\s+(\w+\s+){0,4}(from|against)\s+(\w+\s+){0,3}(delet|terminat|remov)|\b(prevent|disallow|block|forbid)\w*\s+(\w+\s+){0,6}(from\s+)?(being\s+)?(delet|terminat|remov)|\b(cannot|can.t|can not)\s+(\w+\s+){0,4}(be\s+)?(delet|terminat|remov)/i;

interface SpecProperty {
  readonly documentation?: string;
  readonly type: SpecType;
}
type SpecType =
  | { readonly type: 'array' | 'map'; readonly element: SpecType }
  | { readonly type: 'union'; readonly types: readonly SpecType[] }
  | { readonly type: 'ref'; readonly reference: { readonly $ref: string } }
  | { readonly type: string };
interface SpecResource {
  readonly cloudFormationType: string;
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

function specCandidates(out: Set<string>): void {
  for (const resource of SPEC.all('resource')) {
    const type = resource.cloudFormationType;
    if (type.startsWith('AWS::Serverless::')) continue;
    const walk = (
      props: Record<string, SpecProperty>,
      path: readonly string[],
      seen: ReadonlySet<string>
    ): void => {
      for (const [key, prop] of Object.entries(props)) {
        const here = [...path, key];
        const doc = (prop.documentation ?? '').replace(/\s+/g, ' ');
        if (NAME.test(key) || DOC.test(doc)) out.add(`${type} ${here.join('.')}`);
        const leaf = (t: SpecType): void => {
          if ('element' in t) leaf(t.element);
          else if ('types' in t) t.types.forEach(leaf);
          else if ('reference' in t && !seen.has(t.reference.$ref)) {
            walk(
              SPEC.get('typeDefinition', t.reference.$ref).properties,
              here,
              new Set([...seen, t.reference.$ref])
            );
          }
        };
        leaf(prop.type);
      }
    };
    walk(resource.properties, [], new Set());
  }
}

function registryCandidates(out: Set<string>): void {
  const read = <T>(file: string): T =>
    JSON.parse(readFileSync(resolve(REPO, 'tests/fixtures', file), 'utf8')) as T;
  // Each top-level property is a one-segment path.
  const topLevel = read<{ types: Record<string, ReadonlyArray<readonly string[]>> }>(
    'cfn-registry-top-level-properties.json'
  ).types;
  for (const [type, paths] of Object.entries(topLevel)) {
    for (const path of paths) {
      if (NAME.test(path[path.length - 1] ?? '')) out.add(`${type} ${path.join('.')}`);
    }
  }
  // Each closed object's dotted path, with its member names.
  const closed = read<{ types: Record<string, Record<string, readonly string[]>> }>(
    'cfn-registry-closed-objects.json'
  ).types;
  for (const [type, objects] of Object.entries(closed)) {
    for (const [path, members] of Object.entries(objects)) {
      for (const member of members) if (NAME.test(member)) out.add(`${type} ${path}.${member}`);
    }
  }
}

const CANDIDATES: ReadonlySet<string> = (() => {
  const out = new Set<string>();
  specCandidates(out);
  registryCandidates(out);
  return out;
})();

/**
 * The path each function locator reads (`protection-flags.ts`): a function
 * names no path, so it is declared here and pinned to the table below.
 */
const FUNCTION_LOCATOR_PATHS: Readonly<Record<string, string>> = {
  'AWS::DynamoDB::GlobalTable': 'Replicas.DeletionProtectionEnabled',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'LoadBalancerAttributes.Key',
};

/** Table rows whose flag is no CloudFormation property, so no spec path names it. */
const ROWS_OUTSIDE_SPEC: Readonly<Record<string, string>> = {
  'AWS::Neptune::DBInstance DeletionProtection':
    "Neptune's API takes the flag on an instance, the CloudFormation schema does not; the provider flips whatever the live instance holds",
};

function rowPath(type: string): string {
  const locator = PROTECTION_PROPERTY_BY_TYPE[type]!;
  if (typeof locator === 'string') return locator;
  if (typeof locator === 'function') return FUNCTION_LOCATOR_PATHS[type] ?? '<undeclared>';
  return locator.join('.');
}

const covered = new Set(removeProtectionTypes());
const ROWS: ReadonlyMap<string, string> = new Map(
  Object.keys(PROTECTION_PROPERTY_BY_TYPE).map((type) => [type, rowPath(type)])
);

/** Members of a row's object value that its predicate reads (`protection-flags.ts`). */
const ROW_MEMBER_PATHS: Readonly<Record<string, readonly string[]>> = {
  'AWS::VerifiedPermissions::PolicyStore': ['DeletionProtection.Mode'],
};

/** A candidate a table row reads: the row's path, or a member its predicate reads. */
function isRow(candidate: string): boolean {
  const [type, path] = candidate.split(' ') as [string, string];
  const row = ROWS.get(type);
  return (
    row !== undefined &&
    covered.has(type) &&
    (path === row || (ROW_MEMBER_PATHS[type] ?? []).includes(path))
  );
}

const NOT_THIS_RESOURCE =
  'the documentation is about deleting something else, not this resource';
const RESERVED_TAGS = 'tags with the reserved aws: prefix cannot be deleted; not the resource';
const SCALE_IN = 'protects instances from scale-in, not the resource itself';
const MESSAGE_FILTER = "a country's message filtering, not the configuration's delete";

/** Candidates decided by reading the spec or a decision record, and NOT in the table. */
const REVIEWED: Readonly<Record<string, string>> = {
  'AWS::ACMPCA::CertificateAuthority ServiceAffiliation':
    'a create-only service affiliation, no flag a delete-time flip can clear; a multi-Region one refuses the delete while Region replicas made outside the stack exist, as CloudFormation does (#8792)',
  'AWS::AgentRegistry::Registry CustomMetadataSchemaConfiguration': NOT_THIS_RESOURCE,
  'AWS::AppConfig::ConfigurationProfile DeletionProtectionCheck':
    'a write-only per-call override of the ACCOUNT-level protection, never a recorded ON value; forwarded on delete by write-only-delete-parameters/force-deletes.ts (#5875)',
  'AWS::AppConfig::Environment DeletionProtectionCheck':
    'a write-only per-call override of the ACCOUNT-level protection; AppConfigEnvironmentProvider forwards it on DeleteEnvironment (#5875)',
  'AWS::Athena::SystemTables KmsKeyArn': NOT_THIS_RESOURCE,
  'AWS::AutoScaling::AutoScalingGroup NewInstancesProtectedFromScaleIn': SCALE_IN,
  // https://docs.aws.amazon.com/aws-backup/latest/devguide/vault-lock.html
  'AWS::Backup::BackupVault LockConfiguration':
    'protects recovery points. The backup fixture deletes the empty governance-locked vault (#8081).',
  'AWS::Backup::BackupVault LockConfiguration.ChangeableForDays':
    'selects compliance mode and the lock grace period. Even an immutable lock permits deletion of an empty vault.',
  'AWS::CleanRoomsML::TrainingDataset Tags': RESERVED_TAGS,
  'AWS::CloudFormation::GuardHook Options.InputParams.VersionId': NOT_THIS_RESOURCE,
  'AWS::CloudFormation::GuardHook RuleLocation.VersionId': NOT_THIS_RESOURCE,
  'AWS::CloudFormation::Stack EnableTerminationProtection':
    'cdkd deploys a nested stack itself, so no CloudFormation stack carries the flag (nested-stack-provider unhandledByDesign)',
  'AWS::CloudTrail::EventDataStore KmsKeyId': NOT_THIS_RESOURCE,
  'AWS::DataSync::LocationAzureBlob AgentArns': NOT_THIS_RESOURCE,
  'AWS::DataSync::LocationObjectStorage AgentArns': NOT_THIS_RESOURCE,
  'AWS::DirectoryService::MicrosoftAD CreateAlias': NOT_THIS_RESOURCE,
  'AWS::DirectoryService::SimpleAD CreateAlias': NOT_THIS_RESOURCE,
  'AWS::DynamoDB::GlobalTable Replicas.DisassociationProtectionEnabled':
    'protects a replica from becoming a standalone table. Cloud Control deleted both replicas with this on and deletion protection off (#8334).',
  'AWS::DynamoDB::GlobalTable Replicas':
    'the stack-region replica cannot be removed from the list; the table delete is the Replicas.DeletionProtectionEnabled row',
  'AWS::EC2::LaunchTemplate LaunchTemplateData.DisableApiTermination':
    'protects the instances launched from the template; the template itself deletes',
  'AWS::ECS::CapacityProvider AutoScalingGroupProvider.ManagedTerminationProtection': SCALE_IN,
  'AWS::ECS::CapacityProvider Tags': RESERVED_TAGS,
  'AWS::ECS::Cluster Tags': RESERVED_TAGS,
  'AWS::ECS::Service Tags': RESERVED_TAGS,
  'AWS::ECS::TaskDefinition Tags': RESERVED_TAGS,
  'AWS::ECS::TaskSet Tags': RESERVED_TAGS,
  'AWS::EKS::PodIdentityAssociation Tags': RESERVED_TAGS,
  'AWS::EMR::Cluster ScaleDownBehavior': SCALE_IN,
  'AWS::FSx::Volume OpenZFSConfiguration.OriginSnapshot.CopyStrategy': NOT_THIS_RESOURCE,
  'AWS::GameLift::Fleet NewGameSessionProtectionPolicy':
    'protects active game sessions from scale-down, not the fleet',
  'AWS::GameLift::GameServerGroup GameServerProtectionPolicy': SCALE_IN,
  'AWS::GlobalAccelerator::Accelerator Enabled':
    'traffic switch, on by default. DeleteAccelerator requires disabling traffic first, a teardown step like removing listeners (API_DeleteAccelerator).',
  'AWS::Invoicing::InvoiceUnit Description': NOT_THIS_RESOURCE,
  'AWS::Kendra::Index DocumentMetadataConfigurations': NOT_THIS_RESOURCE,
  'AWS::KMS::Key KeySpec': 'the text advises an UpdateReplacePolicy; nothing blocks the delete',
  'AWS::KMS::Key KeyUsage': 'the text advises an UpdateReplacePolicy; nothing blocks the delete',
  'AWS::KMS::Key MultiRegion': 'the text advises an UpdateReplacePolicy; nothing blocks the delete',
  'AWS::OpsWorks::Stack UseOpsworksSecurityGroups': NOT_THIS_RESOURCE,
  'AWS::ObservabilityAdmin::OrganizationCentralizationRule Rule.Destination.DestinationLogsConfiguration.LogGroupDeletionProtection':
    'applies to the log groups the rule creates in the destination, not to the rule',
  'AWS::Rbin::Rule LockConfiguration':
    'lifting a rule lock takes an unlock and a delay of days, which no delete-time flip can do',
  'AWS::RDS::DBClusterEndpoint ExcludedMembers': NOT_THIS_RESOURCE,
  'AWS::RDS::DBClusterEndpoint StaticMembers': NOT_THIS_RESOURCE,
  'AWS::RDS::DBInstance OptionGroupName': NOT_THIS_RESOURCE,
  'AWS::Route53Resolver::FirewallRuleGroup FirewallRules.FirewallRuleType.AutoAllowlist':
    NOT_THIS_RESOURCE,
  'AWS::S3::Bucket ObjectLockConfiguration': 'protects objects, not the bucket',
  'AWS::S3::Bucket VersioningConfiguration': 'protects objects, not the bucket',
  'AWS::SecretsManager::Secret Tags': RESERVED_TAGS,
  'AWS::SMSVOICE::PhoneNumber DeletionProtectionEnabled':
    'left unsupported by the maintainer: too niche a target (#1320)',
  'AWS::SMSVOICE::Pool DeletionProtectionEnabled':
    'left unsupported by the maintainer: too niche a target (#1320)',
  'AWS::SMSVOICE::SenderId DeletionProtectionEnabled':
    'needs per-country sender-ID registration, no verification path (#1320)',
  'AWS::SMSVOICE::ProtectConfiguration CountryRuleSet.MMS.ProtectStatus': MESSAGE_FILTER,
  'AWS::SMSVOICE::ProtectConfiguration CountryRuleSet.SMS.ProtectStatus': MESSAGE_FILTER,
  'AWS::SMSVOICE::ProtectConfiguration CountryRuleSet.VOICE.ProtectStatus': MESSAGE_FILTER,
  'AWS::StorageGateway::TapePool RetentionLockType': NOT_THIS_RESOURCE,
};

function mechanicalVerdict(candidate: string): string | undefined {
  const [type] = candidate.split(' ') as [string];
  return isNonProvisionable(type) ? 'not provisionable' : undefined;
}

function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

describe('deletion-protection tables: one verdict per spec-derived candidate (#8241)', () => {
  it('derives a non-trivial population that holds every table row', () => {
    // A literal floor, not read from the pool it guards.
    expect(CANDIDATES.size).toBeGreaterThanOrEqual(80);
    const missed = [...ROWS]
      .map(([type, path]) => `${type} ${path}`)
      .filter((row) => !CANDIDATES.has(row) && !Object.hasOwn(ROWS_OUTSIDE_SPEC, row));
    expect(missed, 'a table row the signal does not reach: widen NAME / DOC').toEqual([]);
  });

  it('every function locator declares the path it reads', () => {
    const functional = Object.keys(PROTECTION_PROPERTY_BY_TYPE).filter(
      (type) => typeof PROTECTION_PROPERTY_BY_TYPE[type] === 'function'
    );
    expect(functional.sort()).toEqual(Object.keys(FUNCTION_LOCATOR_PATHS).sort());
  });

  it('a row reads members only where its type has a predicate over an object value', () => {
    expect(Object.keys(ROW_MEMBER_PATHS).sort()).toEqual(
      Object.keys(PROTECTION_ACTIVE_PREDICATE_BY_TYPE).sort()
    );
  });

  it('the prompt table and --remove-protection cover the same types', () => {
    expect([...covered].sort()).toEqual(Object.keys(PROTECTION_PROPERTY_BY_TYPE).sort());
  });

  it('every reviewed or outside-spec entry is a current candidate outside the table', () => {
    for (const candidate of Object.keys(REVIEWED)) {
      expect(CANDIDATES.has(candidate), candidate).toBe(true);
      expect(isRow(candidate), candidate).toBe(false);
    }
    for (const row of Object.keys(ROWS_OUTSIDE_SPEC)) {
      expect(CANDIDATES.has(row), `${row} is a candidate now: drop it from ROWS_OUTSIDE_SPEC`).toBe(
        false
      );
      expect(ROWS.get(row.split(' ')[0]!), row).toBe(row.split(' ')[1]);
    }
  });

  it('every candidate has a verdict', () => {
    const baseline = new Set(readBaseline());
    const unclassified = [...CANDIDATES]
      .filter(
        (c) =>
          !isRow(c) &&
          !Object.hasOwn(REVIEWED, c) &&
          mechanicalVerdict(c) === undefined &&
          !baseline.has(c)
      )
      .sort();
    expect(
      unclassified,
      'a property that may keep AWS from deleting its resource has no verdict. Check on AWS whether ' +
        'the delete is refused and whether a flip clears it, then add a PROTECTION_PROPERTY_BY_TYPE row ' +
        'plus its --remove-protection support (an SDK provider flip, or a cc-protection-properties.ts ' +
        'entry verified on AWS), or a REVIEWED reason here. Never add it to ' +
        BASELINE_FILE
    ).toEqual([]);
  });

  it('the baseline only shrinks: no decided entry, no stale line, no duplicate, an exact ceiling', () => {
    const baseline = readBaseline();
    expect(
      baseline.filter((c) => isRow(c) || Object.hasOwn(REVIEWED, c) || mechanicalVerdict(c)),
      'a decided entry: drop its line'
    ).toEqual([]);
    expect(
      baseline.filter((c) => !CANDIDATES.has(c)),
      'no longer a candidate: drop its line'
    ).toEqual([]);
    expect(baseline.length).toBe(new Set(baseline).size);
    // The ratchet's ceiling: a literal, lowered when a line leaves.
    expect(baseline.length).toBe(BASELINE_CEILING);
  });
});
