/**
 * go-to-k/cdkd#8172: every Cloud Control type whose delete handler may read
 * the previous resource model (a delete that removes nothing, one that
 * detaches or writes beside its removal, or one sending several removals;
 * classified from the delete handler's declared IAM actions in the committed
 * schema capture, every verb through a reviewed table, go-to-k/cdkd#8241) has
 * a verdict:
 *
 * - a `MODEL_DEPENDENT_DELETES` row: measured to need the model, deleted with
 *   CloudFormation's calls (or a `MODEL_DEPENDENT_SDK_DELETES` one, whose
 *   Cloud Control delete goes to its SDK provider, go-to-k/cdkd#8541);
 * - an `IDENTIFIER_ONLY_DELETES` entry: measured to delete from the
 *   identifier alone;
 * - or a line of `scripts/cc-model-dependent-delete-unreviewed-baseline.txt`,
 *   a ratchet that only shrinks.
 *
 * A type new to the capture fails until decided; a baseline line naming a
 * decided type, or one the population no longer holds, fails as stale.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  actionRole,
  deleteShape,
  modelDependentDeletePopulation,
  parseBaseline,
  unclassifiedVerbs,
} from '../../../scripts/cc-model-dependent-delete-population.ts';
import { MODEL_DEPENDENT_DELETES } from '../../../src/provisioning/cloud-control/model-dependent-deletes.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';
import { MODEL_DEPENDENT_SDK_DELETES } from '../../../src/provisioning/cloud-control/global-table-mrsc-delete.js';

const root = resolve(__dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

/** Measured to delete from the identifier alone, each with its evidence. */
const IDENTIFIER_ONLY_DELETES: Readonly<Record<string, string>> = {
  'AWS::CloudFormation::TypeActivation':
    'measured 2026-12-12 (CloudTrail, us-east-1): a bare DeleteResource by the type ARN made the ' +
    'handler send DescribeType(HOOK, the name derived from the ARN) then DeactivateType(arn), the ' +
    'calls CloudFormation sends; afterwards DescribeType by name answers TypeNotFoundException ' +
    '(by ARN it keeps answering the type as DEPRECATED); a CloudFormation stack delete sent the same DeactivateType(arn). No integ covers it: ' +
    'cc-model-dependent-deletes activates its hook out of band until go-to-k/cdkd#8179 is fixed',
  // go-to-k/cdkd#8541's sweep of the types that remove copies in other regions on delete.
  'AWS::SecretsManager::Secret':
    'measured 2026-12-17 (CloudTrail, us-east-1): with a us-east-2 replica, a bare DeleteResource ' +
    'made the handler send RemoveRegionsFromReplication(us-east-2) then DeleteSecret(' +
    'ForceDeleteWithoutRecovery), the calls a stack delete sent; neither left the secret or its replica',
  'AWS::Cassandra::Keyspace':
    'measured 2026-12-17 (CloudTrail, us-east-1): a MULTI_REGION keyspace (us-east-1 / us-east-2) ' +
    'took one DropKeyspace from a bare DeleteResource, as from a stack delete; neither left it in ' +
    'either region',
  'AWS::EFS::FileSystem':
    'measured 2026-12-17 (CloudTrail, us-east-1): with a us-east-2 replication destination, a bare ' +
    'DeleteResource made the handler send DeleteReplicationConfiguration then, once it was gone, ' +
    'DeleteFileSystem, the calls a stack delete sent; both left the destination file system',
  'AWS::DocDB::DBCluster':
    'measured 2026-12-17 (CloudTrail, us-east-1, #8543): a bare DeleteResource by the cluster ' +
    'identifier sent DeleteDBCluster(identifier, SkipFinalSnapshot true) and nothing else; a ' +
    'CloudFormation stack delete (DeletionPolicy Delete) sent the same call. Both clusters had ' +
    'no member instance',
  // #8602: CloudTrail recorded no WorkloadIdentity call (other IAM calls of the same minutes were
  // there), so these rest on the outcome.
  'AWS::IAM::WorkloadIdentityTemplate':
    'measured 2026-12-18 (us-east-1, #8602): a template associated with its provider at create took a ' +
    'bare DeleteResource by its ARN to SUCCESS and read back NotFound after; a CloudFormation stack ' +
    'delete of the same pair left nothing either',
  'AWS::IAM::WorkloadIdentityProvider':
    'CONDITIONAL. Measured 2026-12-18 (us-east-1, #8602) only for a provider WITHOUT outbound ' +
    'signers: an ACCOUNT-scope NONE-scheme provider took a bare DeleteResource by its ARN to ' +
    'SUCCESS and read back NotFound after, as from a stack delete. A provider WITH outbound signers ' +
    'is unmeasured (it needs an ACM Private CA): that it deletes from the identifier alone is ' +
    'inferred only from its delete handler listing the signers itself ' +
    '(ListWorkloadIdentityProviderOutboundSigners), not observed',
  'AWS::ResilienceHubV2::ScoringConfiguration':
    'measured 2026-12-22 (CloudTrail, us-east-1, #8891) for Scope ACCOUNT: a bare DeleteResource by ' +
    'the account id made the handler send PutScoringConfiguration(status DISABLED, scope ACCOUNT), ' +
    'the call a CloudFormation stack delete sent; neither left a configuration. An ORG_STANDARD ' +
    'configuration is unmeasured (it applies to every account of an Organization)',
};

