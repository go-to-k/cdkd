/**
 * The filters only nominate candidates; each type needs a verdict. The unreviewed baseline file
 * only shrinks.
 */

const COPY_VERB = /^(?:Replicate|Copy)/;
const WRITE_VERB = /^(?:Create|Put|Add|Associate|Start|Update|Enable)/;
const COPY_NOUN = /Replica|Copy|MultiRegion|Global|CrossRegion/;

export function isCopyAction(action: string): boolean {
  const name = action.split(':')[1] ?? '';
  if (COPY_VERB.test(name)) return true;
  const verb = WRITE_VERB.exec(name)?.[0];
  return verb !== undefined && COPY_NOUN.test(name.slice(verb.length));
}

const COPY_PROPERTY = /Replica|Replication|CrossRegion|SnapshotCopy|CopyAction|DestinationRegion/;

const NOT_A_COPY_PROPERTY = new Set([
  'ReplicationStatus',
  'ReplicationFactor',
  'ReplicaStatus',
  'ReplicationState',
  'NumReplicasPerShard',
  'ReplicaCount',
  'StandbyReplicas',
  'ReplicationGroupId',
  'ReplicationGroupDescription',
]);

export function isCopyProperty(path: string): boolean {
  const segment = (path.split('.').pop() ?? '').replace(/\[\]$/, '');
  return COPY_PROPERTY.test(segment) && !NOT_A_COPY_PROPERTY.has(segment);
}

function actionsOf(json: string, key: string): Record<string, unknown> {
  const byType = (JSON.parse(json) as Record<string, Record<string, unknown> | undefined>)[key];
  if (byType === undefined || Object.keys(byType).length === 0) {
    throw new Error(`the capture lists no ${key}`);
  }
  return byType;
}

export function deleteCopyPopulation(
  createActionsJson: string,
  updateActionsJson: string,
  propertyPathJsons: readonly string[]
): Map<string, readonly string[]> {
  const reasons = new Map<string, Set<string>>();
  const add = (type: string, why: string): void => {
    const set = reasons.get(type) ?? new Set<string>();
    set.add(why);
    reasons.set(type, set);
  };
  for (const [kind, json, key] of [
    ['create', createActionsJson, 'createActions'],
    ['update', updateActionsJson, 'updateActions'],
  ] as const) {
    for (const [type, actions] of Object.entries(actionsOf(json, key))) {
      for (const a of Array.isArray(actions) ? (actions as unknown[]) : []) {
        if (typeof a === 'string' && isCopyAction(a)) add(type, `${kind}:${a}`);
      }
    }
  }
  for (const json of propertyPathJsons) {
    for (const [type, paths] of Object.entries(actionsOf(json, 'types'))) {
      for (const path of Object.keys((paths ?? {}) as Record<string, unknown>)) {
        if (isCopyProperty(path)) add(type, `property:${path}`);
      }
    }
  }
  return new Map([...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([t, w]) => [t, [...w].sort()]));
}

export type CopyVerdictKind =
  | 'declared'
  | 'removed'
  | 'user-owned'
  | 'not-a-copy'
  | 'cross-service'
  /** Copies a schedule makes after create (backups, snapshots), kept on purpose as user data. */
  | 'runtime-data';

export const DELETE_COPY_VERDICTS: Readonly<
  Record<string, { kind: CopyVerdictKind; evidence: string }>
