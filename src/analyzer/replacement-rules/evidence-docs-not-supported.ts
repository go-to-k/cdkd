/**
 * The `REPLACEMENT_EVIDENCE` rows (`./evidence.ts`) for the candidates only
 * the CloudFormation reference names, "Update requires: Updates are not
 * supported" (go-to-k/cdkd#8047), measured on go-to-k/cdkd#8058. Each A/B ran
 * the same change through a CloudFormation change set and execution and
 * through cdkd, in us-east-1, and read AWS back; a replacement reads as a new
 * physical id. A candidate no probe can reach says why.
 */
import { type ReplacementEvidence, cannotProbe, conditional, update } from './evidence-rows.ts';

const CODESTAR = cannotProbe(
  'Cloud Control refuses the type (NON_PROVISIONABLE), and a create needs a GitHub personal access token for an external GitHub account, which pushes a repository there',
  8058
);
const EVS = cannotProbe(
  'An EVS environment needs a VMware Cloud Foundation license key and at least four bare-metal hosts (i4i.metal and up), far past a probe budget',
  8058
);
const ORGANIZATIONS = cannotProbe(
  'Creating a member account needs an organization (the probe account is in none) and is an account-level change that cannot be undone at once',
  8058
);

const VECTOR_INDEX_MEMBERS = [
  'Dimensions',
  'DistanceFunction',
  'IndexName',
  'Projection',
  'SearchSchema',
  'SearchSchema.*.AttributeName',
  'SearchSchema.*.SearchSchemaElementType',
  'VectorAttribute',
  'VectorAttribute.AttributeName',
].map((m) => `VectorIndexes.*.${m}`);

const rows = (
  type: string,
  props: readonly string[],
  evidence: ReplacementEvidence
): Array<readonly [string, ReplacementEvidence]> =>
  props.map((p) => [`${type}#${p}`, evidence] as const);

export const DOCS_NOT_SUPPORTED_EVIDENCE: ReadonlyArray<readonly [string, ReplacementEvidence]> = [
  ...rows(
    'AWS::CodeStar::GitHubRepository',
    [
      'Code',
      'Code.S3',
      'Code.S3.Bucket',
      'Code.S3.Key',
      'Code.S3.ObjectVersion',
      'EnableIssues',
      'IsPrivate',
      'RepositoryAccessToken',
      'RepositoryDescription',
      'RepositoryName',
      'RepositoryOwner',
    ],
    CODESTAR
  ),
  ...rows(
    'AWS::EVS::Environment',
    [
      'Hosts',
      'Hosts.*.DedicatedHostId',
      'Hosts.*.HostName',
      'Hosts.*.InstanceType',
      'Hosts.*.KeyName',
      'Hosts.*.PlacementGroupId',
      'InitialVlans',
      ...[
        'EdgeVTep',
        'ExpansionVlan1',
        'ExpansionVlan2',
        'Hcx',
        'NsxUpLink',
        'VmkManagement',
        'VmManagement',
        'VMotion',
        'VSan',
        'VTep',
      ].flatMap((vlan) => [`InitialVlans.${vlan}`, `InitialVlans.${vlan}.Cidr`]),
    ],
    EVS
  ),
  ...rows('AWS::Organizations::Account', ['AccountName', 'Email', 'RoleName'], ORGANIZATIONS),
  // Lightsail Instance (Cloud Control route): each change set read Modify,
  // Replacement False, and executed UPDATE_COMPLETE under the same ARN with
  // AWS keeping the old value (read-only CpuCount / RamSizeInGb / Location /
  // State / MonthlyTransfer, and each member of an attached disk): CloudFormation
  // ignores them. Adding a disk element attached the disk and emptying
  // `Disks` detached it, under CloudFormation and cdkd alike. cdkd updated in
  // place with the same read-back, except the SizeInGb step, whose patch
  // carried read-only members (#8073).
  ...rows(
    'AWS::Lightsail::Instance',
    [
      'Hardware.CpuCount',
      'Hardware.Disks.*.AttachedTo',
      'Hardware.Disks.*.AttachmentState',
      'Hardware.Disks.*.IOPS',
      'Hardware.Disks.*.IsSystemDisk',
      'Hardware.Disks.*.Path',
      'Hardware.RamSizeInGb',
      'Location',
      'Networking.MonthlyTransfer',
      'State',
    ],
    update('cfn-measured', 8058)
  ),
  ['AWS::Lightsail::Instance#Hardware.Disks.*.SizeInGb', update('cfn-measured', 8058, 8073)],
  // CloudFormation replaced the log group (a new generated name) on every
  // class change, a removal from INFREQUENT_ACCESS included, while the change
  // set read Replacement False; a removal from STANDARD kept it. The removal
  // was re-measured on the Cloud Control route (#8648), where no provider
  // refusal runs: the diff now plans each class change as a replacement, and
  // the stateful guard still asks for --force-stateful-recreation.
  ['AWS::Logs::LogGroup#LogGroupClass', conditional('cfn-measured', 8058, 8648)],
  // Adding, changing and removing a tag: UPDATE_COMPLETE under the same id
  // with the tags read back as written, and cdkd the same.
  ...[
    'AWS::ServiceDiscovery::HttpNamespace',
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    'AWS::ServiceDiscovery::PublicDnsNamespace',
    'AWS::ServiceDiscovery::Service',
  ].map((type) => [`${type}#Tags`, update('cfn-measured', 8058)] as const),
  // Each member change failed CloudFormation's update ("Template linked
  // policy definition cannot be updated", rolled back, same PolicyId), and
  // cdkd's update failed with the same message: neither replaces.
  ...rows(
    'AWS::VerifiedPermissions::Policy',
    [
      'Definition.TemplateLinked.PolicyTemplateId',
      'Definition.TemplateLinked.Principal',
      'Definition.TemplateLinked.Resource',
    ],
    update('cfn-measured', 8058)
  ),
  [
    'AWS::VpcLattice::ResourceConfiguration#ResourceConfigurationDefinition.ArnResource',
    cannotProbe(
      'VPC Lattice verifies the ARN names an existing resource ("Error describing RDS Cluster"), so a probe needs a live RDS cluster',
      8058
    ),
  ],
  // DynamoDB indexes (cdkd's SDK providers): every member change of an
  // existing index rolled CloudFormation's update back under the same table
  // ("Cannot update VI's properties", "Cannot update a GSI's KeySchema or
  // Projection"; an IndexName change: "Cannot perform more than one index
  // creation or deletion in a single update"), while the change set read
  // Replacement False. Neither replaces the table: cdkd refuses each
  // definition change with nothing applied, and applies an IndexName change
  // as a drop and re-create of the index, which CloudFormation rolls back.
  ...rows(
    'AWS::DynamoDB::Table',
    [...VECTOR_INDEX_MEMBERS, 'VectorIndexes.*.Projection.NonKeyAttributes'],
    update('cfn-measured', 8058)
  ),
  ...rows('AWS::DynamoDB::GlobalTable', VECTOR_INDEX_MEMBERS, update('cfn-measured', 8058)),
  ...rows(
    'AWS::DynamoDB::GlobalTable',
    ['IndexName', 'KeySchema', 'Projection'].map((m) => `GlobalSecondaryIndexes.*.${m}`),
    update('cfn-measured', 8058)
  ),
];
