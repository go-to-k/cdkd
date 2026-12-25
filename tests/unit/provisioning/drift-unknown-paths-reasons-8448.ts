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
 * - `DECLARED_FOR_VALUE` — the read returns it and the provider compares it,
 *   except for a declaration it does not apply or cannot pair with the read
 *   (a restore that ignores the member, a key no integer indexes). `comparedWith`
 *   edits the every-member bag (`undefined` drops a path) into one for which the
 *   path is not declared, which the class check asks the provider; it also
 *   fails a declaration that leaving out any member other than `siblings`
 *   (or one on the path's own line) adds, to the full or the edited bag.
 * - `OPEN_INSTANCE` — a #8448 instance: the read returns it and cdkd's mapper
 *   omits it. `tracking` is the OPEN issue or PR that removes the declaration
 *   (none remains: #8510's fixes removed the last).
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
  | {
      readonly kind: 'DECLARED_FOR_VALUE';
      readonly comparedWith: Readonly<Record<string, unknown>>;
      /** The members whose omission may declare the path: the drop keys of `comparedWith` by default. */
      readonly siblings: readonly string[];
      readonly evidence: Evidence;
    }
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

const forValue = (
  comparedWith: Readonly<Record<string, unknown>>,
  evidence: Evidence,
  siblings: readonly string[] = Object.keys(comparedWith).filter(
    (k) => comparedWith[k] === undefined
  )
): DriftUnknownReason => ({ kind: 'DECLARED_FOR_VALUE', comparedWith, siblings, evidence });

/** The every-member bag without the keys that make it a point-in-time restore. */
const POINT_IN_TIME_RESTORE_DROPPED: Readonly<Record<string, unknown>> = {
  RestoreToTime: undefined,
  RestoreType: undefined,
  SourceDBClusterIdentifier: undefined,
  UseLatestRestorableTime: undefined,
};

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

/**
 * The pending-modification members the imported RDS reads' walk matches for a
 * master password (DescribeTenantDatabases, not imported, matches one more).
 */
const RDS_PENDING_PASSWORD = [
  'DescribeDBClustersCommand: ClusterPendingModifiedValues.MasterUserPassword',
  'DescribeDBInstancesCommand: PendingModifiedValues.MasterUserPassword',
];

const RDS_SNAPSHOT_SHAPE = 'the snapshot a restore reads, not the restored database';

export const DRIFT_UNKNOWN_REASONS: ReadonlyMap<string, DriftUnknownReason> = new Map<
  string,
  DriftUnknownReason
>([
  ...rows('AWS::BedrockAgentCore::Runtime', [
    [
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides',
      notReturned(
        'GetAgentRuntime',
        measuredEv(9186, 'a READY runtime that declares them reads back without the member')
      ),
    ],
  ]),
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
  ...rows('AWS::CloudWatch::AnomalyDetector', [
    [
      'MetricMathAnomalyDetector.MetricDataQueries.*.Label',
      notReturned(
        'DescribeAnomalyDetectors',
        measuredEv(8601, 'a detector put with a Label on both queries read back with none'),
        ['DescribeAnomalyDetectorsCommand: AnomalyDetector.MetricMathAnomalyDetector.MetricDataQueries[].Label'],
        'the SDK shape models it, but AWS leaves it out of the answer; the schema marks it write-only'
      ),
    ],
  ]),
  ...rows('AWS::DocDB::DBCluster', [
    [
      'MasterUserPassword',
      {
        kind: 'SECRET_NOT_READ',
        read: 'DescribeDBClusters',
        evidence: ev(8997, 'no Describe member returns the current password'),
        hits: ['DescribeDBInstancesCommand: PendingModifiedValues.MasterUserPassword'],
        hitsAre: 'a pending modification, not the current password',
      },
    ],
    [
      'GlobalClusterIdentifier',
      forValue(
        { ...POINT_IN_TIME_RESTORE_DROPPED, SnapshotIdentifier: undefined },
        ev(8520, 'compared where declared; no restore applies it')
      ),
    ],
    [
      'MasterUserSecretKmsKeyId',
      forValue(
        {},
        ev(8520, 'compared where declared beside ManageMasterUserPassword: true, the only case DocDB applies it'),
        ['ManageMasterUserPassword']
      ),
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
      forValue(
        { 'NetworkInterfaces.*.DeviceIndex': '0' },
        ev(8519, 'compared per declared DeviceIndex; a declaration with no integer index cannot be paired')
      ),
    ],
    [
      'LaunchTemplate',
      notReturned('DescribeInstances', ev(5630), [], 'a fast-launch image setting, not the instance'),
    ],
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
  ...rows('AWS::EMR::Cluster', [
    [
      'AdditionalInfo',
      notReturned('DescribeCluster', ev(8499),
        ['DescribeClusterCommand: Application.AdditionalInfo', 'ListStepsCommand: StepSummary.AdditionalInfo'],
        "an application's or a step's info, not the cluster's RunJobFlow input"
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
    [
      'KerberosAttributes.KdcAdminPassword',
      {
        kind: 'MASKED_BY_SERVICE',
        read: 'DescribeCluster',
        evidence: measuredEv(8499, 'eight `*`'),
        hits: ['DescribeClusterCommand: Cluster.KerberosAttributes.KdcAdminPassword'],
      },
    ],
    ...(['ADDomainJoinPassword', 'CrossRealmTrustPrincipalPassword'] as const).map(
      (m): [string, DriftUnknownReason] => [
        `KerberosAttributes.${m}`,
        {
          kind: 'SECRET_NOT_READ',
          read: 'DescribeCluster',
          evidence: ev(8499, 'a Kerberos credential, never read into a baseline'),
          hits: [`DescribeClusterCommand: Cluster.KerberosAttributes.${m}`],
        },
      ]
    ),
    [
      'KerberosAttributes.ADDomainJoinUser',
      notReturned(
        'DescribeCluster',
        ev(8499, 'write-only in the schema; not measured on a read (#8499 measured a KDC-only cluster)'),
        ['DescribeClusterCommand: Cluster.KerberosAttributes.ADDomainJoinUser'],
        'modelled, but unmeasured; KerberosAttributes is create-only, so no out-of-band change exists to miss'
      ),
    ],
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
  ...rows('AWS::ElasticLoadBalancingV2::TargetGroup', [
    [
      'QuicCidEncryption',
      {
        kind: 'SET_BY_SERVICE',
        read: 'DescribeTargetGroups',
        evidence: ev(8540, 'every member (SecretArn, SecretStatus) is read-only: the secret AWS manages'),
        hits: ['DescribeTargetGroupsCommand: TargetGroup.QuicCidEncryption'],
      },
    ],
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
        [
          'DescribeFileSystemsCommand: FileSystem.OntapConfiguration.FsxAdminPassword',
          'DescribeVolumesCommand: FileSystem.OntapConfiguration.FsxAdminPassword',
        ],
        'modelled (DescribeVolumes nests the same FileSystem shape in an administrative action), but the credential is never echoed'
      ),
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
  ...rows('AWS::Neptune::DBCluster', [
    [
      'AvailabilityZones',
      forValue(POINT_IN_TIME_RESTORE_DROPPED, ev(8520, 'compared where declared; a point-in-time restore ignores the zones')),
    ],
  ]),
  ...rows('AWS::RDS::DBCluster', [
    [
      'MasterUserPassword',
      {
        kind: 'SECRET_NOT_READ',
        read: 'DescribeDBClusters',
        evidence: ev(8535, 'no Describe member returns the current password'),
        hits: RDS_PENDING_PASSWORD,
        hitsAre: 'a pending modification, not the current password',
      },
    ],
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
      'MasterUserPassword',
      {
        kind: 'SECRET_NOT_READ',
        read: 'DescribeDBInstances',
        evidence: ev(8535, 'no Describe member returns the current password'),
        hits: RDS_PENDING_PASSWORD,
        hitsAre: 'a pending modification, not the current password',
      },
    ],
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