> = {
  'AWS::AmazonMQ::Broker': {
    kind: 'declared',
    evidence:
      'a CRDR replica is its own declared Broker (DataReplicationPrimaryBrokerArn on the replica)',
  },
  'AWS::Cassandra::Keyspace': {
    kind: 'removed',
    evidence: 'one multi-region keyspace; the delete handler holds cassandra:DropMultiRegionResource',
  },
  'AWS::Cassandra::Table': {
    kind: 'removed',
    evidence: 'one multi-region table; the delete handler holds cassandra:DropMultiRegionResource',
  },
  'AWS::Cognito::UserPoolClient': {
    kind: 'removed',
    evidence:
      'the delete handler holds secretsmanager:RemoveRegionsFromReplication, which deletes the replica secrets, then DeleteSecret',
  },
  'AWS::Cognito::UserPoolRegionalConfigurationAttachment': {
    kind: 'declared',
    evidence: 'configures a declared AWS::Cognito::UserPoolReplica; creates no copy',
  },
  'AWS::Cognito::UserPoolReplica': {
    kind: 'declared',
    evidence: 'the type is the replica; its delete holds cognito-idp:DeleteUserPoolReplica',
  },
  'AWS::DMS::ReplicationConfig': {
    kind: 'not-a-copy',
    evidence: 'a DMS replication configuration, named so; copies no resource',
  },
  'AWS::DMS::ReplicationInstance': {
    kind: 'not-a-copy',
    evidence: 'a DMS replication instance, named so; copies no resource',
  },
  'AWS::DMS::ReplicationSubnetGroup': {
    kind: 'not-a-copy',
    evidence: 'a DMS subnet group, named so; copies no resource',
  },
  'AWS::DMS::ReplicationTask': {
    kind: 'not-a-copy',
    evidence: 'a DMS task, named so; copies data into a declared target endpoint',
  },
  'AWS::DRS::ReplicationConfigurationTemplate': {
    kind: 'not-a-copy',
    evidence: 'a template resource, named so; copies no resource',
  },
  'AWS::DSQL::Cluster': {
    kind: 'declared',
    evidence: 'PutMultiRegionProperties links peer clusters the template declares (MultiRegionProperties.Clusters)',
  },
  'AWS::DocDB::GlobalCluster': {
    kind: 'declared',
    evidence: 'the members are declared DBClusters (GlobalClusterIdentifier)',
  },
  'AWS::DynamoDB::GlobalTable': {
    kind: 'removed',
    evidence:
      "cdkd's own delete removes every replica (src/provisioning/providers/dynamodb-globaltable/delete-replicas.ts); the MRSC case is go-to-k/cdkd#8541",
  },
  'AWS::DynamoDB::Table': {
    kind: 'not-a-copy',
    evidence:
      'the schema has no replica property, so no template makes the create add one; replicas are AWS::DynamoDB::GlobalTable',
  },
  'AWS::EC2::Volume': {
    kind: 'declared',
    evidence: 'ec2:CopyVolumes makes the declared volume itself from a source volume',
  },
  'AWS::ElastiCache::GlobalReplicationGroup': {
    kind: 'declared',
    evidence: 'the members are declared ReplicationGroups (Members); the create holds no CreateReplicationGroup',
  },
  'AWS::ElastiCache::ReplicationGroup': {
    kind: 'removed',
    evidence: 'its replicas are nodes of the group; DeleteReplicationGroup deletes them',
  },
  'AWS::KMS::ReplicaKey': {
    kind: 'declared',
    evidence: 'the type is the replica key',
  },
  'AWS::Lex::Bot': {
    kind: 'removed',
    evidence: 'Replication makes bot replicas; the delete handler holds lex:DeleteBotReplica',
  },
  'AWS::MGN::ReplicationConfigurationTemplate': {
    kind: 'not-a-copy',
    evidence: 'a template resource, named so; copies no resource',
  },
  'AWS::MSK::Replicator': {
    kind: 'user-owned',
    evidence: 'replicates topics into a target cluster the user declares',
  },
  'AWS::MemoryDB::MultiRegionCluster': {
    kind: 'declared',
    evidence: 'the regional clusters are declared AWS::MemoryDB::Cluster (MultiRegionClusterName)',
  },
  'AWS::Neptune::GlobalCluster': {
    kind: 'declared',
    evidence: 'the members are declared DBClusters (GlobalClusterIdentifier)',
  },
  'AWS::NetworkManager::GlobalNetwork': {
    kind: 'not-a-copy',
    evidence: 'a global network, named so; copies no resource',
  },
  'AWS::OpenSearchService::ReplicationPeer': {
    kind: 'not-a-copy',
    evidence: 'a peering between declared domains; its delete holds es:RemoveReplicationPeer',
  },
  'AWS::Redshift::SnapshotCopyGrant': {
    kind: 'not-a-copy',
    evidence: 'a KMS grant that lets Redshift copy snapshots; copies nothing itself',
  },
  'AWS::RDS::CustomDBEngineVersion': {
    kind: 'cross-service',
    evidence: 'ec2:CopySnapshot copies an EBS snapshot, in the #8232 population',
  },
  'AWS::RDS::DBCluster': {
    kind: 'declared',
    evidence: 'ReplicationSourceIdentifier makes the declared cluster itself a replica of its source',
  },
  'AWS::RDS::GlobalCluster': {
    kind: 'declared',
    evidence: 'the members are declared DBClusters (GlobalClusterIdentifier)',
  },
  'AWS::Route53GlobalResolver::GlobalResolver': {
    kind: 'not-a-copy',
    evidence: 'a global resolver, named so; copies no resource',
  },
  'AWS::S3::Bucket': {
    kind: 'user-owned',
    evidence: 'a replication destination bucket is the user\'s (ReplicationConfiguration names it)',
  },
  'AWS::S3::MultiRegionAccessPoint': {
    kind: 'not-a-copy',
    evidence: 'an access point over declared buckets; copies no resource',
  },
  'AWS::S3::MultiRegionAccessPointPolicy': {
    kind: 'not-a-copy',
    evidence: 'a policy on a declared access point',
  },
  'AWS::S3Tables::TableBucket': {
    kind: 'user-owned',
    evidence: 'a replication destination table bucket is the user\'s (ReplicationConfiguration names it)',
  },
  'AWS::SES::MultiRegionEndpoint': {
    kind: 'removed',
    evidence: 'one endpoint over regions; the delete handler holds ses:DeleteMultiRegionEndpoint',
  },
  'AWS::SSMIncidents::ReplicationSet': {
    kind: 'removed',
    evidence: 'the type is the replication set; its delete holds ssm-incidents:DeleteReplicationSet',
  },
  'AWS::SecretsManager::Secret': {
    kind: 'removed',
    evidence:
      "cdkd's own delete removes every replica region before DeleteSecret (src/provisioning/providers/secretsmanager-secret/delete.ts, RemoveRegionsFromReplication)",
  },
  'AWS::ARCRegionSwitch::Plan': {
    kind: 'not-a-copy',
    evidence:
      'the Rds*ReadReplicaConfig steps act on declared databases when the plan runs; the plan copies nothing',
  },
  'AWS::AppConfig::DeploymentStrategy': {
    kind: 'removed',
    evidence:
      'measured on #8546: ReplicateTo SSM_DOCUMENT saved an SSM document; the Cloud Control delete removed it',
  },
  'AWS::Backup::BackupPlan': {
    kind: 'user-owned',
    evidence:
      'CopyActions copy recovery points into a destination vault the user declares',
  },
  'AWS::Bedrock::Guardrail': {
    kind: 'not-a-copy',
    evidence:
      'CrossRegionConfig routes inference through a guardrail profile; copies nothing',
  },
  'AWS::DLM::LifecyclePolicy': {
    kind: 'runtime-data',
    evidence:
      "cross-region copies are snapshots and AMIs the schedule makes after the create, kept like the source-region ones the policy's delete also keeps",
  },
  'AWS::Events::Endpoint': {
    kind: 'not-a-copy',
    evidence:
      'ReplicationConfig replicates events between event buses the user declares',
  },
  'AWS::FSx::SnapmirrorPolicy': {
    kind: 'not-a-copy',
    evidence:
      'a SnapMirror policy; copies run between volumes the user declares',
  },
  'AWS::ODB::OdbNetwork': {
    kind: 'not-a-copy',
    evidence:
      'CrossRegionS3RestoreSources grants restore access; copies nothing',
  },
  'AWS::PaymentCryptography::Key': {
    kind: 'removed',
    evidence:
      'measured on #8546: the us-east-2 replica of a ReplicationRegions key went to DELETE_COMPLETE with the Cloud Control delete',
  },
  'AWS::SageMaker::EndpointConfig': {
    kind: 'not-a-copy',
    evidence:
      'CrossRegionTrafficConfig routes traffic; copies nothing',
  },
  'AWS::SecurityLake::DataLake': {
    kind: 'user-owned',
    evidence:
      'measured on #8558: ReplicationConfiguration.Regions copies into the rollup region\'s data lake bucket, which that region\'s declared DataLake owns; the delete leaves it (and its own region\'s resources, a DELETE_COMPANION_ROWS row)',
  },
  'AWS::Synthetics::Canary': {
    kind: 'removed',
    evidence:
      'measured on #8546: the Cloud Control delete removed the us-east-2 replica canary and its Lambda function',
  },
};
