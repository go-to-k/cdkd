/**
 * go-to-k/cdkd#7514 (recurrence of #5875) -- the class closure: every
 * registry type whose committed write-only snapshot holds a path named like a
 * delete option, or whose `@aws-cdk/aws-service-spec` documentation mentions a
 * delete or removal (go-to-k/cdkd#8241), has a verdict in
 * `WRITE_ONLY_DELETE_PARAMETERS`, so a third dropped delete parameter cannot
 * land unnoticed when the snapshot or the spec gains a type or property.
 */
import { createRequire } from 'node:module';
import { describe, it, expect } from 'vite-plus/test';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  WRITE_ONLY_DELETE_PARAMETERS,
  directDeleteForWriteOnlyParameter,
} from '../../../src/provisioning/cloud-control/write-only-delete-parameters.js';

/**
 * The last path segment's name, matched against the words a delete option is
 * spelled with. Broad on purpose: a false candidate costs one `not-on-delete`
 * row, a missed one is the bug this file exists for.
 */
const DELETE_OPTION_NAME =
  /Delet|Recursive|Force|Skip|Final|Retain|Retention|Bypass|Purge|Cascade|Remov|Terminat|Empty|Preserve|Destroy|Orphan|PendingWindow|Disassoc|Detach|Deregist|Revoke|Release|Unassign/;

/**
 * go-to-k/cdkd#8241: the property's own documentation in the spec, matched
 * against the verbs a delete option is described with. Catches a delete
 * parameter whose name says nothing (`AWS::FMS::Policy`-style flags), at the
 * cost of a `not-on-delete` row for each create / update property whose text
 * mentions deleting something.
 */
const DELETE_OPTION_DOC = /\b(?:delet|remov|terminat|destroy|deprovision|disassociat|detach|decommission)/i;

interface SpecProperty {
  readonly documentation?: string;
  readonly type: SpecType;
}
type SpecType =
  | { readonly type: 'array' | 'map'; readonly element: SpecType }
  | { readonly type: 'union'; readonly types: readonly SpecType[] }
  | { readonly type: 'ref'; readonly reference: { readonly $ref: string } }
  | { readonly type: string };
interface SpecDb {
  all(kind: 'resource'): ReadonlyArray<{
    readonly cloudFormationType: string;
    readonly properties: Record<string, SpecProperty>;
  }>;
  get(kind: 'typeDefinition', id: string): { readonly properties: Record<string, SpecProperty> };
}

const SPEC: SpecDb = (
  createRequire(import.meta.url)('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => SpecDb;
  }
).loadAwsServiceSpecSync();
const SPEC_PROPERTIES = new Map(SPEC.all('resource').map((r) => [r.cloudFormationType, r.properties]));