const capture = read('tests/fixtures/cfn-delete-handler-actions.json');
// A type with no Cloud Control handlers, or whose handlers refuse every request
// (hasNoCloudControlHandlers): routing never
// picks Cloud Control for it, and Cloud Control refuses its operations, so it has no handler
// behavior to measure.
const population = new Map(
  [...modelDependentDeletePopulation(capture)].filter(([t]) => !hasNoCloudControlHandlers(t))
);
const baseline = parseBaseline(read('scripts/cc-model-dependent-delete-unreviewed-baseline.txt'));
// go-to-k/cdkd#8541: a model-dependent delete the SDK provider takes over.
const rows = new Set([...MODEL_DEPENDENT_DELETES.keys(), ...MODEL_DEPENDENT_SDK_DELETES.keys()]);
const reviewed = new Set(Object.keys(IDENTIFIER_ONLY_DELETES));

describe('model-dependent delete population (#8172)', () => {
  it('the capture is the full schema bundle, and the population is not vacuous', () => {
    // Literal floors, not read from the pool they guard: a capture or a
    // classifier that silently shrank would otherwise pass every check below.
    expect(Object.keys(JSON.parse(capture).deleteActions).length).toBeGreaterThanOrEqual(1800);
    expect(population.size).toBeGreaterThanOrEqual(460);
    expect([...population.values()].filter((s) => s === 'no-removal').length).toBeGreaterThanOrEqual(
      120
    );
    expect([...population.values()].filter((s) => s === 'write-first').length).toBeGreaterThanOrEqual(
      50
    );
    expect([...population.values()].filter((s) => s === 'detach-first').length).toBeGreaterThanOrEqual(
      60
    );
    expect(
      [...population.values()].filter((s) => s === 'multi-removal').length
    ).toBeGreaterThanOrEqual(140);
  });

  it('every verb of the capture has a reviewed role (#8241: the regex is no longer the filter)', () => {
    expect(
      unclassifiedVerbs(capture),
      'add each verb to VERB_ROLES in scripts/cc-model-dependent-delete-population.ts with the role ' +
        'its actions play in a delete; an unlisted verb counts as a write meanwhile'
    ).toEqual([]);
  });

  it('flags both measured types, each by its own shape', () => {
    expect(population.get('AWS::CloudFormation::HookTypeConfig')).toBe('no-removal');
    expect(population.get('AWS::IAM::VirtualMFADevice')).toBe('detach-first');
  });

  it('every type of the population has a verdict', () => {
    const inBaseline = new Set(baseline);
    const undecided = [...population.keys()].filter(
      (t) => !rows.has(t) && !reviewed.has(t) && !inBaseline.has(t)
    );
    expect(
      undecided,
      'measure each (bare Cloud Control delete vs CloudFormation delete) and add a MODEL_DEPENDENT_DELETES ' +
        'row or an IDENTIFIER_ONLY_DELETES entry; never add it to the baseline'
    ).toEqual([]);
  });

  it('the baseline only shrinks: no decided type, no type outside the population, no duplicate', () => {
    expect(baseline.filter((t) => rows.has(t) || reviewed.has(t))).toEqual([]);
    expect(baseline.filter((t) => !population.has(t))).toEqual([]);
    expect(baseline.length).toBe(new Set(baseline).size);
    // The ratchet's ceiling: a literal, lowered when a line leaves.
    expect(baseline.length).toBe(488);
  });

  it('every row and reviewed entry names a type of the population (the classifier sees it)', () => {
    expect([...rows, ...reviewed].filter((t) => !population.has(t))).toEqual([]);
    expect([...rows].filter((t) => reviewed.has(t))).toEqual([]);
  });
});

