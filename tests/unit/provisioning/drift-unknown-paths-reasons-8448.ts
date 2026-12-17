/**
 * go-to-k/cdkd#8448: why each SDK provider's declared drift-unknown path
 * (`getDriftUnknownPaths`) is declared, for the paths
 * `drift-unknown-paths-class-8448.test.ts` cannot classify from the checkout
 * alone. Two classes need no row, and a row for one of them fails as redundant:
 *
 * - `WRITE_ONLY_NOT_RETURNED`: the registry schema makes the path (or an
 *   ancestor) write-only, and no output shape of a read command the provider
 *   imports declares a member at it.
 * - `DECLARED_ONLY`: declared only when the record does not declare the path
 *   (an AWS-filled member compared only where the template declares it).
 *
 * Every other declared path carries ONE row here. A row whose path is no
 * longer declared fails (shrink-only), so a fix deletes its row.
 */

/** `<type>#<dotted path>`. */
export const reasonKey = (type: string, path: string): string => `${type}#${path}`;

/**
 * - `NOT_RETURNED_BY_READ` — the read call named does not return it.
 *   `hits` pins every read-output member the offline walk matches; a non-empty
 *   one says in `hitsAre` why those are not this property (another resource's
 *   shape, or a member AWS leaves empty).
 * - `MASKED_BY_SERVICE` — returned, but as a mask or hidden on request.
 * - `SET_BY_SERVICE` — returned, but AWS rewrites the declared value itself.
 * - `COMPARED_AT_ANOTHER_PATH` — the read returns it, compared under `at`.
 * - `NON_CFN_MEMBER` — not a member of the type's registry schema.
 * - `OPEN_INSTANCE` — a #8448 instance: the read returns it and cdkd's mapper
 *   omits it. `tracking` is the issue or open PR that removes the declaration.
 */
export type DriftUnknownReason =
  | {
      readonly kind: 'NOT_RETURNED_BY_READ' | 'MASKED_BY_SERVICE' | 'SET_BY_SERVICE';
      /** A read command the provider imports, e.g. `DescribeDBClusters`. */
      readonly read: string;
      /** An issue / PR number (`#1234`) or a measured note. */
      readonly evidence: string;
      readonly hits?: readonly string[];
      readonly hitsAre?: string;
    }
  | { readonly kind: 'COMPARED_AT_ANOTHER_PATH'; readonly at: string; readonly evidence: string }
  | { readonly kind: 'NON_CFN_MEMBER'; readonly evidence: string }
  | { readonly kind: 'OPEN_INSTANCE'; readonly tracking: number; readonly note: string };

const notReturned = (
  read: string,
  evidence: string,
  hits: readonly string[] = [],
  hitsAre?: string
): DriftUnknownReason => ({
  kind: 'NOT_RETURNED_BY_READ',
  read,
  evidence,
  hits,
  ...(hitsAre !== undefined && { hitsAre }),
});

const open = (tracking: number, note: string): DriftUnknownReason => ({
  kind: 'OPEN_INSTANCE',
  tracking,
  note,
});

const rows = (
  type: string,
  entries: ReadonlyArray<readonly [string, DriftUnknownReason]>
): Array<[string, DriftUnknownReason]> =>
  entries.map(([path, reason]): [string, DriftUnknownReason] => [reasonKey(type, path), reason]);

const GLUE_CONNECTION_PASSWORDS = [
  'ENCRYPTED_KAFKA_CLIENT_KEYSTORE_PASSWORD',
  'ENCRYPTED_KAFKA_CLIENT_KEY_PASSWORD',
  'ENCRYPTED_KAFKA_SASL_PLAIN_PASSWORD',
  'ENCRYPTED_KAFKA_SASL_SCRAM_PASSWORD',
  'ENCRYPTED_PASSWORD',
  'KAFKA_CLIENT_KEYSTORE_PASSWORD',
  'KAFKA_CLIENT_KEY_PASSWORD',
  'KAFKA_SASL_PLAIN_PASSWORD',
  'KAFKA_SASL_SCRAM_PASSWORD',
  'PASSWORD',
] as const;

/** EC2 sub-resource types AWS keeps no tags on (`ec2/drift.ts`). */
const EC2_UNTAGGED_TYPES = [
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::Route',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPCGatewayAttachment',
] as const;

