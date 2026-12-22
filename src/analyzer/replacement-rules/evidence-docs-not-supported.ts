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
  ['AWS::Logs::LogGroup#LogGroupClass', conditional('cfn-measured', 8058, 8648)],
  ...[
    'AWS::ServiceDiscovery::HttpNamespace',
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    'AWS::ServiceDiscovery::PublicDnsNamespace',
    'AWS::ServiceDiscovery::Service',
  ].map((type) => [`${type}#Tags`, update('cfn-measured', 8058)] as const),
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