describe('deleteShape (#8172)', () => {
  it.each([
    [['cloudformation:SetTypeConfiguration'], 'no-removal'],
    [[], 'no-removal'],
    [['acm:GetAccountConfiguration', 'acm:PutAccountConfiguration'], 'no-removal'],
    [['geo:DisassociateTrackerConsumer'], 'no-removal'],
    [['securityhub:BatchDisableStandards'], 'no-removal'],
    [['batch:UpdateJobQueue', 'batch:DeleteJobQueue'], 'write-first'],
    [['iam:PutRolePolicy', 'cognito-idp:DeleteGroup'], 'write-first'],
    [['route53:ChangeCidrCollection', 'route53:DeleteCidrCollection'], 'write-first'],
    [['securitylake:*', 'securitylake:DeleteDataLake'], 'write-first'],
    [['kms:CreateGrant', 'kms:RetireGrant', 'x:DeleteThing'], undefined],
    [['iam:DeactivateMFADevice', 'iam:DeleteVirtualMFADevice'], 'detach-first'],
    [['sagemaker:StopNotebookInstance', 'sagemaker:DeleteNotebookInstance'], 'detach-first'],
    [['guardduty:DisassociateMembers', 'guardduty:DeleteMembers'], 'detach-first'],
    [['sqs:DeleteQueue', 'sqs:GetQueueAttributes'], undefined],
    [['codestar-notifications:deleteNotificationRule'], undefined],
    [['cognito-idp:AdminDeleteUser'], undefined],
    [['kms:ScheduleKeyDeletion', 'kms:DescribeKey'], undefined],
    [['ssm:ResetServiceSetting'], undefined],
    // #8241: verbs the former removal / detach / write regexes misread or never listed
    [['s3:DissociateAccessGrantsIdentityCenter', 's3:DeleteAccessGrantsInstance'], 'detach-first'],
    [['iot:DeprecateThingType', 'iot:DeleteThingType'], 'write-first'],
    [['rds:CreateDBSnapshot', 'rds:DeleteDBInstance'], 'write-first'],
    [['rds:PromoteReadReplica', 'rds:DeleteDBInstance'], 'write-first'],
    [['x:FrobnicateThing', 'x:DeleteThing'], 'write-first'],
    [['iam:RemoveRoleFromInstanceProfile', 'iam:DeleteInstanceProfile'], 'multi-removal'],
    [['iam:DeleteGroupPolicy', 'iam:DeleteRolePolicy'], 'multi-removal'],
    [['kms:RevokeGrant', 'firehose:DeleteDeliveryStream'], 'detach-first'],
    [['mpa:StartActiveApprovalTeamDeletion'], undefined],
    [['ec2:DeleteTags', 'ec2:CreateTags', 'x:DeleteThing', 'x:UntagResource'], undefined],
    [['s3:DeleteStorageLensConfigurationTagging', 's3:DeleteStorageLensConfiguration'], undefined],
    [['iam:CreateServiceLinkedRole', 'iam:DeleteServiceLinkedRole', 'x:DeleteThing'], undefined],
    [['iam:DeleteServiceLinkedRole', 'iam:GetServiceLinkedRoleDeletionStatus'], undefined],
    [['ec2:DeleteTags', 'ec2:DisassociateIpamResourceDiscovery'], 'no-removal'],
    // Two services' same-named removals are two removals (review of #8241).
    [['sso:DeleteApplication', 'cloudwatch:DeleteApplication'], 'multi-removal'],
    // A malformed action reads as a write, never as its verb.
    [['svc:GetItem:bad', 'x:DeleteThing'], 'write-first'],
  ] as const)('%j -> %s', (actions, shape) => {
    expect(deleteShape(actions)).toBe(shape);
  });

  it('an unknown verb is a write, never outside the population', () => {
    expect(actionRole('FrobnicateThing')).toBe('write');
    expect(actionRole('DELETE')).toBe('removal');
    expect(actionRole('AdminDeleteUser')).toBe('removal');
    expect(actionRole('BatchDisableStandards')).toBe('detach');
  });

  it('reports an unlisted verb and an action it cannot read', () => {
    expect(
      unclassifiedVerbs(
        JSON.stringify({ deleteActions: { 'AWS::A::B': ['x:FrobnicateThing', 'DeleteThing', 'svc:GetItem:bad'], 'AWS::A::C': 'x' } })
      )
    ).toEqual([
      'frobnicate',
      'malformed: "DeleteThing"',
      'malformed: "svc:GetItem:bad"',
      'malformed: AWS::A::C',
    ]);
  });

  it('refuses an empty capture instead of reading an empty population', () => {
    expect(() => modelDependentDeletePopulation('{"deleteActions":{}}')).toThrow(/no deleteActions/);
  });
});