/** The struct members a property's type leads to (through arrays, maps and unions). */
function membersOf(type: SpecType): Record<string, SpecProperty> | undefined {
  if ('element' in type) return membersOf(type.element);
  if ('types' in type) {
    for (const member of type.types) {
      const found = membersOf(member);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if ('reference' in type) return SPEC.get('typeDefinition', type.reference.$ref).properties;
  return undefined;
}

/**
 * The spec documentation of a write-only path (`*` is an array or map item),
 * or `undefined` where the spec lacks the type or a segment: such a path has
 * only the name signal.
 */
function documentationOf(type: string, path: readonly string[]): string | undefined {
  let members = SPEC_PROPERTIES.get(type);
  let doc: string | undefined;
  for (const segment of path) {
    if (segment === '*') continue;
    const property = members?.[segment];
    if (property === undefined) return undefined;
    doc = property.documentation;
    members = membersOf(property.type);
  }
  return doc;
}

function candidates(): Set<string> {
  const out = new Set<string>();
  for (const [type, paths] of WRITE_ONLY_PATHS_SNAPSHOT) {
    for (const path of paths) {
      if (
        DELETE_OPTION_NAME.test(path[path.length - 1]!) ||
        DELETE_OPTION_DOC.test(documentationOf(type, path) ?? '')
      ) {
        out.add(`${type} ${path.join('/')}`);
      }
    }
  }
  return out;
}

const rowKeys = () => WRITE_ONLY_DELETE_PARAMETERS.map((row) => `${row.type} ${row.path}`);

describe('write-only delete parameters: one verdict per candidate (#7514)', () => {
  it('derives a non-trivial candidate set from the snapshot', () => {
    // A floor, so a regex or snapshot change that matches nothing cannot pass
    // as "every candidate has a row". The two measured instances are in it.
    const found = candidates();
    expect(found.size).toBeGreaterThanOrEqual(50);
    expect(found).toContain('AWS::Athena::WorkGroup RecursiveDeleteOption');
    expect(found).toContain('AWS::AppConfig::Environment DeletionProtectionCheck');
    // One the documentation signal alone reaches (#8241).
    expect(found).toContain('AWS::PaymentCryptography::Key ReplicationRegions');
  });

  it('every candidate has a row', () => {
    const rows = new Set(rowKeys());
    const missing = [...candidates()].filter((key) => !rows.has(key));
    expect(
      missing,
      'a write-only property named like a delete option has no verdict in ' +
        'WRITE_ONLY_DELETE_PARAMETERS (src/provisioning/cloud-control/write-only-delete-parameters.ts): ' +
        'decide whether the service delete reads it, and forward it or track it'
    ).toEqual([]);
  });

  it('every row is a current candidate, once', () => {
    const keys = rowKeys();
    expect(new Set(keys).size).toBe(keys.length);
    const found = candidates();
    expect(keys.filter((key) => !found.has(key))).toEqual([]);
  });

  it('a not-forwarded row names its tracking issue; every verdict carries its reason', () => {
    for (const row of WRITE_ONLY_DELETE_PARAMETERS) {
      const v = row.verdict;
      if (v.kind === 'not-forwarded') expect(v.issue, row.type).toBeGreaterThan(0);
      if (v.kind !== 'forwarded') expect(v.note.length, row.type).toBeGreaterThan(0);
    }
  });

  /**
   * Per forwarded row: records that declare the parameter (the direct delete
   * runs) and records that do not, or declare the service default (the Cloud
   * Control delete, no extra call). A new forwarded row must add its entry.
   */
  const FORWARDED_CASES: Record<
    string,
    { declared: Record<string, unknown>[]; undeclared: Record<string, unknown>[] }
  > = {
    'AWS::Athena::WorkGroup RecursiveDeleteOption': {
      declared: [{ RecursiveDeleteOption: true }, { RecursiveDeleteOption: 'true' }],
      undeclared: [
        { RecursiveDeleteOption: false },
        { RecursiveDeleteOption: 'false' },
        { RecursiveDeleteOption: '{{resolve:ssm:/p}}' },
      ],
    },
    // #7515: only `false` departs from AWS's default (delete them).
    'AWS::RDS::DBInstance DeleteAutomatedBackups': {
      declared: [{ DeleteAutomatedBackups: false }, { DeleteAutomatedBackups: 'false' }],
      undeclared: [{ DeleteAutomatedBackups: true }, { DeleteAutomatedBackups: 'true' }],
    },
    ...Object.fromEntries(
      [
        'AWS::ElastiCache::ServerlessCache',
        'AWS::MemoryDB::Cluster',
        'AWS::RedshiftServerless::Namespace',
      ].map((type) => [
        `${type} FinalSnapshotName`,
        {
          // A redacted name is declared: its direct delete refuses rather
          // than delete without the snapshot (#7515).
          declared: [
            { FinalSnapshotName: 'final-1' },
            { FinalSnapshotName: '***' },
            { FinalSnapshotName: '{{resolve:secretsmanager:s}}' },
          ],
          undeclared: [{ FinalSnapshotName: '' }, { FinalSnapshotName: ' ' }, { FinalSnapshotName: { Ref: 'P' } }],
        },
      ])
    ),
    // #7515's force / skip-in-use / pending-window rows.
    'AWS::CodeBuild::ReportGroup DeleteReports': {
      declared: [{ DeleteReports: true }, { DeleteReports: 'true' }],
      undeclared: [{ DeleteReports: false }, { DeleteReports: 'false' }],
    },
    'AWS::AppConfig::ConfigurationProfile DeletionProtectionCheck': {
      declared: [{ DeletionProtectionCheck: 'BYPASS' }, { DeletionProtectionCheck: 'APPLY' }],
      undeclared: [{ DeletionProtectionCheck: 'ACCOUNT_DEFAULT' }],
    },
    'AWS::KMS::ReplicaKey PendingWindowInDays': {
      declared: [{ PendingWindowInDays: 7 }, { PendingWindowInDays: '30' }],
      undeclared: [{ PendingWindowInDays: 6 }, { PendingWindowInDays: true }],
    },
    // #8640's rows: an 'sdk-coverage' exemption never moves a delete.
    'AWS::KMS::Key PendingWindowInDays': {
      declared: [{ PendingWindowInDays: 7 }, { PendingWindowInDays: '30' }],
      undeclared: [{ PendingWindowInDays: 6 }, { PendingWindowInDays: true }],
    },
    'AWS::ECR::Repository EmptyOnDelete': {
      declared: [{ EmptyOnDelete: true }, { EmptyOnDelete: 'true' }],
      undeclared: [{ EmptyOnDelete: false }, { EmptyOnDelete: 'false' }],
    },
    'AWS::NetworkFirewall::Firewall DeleteAssociatedNatGateways': {
      declared: [{ VpcEndpoint: { VpcId: 'vpc-1' }, DeleteAssociatedNatGateways: false }],
      undeclared: [
        { VpcEndpoint: { VpcId: 'vpc-1' }, DeleteAssociatedNatGateways: true },
        { DeleteAssociatedNatGateways: false },
      ],
    },
    'AWS::Location::APIKey ForceDelete': {
      declared: [{ ForceDelete: true }, { ForceDelete: 'true' }],
      undeclared: [{ ForceDelete: false }],
    },
    'AWS::EKS::Addon PreserveOnDelete': {
      declared: [{ PreserveOnDelete: true }, { PreserveOnDelete: 'true' }],
      undeclared: [{ PreserveOnDelete: false }],
    },
    'AWS::Bedrock::Agent SkipResourceInUseCheckOnDelete': {
      declared: [{ SkipResourceInUseCheckOnDelete: true }],
      undeclared: [{ SkipResourceInUseCheckOnDelete: false }],
    },
    // #7547's rows.
    'AWS::Bedrock::AutomatedReasoningPolicy ForceDelete': {
      declared: [{ ForceDelete: true }, { ForceDelete: 'true' }],
      undeclared: [{ ForceDelete: false }],
    },
    'AWS::WorkspacesInstances::VolumeAssociation DisassociateMode': {
      declared: [{ DisassociateMode: 'FORCE' }],
      undeclared: [{ DisassociateMode: 'NO_FORCE' }],
    },
    'AWS::ImageBuilder::Image DeletionSettings': {
      declared: [{ DeletionSettings: { ExecutionRole: 'arn:aws:iam::1:role/r' } }],
      undeclared: [{ DeletionSettings: {} }],
    },
    // #8241: reached by the documentation signal alone.
    'AWS::FSx::Volume OpenZFSConfiguration/Options': {
      declared: [{ OpenZFSConfiguration: { Options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'] } }],
      undeclared: [{ OpenZFSConfiguration: { Options: [] } }, { OpenZFSConfiguration: {} }],
    },
    // The period rides the name's delete and means nothing without it.
    'AWS::RedshiftServerless::Namespace FinalSnapshotRetentionPeriod': {
      declared: [{ FinalSnapshotName: 'final-1', FinalSnapshotRetentionPeriod: 7 }],
      undeclared: [{ FinalSnapshotRetentionPeriod: 7 }],
    },
  };

  it('only a forwarded row changes the delete, and only when the record declares it', () => {
    for (const row of WRITE_ONLY_DELETE_PARAMETERS) {
      const key = `${row.type} ${row.path}`;
      // Nothing declared: the ordinary Cloud Control delete, no extra call.
      expect(directDeleteForWriteOnlyParameter(row.type, undefined), key).toBeUndefined();
      expect(directDeleteForWriteOnlyParameter(row.type, {}), key).toBeUndefined();
      if (row.verdict.kind === 'forwarded') {
        const cases = FORWARDED_CASES[key];
        expect(cases, `${key}: add its FORWARDED_CASES entry`).toBeDefined();
        for (const record of cases!.declared) {
          expect(directDeleteForWriteOnlyParameter(row.type, record), key).toBe(
            row.verdict.forward
          );
        }
        for (const record of cases!.undeclared) {
          expect(directDeleteForWriteOnlyParameter(row.type, record), key).toBeUndefined();
        }
        continue;
      }
      if (row.path.includes('/')) continue;
      // A type with no forwarded row never leaves Cloud Control's delete.
      if (WRITE_ONLY_DELETE_PARAMETERS.some((r) => r.type === row.type && r.verdict.kind === 'forwarded')) {
        continue;
      }
      for (const value of [true, 'true', 'name']) {
        expect(directDeleteForWriteOnlyParameter(row.type, { [row.path]: value }), key).toBeUndefined();
      }
    }
  });

  it('a type outside the table never takes a direct delete', () => {
    expect(
      directDeleteForWriteOnlyParameter('AWS::SQS::Queue', { RecursiveDeleteOption: true })
    ).toBeUndefined();
  });
});
