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
 *   `hits` pins every member the offline walk matches in the outputs of the
 *   read commands the provider imports. When it, or the walk over every read
 *   command of the provider's client packages, matches anything, `hitsAre`
 *   says why those are not this property (another resource's shape, or a
 *   member AWS leaves empty).
 * - `MASKED_BY_SERVICE` — returned, but as a mask or hidden on request.
 * - `SET_BY_SERVICE` — returned, but AWS rewrites the declared value itself.
 * - `SECRET_NOT_READ` — a secret value cdkd does not read into a baseline.
 * - `COMPARED_AT_ANOTHER_PATH` — the read returns it, compared under `at`.
 * - `NON_CFN_MEMBER` — not a member of the type's registry schema.
 * - `OPEN_INSTANCE` — a #8448 instance: the read returns it and cdkd's mapper
 *   omits it. `tracking` is the issue or open PR that removes the declaration.
 */
/** The issue or PR that recorded the fact, or a measurement on AWS. */
export interface Evidence {
  readonly issue?: number;
  readonly measured?: true;
  readonly note?: string;
}

export type DriftUnknownReason =
  | {
      readonly kind:
        | 'NOT_RETURNED_BY_READ'
        | 'MASKED_BY_SERVICE'
        | 'SET_BY_SERVICE'
        | 'SECRET_NOT_READ';
      /** A read command the provider imports, e.g. `DescribeDBClusters`. */
      readonly read: string;
      readonly evidence: Evidence;
      readonly hits?: readonly string[];
      readonly hitsAre?: string;
    }
  | { readonly kind: 'COMPARED_AT_ANOTHER_PATH'; readonly at: string; readonly evidence: Evidence }
  | { readonly kind: 'NON_CFN_MEMBER'; readonly evidence: Evidence }
  | { readonly kind: 'OPEN_INSTANCE'; readonly tracking: number; readonly note: string };

/** `#<issue>`, with an optional note. */
const ev = (issue: number, note?: string): Evidence => ({
  issue,
  ...(note !== undefined && { note }),
});

/** `#<issue>`, measured on AWS. */
const measuredEv = (issue: number, note?: string): Evidence => ({ ...ev(issue, note), measured: true });