/** go-to-k/cdkd#8499 compares these; until it merges they stay declared. */
const EMR_8499 = [
  'Applications',
  'Configurations',
  'Instances.KeepJobFlowAliveWhenNoSteps',
  'Instances.Placement',
  'Instances.CoreInstanceGroup.AutoScalingPolicy',
  'Instances.CoreInstanceGroup.Configurations',
  'Instances.CoreInstanceGroup.EbsConfiguration',
  'Instances.MasterInstanceGroup.AutoScalingPolicy',
  'Instances.MasterInstanceGroup.Configurations',
  'Instances.MasterInstanceGroup.EbsConfiguration',
  'Instances.CoreInstanceFleet.InstanceTypeConfigs',
  'Instances.CoreInstanceFleet.LaunchSpecifications',
  'Instances.CoreInstanceFleet.ResizeSpecifications',
  'Instances.MasterInstanceFleet.InstanceTypeConfigs',
  'Instances.MasterInstanceFleet.LaunchSpecifications',
  'Instances.MasterInstanceFleet.ResizeSpecifications',
  'Instances.TaskInstanceFleets',
  'Instances.TaskInstanceGroups',
  'KerberosAttributes',
  'MonitoringConfiguration',
  'PlacementGroupConfigs',
  'SessionEnabled',
] as const;

/** go-to-k/cdkd#8498 compares these where declared (then `DECLARED_ONLY`). */
const RDS_CLUSTER_8498 = [
  'AvailabilityZones',
  'ClusterScalabilityType',
  'EnableGlobalWriteForwarding',
  'EngineMode',
  'GlobalClusterIdentifier',
  'ReplicationSourceIdentifier',
] as const;

const RDS_SNAPSHOT_SHAPE = 'the snapshot a restore reads, not the restored database';

export const DRIFT_UNKNOWN_REASONS: ReadonlyMap<string, DriftUnknownReason> = new Map<
  string,
  DriftUnknownReason
