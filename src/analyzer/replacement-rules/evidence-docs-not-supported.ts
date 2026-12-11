/**
 * The `REPLACEMENT_EVIDENCE` rows (`./evidence.ts`) for the candidates only
 * the CloudFormation reference names, "Update requires: Updates are not
 * supported" (go-to-k/cdkd#8047), measured on go-to-k/cdkd#8058. Each A/B ran
 * the same change through a CloudFormation change set and execution and
 * through cdkd, in us-east-1, and read AWS back; a replacement reads as a new
 * physical id. A candidate no probe can reach says why.
 */
import { type ReplacementEvidence, cannotProbe } from './evidence-rows.ts';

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
];