const notReturned = (
  read: string,
  evidence: Evidence,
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
      notReturned('GetRestApi', ev(6139),
        ['GetObjectCommand: GetObjectOutput.Body'],
        'the BodyS3Location object the create fetches, not the API'
      ),
    ],
  ]),
  ...rows('AWS::ApiGateway::RestApi', [
    [
      'Mode',
      notReturned(
        'GetRestApi',
        ev(6139),
        [],
        "the S3 client's object-lock retention modes, not the API's import mode"
      ),
    ],
  ]),
  ...rows('AWS::ApiGatewayV2::Integration', [
    [
      'TlsConfig',
      notReturned('GetIntegration', ev(1602),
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
      notReturned('GetIntrospectionSchema', ev(210, 'the schema SDL is returned, never its S3 source')),
    ],
  ]),
  ...rows('AWS::Budgets::Budget', [
    [
      'Budget.BudgetLimit',
      {
        kind: 'SET_BY_SERVICE',
        read: 'DescribeBudget',
        evidence: ev(
          5188,
          'declared only beside AutoAdjustData or PlannedBudgetLimits, from which AWS recomputes the limit'
        ),
        hits: ['DescribeBudgetCommand: DescribeBudgetResponse.Budget.BudgetLimit'],
      },
    ],
    ...(['CostTypes', 'CostFilters'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `Budget.${m}`,
        notReturned('DescribeBudget', measuredEv(5188),
          [`DescribeBudgetCommand: DescribeBudgetResponse.Budget.${m}`],
          'declared only beside FilterExpression or Metrics, where DescribeBudget leaves the legacy member out'
        ),
      ]
    ),
  ]),
  ...rows('AWS::CertificateManager::Certificate', [
    [
      'ValidationMethod',
      open(8510, 'DescribeCertificate returns DomainValidationOptions[].ValidationMethod (#607 declared it)'),
    ],
    [
      'DomainValidationOptions',
      open(8510, 'DescribeCertificate returns DomainName / ValidationDomain per domain; HostedZoneId is not returned'),
    ],
  ]),
  ...rows('AWS::CodeBuild::Project', [
    ['Triggers', open(8510, 'BatchGetProjects returns them as webhook (filterGroups, buildType)')],
    [
      'Source.Auth',
      open(8510, 'BatchGetProjects returns source.auth (type, resource); #1386 says partially, unmeasured'),
    ],
  ]),
  ...rows('AWS::DLM::LifecyclePolicy', [
    [
      'DefaultPolicy',
      open(8510, 'readCurrentState already emits it from GetLifecyclePolicy; declared only as immutable'),
    ],
  ]),
  ...rows('AWS::DocDB::DBCluster', [
    [
      'AvailabilityZones',
      open(8510, 'DescribeDBClusters returns the zones; compare where declared, as #8498 does for RDS'),
    ],
    [
      'GlobalClusterIdentifier',
      open(8510, 'DescribeGlobalClusters names the member cluster (#5628 read DescribeDBClusters only)'),
    ],
    [
      'MasterUserSecretKmsKeyId',
      open(8510, 'DescribeDBClusters returns MasterUserSecret.KmsKeyId as a key ARN; an alias or id needs resolving'),
    ],
  ]),
  ...rows('AWS::DynamoDB::GlobalTable', [
    ['TableType', notReturned('DescribeTable', measuredEv(2762, 'no API member'))],
    [
      // The table-level write settings have no read-side root of that name:
      // the walk cannot vouch for the member, so the row does.
      'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
      notReturned('DescribeTable', ev(8428, 'a write-only seed no read returns (read-support.ts)')),
    ],
    // The same seed under each index and replica, whose write / read settings
    // no read returns as a block of that name either.
    ...[
      'GlobalSecondaryIndexes.*.WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
      'Replicas.*.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
      'Replicas.*.GlobalSecondaryIndexes.*.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
    ].map((p): [string, DriftUnknownReason] => [
      p,
      notReturned('DescribeTable', ev(8428, 'a write-only seed no read returns (read-support.ts)')),
    ]),
    [
      'ReadProvisionedThroughputSettings',
      notReturned('DescribeTable', measuredEv(2762, 'on an on-demand table CloudFormation ignores it')),
    ],
  ]),
  ...rows('AWS::EC2::Instance', [
    [
      'NetworkInterfaces',
      open(8510, 'DescribeInstances returns the interfaces; only AssociatePublicIpAddress is launch-only (#1281)'),
    ],
    [
      'Ipv6Addresses',
      open(8510, 'DescribeInstances returns NetworkInterfaces[].Ipv6Addresses (schema write-only, #5630)'),
    ],
    ...(
      [
        ['Ipv6AddressCount', 'launch-template and spot-fleet specifications, not the instance'],
        ['LaunchTemplate', 'a fast-launch image setting, not the instance'],
      ] as const
    ).map(([p, why]): [string, DriftUnknownReason] => [
      p,
      notReturned('DescribeInstances', ev(5630), [], why),
    ]),
    [
      'LicenseSpecifications',
      notReturned(
        'DescribeInstances',
        measuredEv(5630, 'Licenses is null on every licensed instance'),
        ['DescribeInstancesCommand: Instance.Licenses'],
        'Licenses is modelled but left empty; launch templates and import tasks are other resources'
      ),
    ],
    [
      'AdditionalInfo',
      notReturned('DescribeInstances', ev(5630),
        ['DescribeAssociationCommand: AssociationStatus.AdditionalInfo'],
        "an SSM association's status, not the instance"
      ),
    ],
    ...(['NoDevice', 'VirtualName'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `BlockDeviceMappings.*.${m}`,
        notReturned('DescribeInstances', ev(8428),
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
          evidence: ev(212, 'no Tags in the schema and no tag-bearing AWS object (ec2/drift.ts)'),
        },
      ],
    ])
  ),
  ...rows('AWS::ECS::Service', [
    ...(
      ['ServiceConnectConfiguration', 'VolumeConfigurations', 'VpcLatticeConfigurations'] as const
    ).map((p): [string, DriftUnknownReason] => [
      p,
      open(8510, "DescribeServices returns it on the PRIMARY deployment (#609 read the Service shape only)"),
    ]),
    ...(['GatewayConnectors', 'Monitoring'] as const).map((p): [string, DriftUnknownReason] => [
      p,
      open(8510, 'DescribeServiceRevisions returns it on the service revision (#5634)'),
    ]),
    [
      'Role',
      open(8510, 'DescribeServices returns roleArn; compare where declared, a role name as its ARN (#609)'),
    ],
  ]),
  ...rows('AWS::EMR::Cluster', [
    [
      'AdditionalInfo',
      notReturned('DescribeCluster', ev(8499),
        ['DescribeClusterCommand: Application.AdditionalInfo'],
        "an application's info, not the cluster's RunJobFlow input"
      ),
    ],
    [
      'Instances.HadoopVersion',
      notReturned(
        'DescribeCluster',
        ev(8499),
        [],
        'only the deprecated DescribeJobFlows, which lists recent job flows only, reports it'
      ),
    ],
    ['BootstrapActions', open(8510, 'ListBootstrapActions returns them')],
    ['Steps', open(8510, 'ListSteps returns them, with every step submitted later')],
    ...EMR_8499.map((p): [string, DriftUnknownReason] => [
      p,
      open(8499, 'compared by go-to-k/cdkd#8499'),
    ]),
  ]),
  ...rows('AWS::ElastiCache::CacheCluster', [
    [
      'SnapshotName',
      notReturned('DescribeCacheClusters', ev(5635),
        ['DescribeSnapshotsCommand: Snapshot.SnapshotName'],
        'the seed snapshot, not the cluster'
      ),
    ],
    ['AZMode', notReturned('DescribeCacheClusters', ev(6757))],
  ]),
  ...rows('AWS::ElasticLoadBalancingV2::Listener', [
    ...(['ClientSecret', 'UseExistingClientSecret'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `DefaultActions.*.AuthenticateOidcConfig.${m}`,
        notReturned('DescribeListeners', ev(8427, 'also #8428'),
          [`DescribeListenersCommand: Listener.DefaultActions[].AuthenticateOidcConfig.${m}`],
          'modelled, but DescribeListeners leaves it out'
        ),
      ]
    ),
  ]),
  ...rows('AWS::FSx::FileSystem', [
    ['SecurityGroupIds', notReturned('DescribeFileSystems', ev(1095, 'network interface ids only'))],
    ['BackupId', notReturned('DescribeFileSystems', ev(1095), [], "the backup's own id, not the file system's source")],
    [
      'WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.Password',
      notReturned('DescribeFileSystems', ev(1095)),
    ],
    [
      'OntapConfiguration.FsxAdminPassword',
      notReturned('DescribeFileSystems', ev(1095),
        ['DescribeFileSystemsCommand: FileSystem.OntapConfiguration.FsxAdminPassword'],
        'modelled, but the credential is never echoed'
      ),
    ],
    [
      'OpenZFSConfiguration.RootVolumeConfiguration',
      open(8510, 'DescribeVolumes on the RootVolumeId returns it (#1095 left it out of scope)'),
    ],
    ['OpenZFSConfiguration.Options', notReturned('DescribeFileSystems', ev(5431, 'a delete option'))],
  ]),
  ...rows(
    'AWS::Glue::Connection',
    GLUE_CONNECTION_PASSWORDS.map((p): [string, DriftUnknownReason] => [
      `ConnectionInput.ConnectionProperties.${p}`,
      {
        kind: 'SECRET_NOT_READ',
        read: 'GetConnection',
        evidence: ev(8490, 'read with HidePassword'),
      },
    ])
  ),
  ...rows('AWS::IAM::AccessKey', [
    ['Serial', notReturned('ListAccessKeys', ev(1328, 'a replacement trigger with no API counterpart'))],
  ]),
  ...rows('AWS::Lambda::LayerVersion', [
    [
      'Content',
      notReturned('GetLayerVersionByArn', ev(143),
        ['GetLayerVersionByArnCommand: GetLayerVersionResponse.Content'],
        'a pre-signed download URL and hash, never the S3 bucket and key'
      ),
    ],
  ]),
  ...rows(
    'AWS::Lambda::MicrovmImage',
    [
      'AdditionalOsCapabilities',
      'BaseImageArn',
      'BaseImageVersion',
      'BuildRoleArn',
      'CodeArtifact',
      'CpuConfigurations',
      'Description',
      'EgressNetworkConnectors',
      'EnvironmentVariables',
      'Hooks',
      'KmsKeyIdentifier',
      'Logging',
      'Resources',
    ].map((p): [string, DriftUnknownReason] => [
      p,
      open(8510, 'GetMicrovmImageVersion returns it for the latest version; the read calls GetMicrovmImage only'),
    ])
  ),
  ...rows('AWS::Neptune::DBCluster', [
    [
      'AvailabilityZones',
      open(8510, 'DescribeDBClusters returns the zones; compare where declared, as #8498 does for RDS'),
    ],
  ]),
  ...rows('AWS::RDS::DBCluster', [
    ...RDS_CLUSTER_8498.map((p): [string, DriftUnknownReason] => [
      p,
      open(8498, 'compared where declared by go-to-k/cdkd#8498'),
    ]),
    [
      'SourceRegion',
      notReturned('DescribeDBClusters', ev(5639, 'RDS never receives it'),
        ['DescribeDBSnapshotsCommand: DBSnapshot.SourceRegion'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
  ]),
  ...rows('AWS::RDS::DBInstance', [
    [
      'SourceRegion',
      notReturned('DescribeDBInstances', ev(5640),
        ['DescribeDBSnapshotsCommand: DBSnapshot.SourceRegion'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
    [
      'DBSnapshotIdentifier',
      notReturned('DescribeDBInstances', ev(5640),
        ['DescribeDBSnapshotsCommand: DBSnapshot.DBSnapshotIdentifier'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
    [
      'DBClusterSnapshotIdentifier',
      notReturned('DescribeDBInstances', ev(5640),
        ['DescribeDBClusterSnapshotsCommand: DBClusterSnapshot.DBClusterSnapshotIdentifier'],
        RDS_SNAPSHOT_SHAPE
      ),
    ],
    [
      'SourceDBClusterIdentifier',
      notReturned('DescribeDBInstances', ev(5640, 'a point-in-time restore source RDS keeps no record of')),
    ],
  ]),
  ...rows('AWS::SecretsManager::Secret', [
    [
      'SecretString',
      {
        kind: 'SECRET_NOT_READ',
        read: 'DescribeSecret',
        evidence: ev(143, 'GetSecretValue would put the secret into a baseline'),
      },
    ],
  ]),
  ...rows('AWS::S3::Bucket', [
    ...(['Annotation', 'Inventory', 'Journal'] as const).map((t): [string, DriftUnknownReason] => [
      `MetadataConfiguration.${t}TableConfiguration.EncryptionConfiguration`,
      notReturned(
        'GetBucketMetadataConfiguration',
        ev(5599, `the ${t}TableConfigurationResult carries no encryption member`)
      ),
    ]),
    [
      'ObjectLockEnabled',
      {
        kind: 'COMPARED_AT_ANOTHER_PATH',
        at: 'ObjectLockConfiguration.ObjectLockEnabled',
        evidence: ev(6664),
      },
    ],
  ]),
]);