>([
  ...rows('AWS::ApiGateway::RestApi', [
    [
      'Body',
      notReturned(
        'GetRestApi',
        '#6139',
        ['GetObjectCommand: GetObjectOutput.Body'],
        'the BodyS3Location object the create fetches, not the API'
      ),
    ],
  ]),
  ...rows('AWS::ApiGatewayV2::Integration', [
    [
      'TlsConfig',
      notReturned(
        'GetIntegration',
        '#1602',
        [
          'GetIntegrationCommand: GetIntegrationResult.TlsConfig',
          'GetIntegrationsCommand: Integration.TlsConfig',
        ],
        'returned for a private (VPC link) integration only; declared for a public one, whose TlsConfig AWS discards'
      ),
    ],
  ]),
  ...rows('AWS::AppSync::GraphQLSchema', [
    [
      'DefinitionS3Location',
      notReturned('GetIntrospectionSchema', '#210: the schema SDL is returned, never its S3 source'),
    ],
  ]),
  ...rows('AWS::Budgets::Budget', [
    [
      'Budget.BudgetLimit',
      {
        kind: 'SET_BY_SERVICE',
        read: 'DescribeBudget',
        evidence:
          '#5188: declared only beside AutoAdjustData or PlannedBudgetLimits, from which AWS recomputes the limit',
        hits: ['DescribeBudgetCommand: DescribeBudgetResponse.Budget.BudgetLimit'],
      },
    ],
    ...(['CostTypes', 'CostFilters'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `Budget.${m}`,
        notReturned(
          'DescribeBudget',
          '#5188 (measured live)',
          [`DescribeBudgetCommand: DescribeBudgetResponse.Budget.${m}`],
          'declared only beside FilterExpression or Metrics, where DescribeBudget leaves the legacy member out'
        ),
      ]
    ),
  ]),
  ...rows('AWS::CertificateManager::Certificate', [
    [
      'ValidationMethod',
      open(8448, 'DescribeCertificate returns DomainValidationOptions[].ValidationMethod (#607 declared it)'),
    ],
    [
      'DomainValidationOptions',
      open(8448, 'DescribeCertificate returns DomainName / ValidationDomain per domain; HostedZoneId is not returned'),
    ],
  ]),
  ...rows('AWS::CodeBuild::Project', [
    [
      'Source.Auth',
      open(8448, 'BatchGetProjects returns source.auth (type, resource); #1386 says partially, unmeasured'),
    ],
  ]),
  ...rows('AWS::DLM::LifecyclePolicy', [
    [
      'DefaultPolicy',
      open(8448, 'readCurrentState already emits it from GetLifecyclePolicy; declared only as immutable'),
    ],
  ]),
  ...rows('AWS::DocDB::DBCluster', [
    [
      'AvailabilityZones',
      open(8448, 'DescribeDBClusters returns the zones; compare where declared, as #8498 does for RDS'),
    ],
    [
      'GlobalClusterIdentifier',
      open(8448, 'DescribeGlobalClusters names the member cluster (#5628 read DescribeDBClusters only)'),
    ],
    [
      'MasterUserSecretKmsKeyId',
      open(8448, 'DescribeDBClusters returns MasterUserSecret.KmsKeyId as a key ARN; an alias or id needs resolving'),
    ],
  ]),
  ...rows('AWS::DynamoDB::GlobalTable', [
    ['TableType', notReturned('DescribeTable', '#2762 (measured): no API member')],
    [
      'ReadProvisionedThroughputSettings',
      notReturned('DescribeTable', '#2762 (measured): on an on-demand table CloudFormation ignores it'),
    ],
  ]),
  ...rows('AWS::EC2::Instance', [
    [
      'NetworkInterfaces',
      open(8448, 'DescribeInstances returns the interfaces; only AssociatePublicIpAddress is launch-only (#1281)'),
    ],
    [
      'Ipv6Addresses',
      open(8448, 'DescribeInstances returns NetworkInterfaces[].Ipv6Addresses (schema write-only, #5630)'),
    ],
    [
      'AdditionalInfo',
      notReturned(
        'DescribeInstances',
        '#5630',
        ['DescribeAssociationCommand: AssociationStatus.AdditionalInfo'],
        "an SSM association's status, not the instance"
      ),
    ],
    ...(['NoDevice', 'VirtualName'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `BlockDeviceMappings.*.${m}`,
        notReturned(
          'DescribeInstances',
          '#8428',
          [`DescribeImagesCommand: Image.BlockDeviceMappings[].${m}`],
          "the AMI's mappings, not the instance's"
        ),
      ]
    ),
  ]),
  ...EC2_UNTAGGED_TYPES.flatMap((type) =>
    rows(type, [
      [
        'Tags',
        {
          kind: 'NON_CFN_MEMBER',
          evidence: 'no Tags in the schema and no tag-bearing AWS object (ec2/drift.ts)',
        },
      ],
    ])
  ),
  ...rows('AWS::ECS::Service', [
    ...(
      ['ServiceConnectConfiguration', 'VolumeConfigurations', 'VpcLatticeConfigurations'] as const
    ).map((p): [string, DriftUnknownReason] => [
      p,
      open(8448, "DescribeServices returns it on the PRIMARY deployment (#609 read the Service shape only)"),
    ]),
    [
      'Role',
      open(8448, 'DescribeServices returns roleArn; compare where declared, a role name as its ARN (#609)'),
    ],
  ]),
  ...rows('AWS::EMR::Cluster', [
    [
      'AdditionalInfo',
      notReturned(
        'DescribeCluster',
        '#8499',
        ['DescribeClusterCommand: Application.AdditionalInfo'],
        "an application's info, not the cluster's RunJobFlow input"
      ),
    ],
    ['Instances.HadoopVersion', notReturned('DescribeCluster', '#8499')],
    ...EMR_8499.map((p): [string, DriftUnknownReason] => [
      p,
      open(8499, 'compared by go-to-k/cdkd#8499'),
    ]),
  ]),
  ...rows('AWS::ElastiCache::CacheCluster', [
    [
      'SnapshotName',
      notReturned(
        'DescribeCacheClusters',
        '#5635',
        ['DescribeSnapshotsCommand: Snapshot.SnapshotName'],
        'the seed snapshot, not the cluster'
      ),
    ],
    ['AZMode', notReturned('DescribeCacheClusters', '#6757')],
  ]),
  ...rows('AWS::ElasticLoadBalancingV2::Listener', [
    ...(['ClientSecret', 'UseExistingClientSecret'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `DefaultActions.*.AuthenticateOidcConfig.${m}`,
        notReturned(
          'DescribeListeners',
          '#8427, #8428',
          [`DescribeListenersCommand: Listener.DefaultActions[].AuthenticateOidcConfig.${m}`],
          'modelled, but DescribeListeners leaves it out'
        ),
      ]
    ),
  ]),
  ...rows('AWS::FSx::FileSystem', [
    ['SecurityGroupIds', notReturned('DescribeFileSystems', '#1095: network interface ids only')],
    ['BackupId', notReturned('DescribeFileSystems', '#1095')],
    [
      'WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.Password',
      notReturned('DescribeFileSystems', '#1095'),
    ],
    [
      'OntapConfiguration.FsxAdminPassword',
      notReturned(
        'DescribeFileSystems',
        '#1095',
        ['DescribeFileSystemsCommand: FileSystem.OntapConfiguration.FsxAdminPassword'],
        'modelled, but the credential is never echoed'
      ),
    ],
    [
      'OpenZFSConfiguration.RootVolumeConfiguration',
      open(8448, 'DescribeVolumes on the RootVolumeId returns it (#1095 left it out of scope)'),
    ],
    ['OpenZFSConfiguration.Options', notReturned('DescribeFileSystems', '#5431: a delete option')],
  ]),
  ...rows(
    'AWS::Glue::Connection',
    GLUE_CONNECTION_PASSWORDS.map((p): [string, DriftUnknownReason] => [
      `ConnectionInput.ConnectionProperties.${p}`,
      { kind: 'MASKED_BY_SERVICE', read: 'GetConnection', evidence: '#8490: read with HidePassword' },
    ])
  ),
  ...rows('AWS::IAM::AccessKey', [
    ['Serial', notReturned('ListAccessKeys', '#1328: a replacement trigger with no API counterpart')],
  ]),
  ...rows('AWS::Lambda::LayerVersion', [
    [
      'Content',
      notReturned(
        'GetLayerVersionByArn',
        '#143',
        ['GetLayerVersionByArnCommand: GetLayerVersionResponse.Content'],
        'a pre-signed download URL and hash, never the S3 bucket and key'
      ),
    ],
  ]),
  ...rows('AWS::Neptune::DBCluster', [
    [
      'AvailabilityZones',
      open(8448, 'DescribeDBClusters returns the zones; compare where declared, as #8498 does for RDS'),
    ],
  ]),
  ...rows('AWS::RDS::DBCluster', [
    ...RDS_CLUSTER_8498.map((p): [string, DriftUnknownReason] => [
      p,
      open(8498, 'compared where declared by go-to-k/cdkd#8498'),
    ]),
    [
      'SourceRegion',
      notReturned(
        'DescribeDBClusters',
        '#5639: RDS never receives it',
        ['DescribeDBSnapshotsCommand: DBSnapshot.SourceRegion'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
  ]),
  ...rows('AWS::RDS::DBInstance', [
    [
      'SourceRegion',
      notReturned(
        'DescribeDBInstances',
        '#5640',
        ['DescribeDBSnapshotsCommand: DBSnapshot.SourceRegion'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
    [
      'DBSnapshotIdentifier',
      notReturned(
        'DescribeDBInstances',
        '#5640',
        ['DescribeDBSnapshotsCommand: DBSnapshot.DBSnapshotIdentifier'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
    [
      'DBClusterSnapshotIdentifier',
      notReturned(
        'DescribeDBInstances',
        '#5640',
        ['DescribeDBClusterSnapshotsCommand: DBClusterSnapshot.DBClusterSnapshotIdentifier'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
    [
      'SourceDBClusterIdentifier',
      notReturned('DescribeDBInstances', '#5640: a point-in-time restore source RDS keeps no record of'),
    ],
  ]),
  ...rows('AWS::S3::Bucket', [
    [
      'ObjectLockEnabled',
      {
        kind: 'COMPARED_AT_ANOTHER_PATH',
        at: 'ObjectLockConfiguration.ObjectLockEnabled',
        evidence: '#6664',
      },
    ],
  ]),
]);
