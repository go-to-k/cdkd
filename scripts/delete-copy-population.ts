/**
 * go-to-k/cdkd#8546: the types whose create may make a SAME-SERVICE COPY of
 * the resource (a replica, a replication destination, a multi-region peer)
 * that its delete can leave behind. #8232's population
 * (`cc-delete-companion-population.ts`) reads only creations in ANOTHER
 * service, so an EFS replication destination never became a candidate.
 *
 * Read off the schema captures `tests/fixtures/cfn-{create,update}-handler-actions.json`,
 * `cfn-registry-property-shapes.json` and `cfn-registry-scalar-types.json`:
 * a type is in the population when its CREATE or UPDATE handler holds an
 * action that copies (`Replicate*`, `Copy*`) or that creates, puts, adds,
 * associates, starts, updates or enables something named a replica, a
 * replication, a copy (`CreateSnapshotCopyConfiguration`), a multi-region or
 * global resource, or a cross-region one; or when its schema declares a
 * property asking for a copy ({@link isCopyProperty}). The filters are a
 * candidate filter, not proof: a matched type may be a declared copy itself,
 * or name a replication it does not copy, so every type needs a verdict.
 *
 * Each type of the population has one: a `DELETE_COMPANION_ROWS` row
 * (`src/provisioning/cloud-control/delete-companions.ts`), an entry of
 * {@link DELETE_COPY_VERDICTS}, or a line of
 * `scripts/delete-copy-unreviewed-baseline.txt`, which only shrinks
 * (`tests/unit/provisioning/delete-copy-population-8546.test.ts`).
 */

const COPY_VERB = /^(?:Replicate|Copy)/;
const WRITE_VERB = /^(?:Create|Put|Add|Associate|Start|Update|Enable)/;
const COPY_NOUN = /Replica|Copy|MultiRegion|Global|CrossRegion/;

/** Whether one IAM action (`service:Action`) may make a copy. */
export function isCopyAction(action: string): boolean {
  const name = action.split(':')[1] ?? '';
  if (COPY_VERB.test(name)) return true;
  const verb = WRITE_VERB.exec(name)?.[0];
  return verb !== undefined && COPY_NOUN.test(name.slice(verb.length));
}

/**
 * A schema property that asks the service for a copy: a replica, a
 * replication, a cross-region copy, a snapshot copy, a copy action or a
 * destination region. Matched on the LAST path segment.
 */
const COPY_PROPERTY = /Replica|Replication|CrossRegion|SnapshotCopy|CopyAction|DestinationRegion/;

/** Segments the pattern matches that only REPORT or size a copy, never ask for one. */
const NOT_A_COPY_PROPERTY = new Set([
  'ReplicationStatus',
  'ReplicationFactor',
  'ReplicaStatus',
  'ReplicationState',
  // A count or a switch for replicas inside the same resource, deleted with it.
  'NumReplicasPerShard',
  'ReplicaCount',
  'StandbyReplicas',
  // A reference to a replication group, not a copy (`ElastiCache::Snapshot`).
  'ReplicationGroupId',
  'ReplicationGroupDescription',
]);

/** Whether a property path's last segment asks for a copy. */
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

/**
 * Every type in the population, with WHY (`create:<action>`,
 * `update:<action>`, `property:<path>`), sorted. Three filters: the create
 * handler's copy actions, the update handler's (a copy a property adds after
 * the create), and the schema's copy properties (a copy the service makes
 * later, asynchronously, or through an action the filters cannot spell:
 * `Redshift::Cluster`'s `DestinationRegion`). Throws on an empty capture: a
 * population read from nothing would pass every check.
 */
export function deleteCopyPopulation(
  createActionsJson: string,
  updateActionsJson: string,
  /** Captures keyed `types` -> property path -> anything: object/array shapes and scalar types. */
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

/** Why a type of the population leaves no service-created copy unnamed. */
export type CopyVerdictKind =
  /** The copy is a resource the template declares (the type itself, or a sibling resource). */
  | 'declared'
  /** The type's delete removes the copy. */
  | 'removed'
  /** The copy lands in a resource the user owns and declares (S3 replication's bucket). */
  | 'user-owned'
  /** The matched action names the type's own resource, not a copy of it. */
  | 'not-a-copy'
  /** The copy is in another service: #8232's population owns its verdict. */
  | 'cross-service'
  /**
   * Copies a schedule makes AFTER the create, kept on purpose with the
   * originals it also makes (backups, snapshots): data the user keeps.
   */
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
