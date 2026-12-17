/**
 * go-to-k/cdkd#8546: the types whose create may make a SAME-SERVICE COPY of
 * the resource (a replica, a replication destination, a multi-region peer)
 * that its delete can leave behind. #8232's population
 * (`cc-delete-companion-population.ts`) reads only creations in ANOTHER
 * service, so an EFS replication destination never became a candidate.
 *
 * Read off the schema capture `tests/fixtures/cfn-create-handler-actions.json`:
 * a type is in the population when its CREATE handler holds an action that
 * copies (`Replicate*`, `Copy*`) or that creates, puts, adds, associates,
 * starts, updates or enables something named a replica, a replication, a
 * copy (`CreateSnapshotCopyConfiguration`), a multi-region or global
 * resource, or a cross-region one. The verbs are a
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
 * Every type of the capture in the population, with its copy actions,
 * sorted. Throws on an empty capture: a population read from nothing would
 * pass every check.
 */
export function deleteCopyPopulation(createActionsJson: string): Map<string, readonly string[]> {
  const creates = (JSON.parse(createActionsJson) as { createActions?: Record<string, unknown> })
    .createActions;
  if (creates === undefined || Object.keys(creates).length === 0) {
    throw new Error('cfn-create-handler-actions.json lists no createActions');
  }
  const out = new Map<string, readonly string[]>();
  for (const type of Object.keys(creates).sort()) {
    const actions = creates[type];
    const copies = (Array.isArray(actions) ? (actions as unknown[]) : [])
      .filter((a): a is string => typeof a === 'string' && isCopyAction(a))
      .sort();
    if (copies.length > 0) out.set(type, copies);
  }
  return out;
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
  | 'cross-service';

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
      'the delete handler deletes every replica table (dynamodb:DeleteTable); the MRSC case is go-to-k/cdkd#8541',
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
  'AWS::RDS::Deployment': {
    kind: 'removed',
    evidence:
      'the delete handler holds rds:DeleteDBInstance, DeleteDBCluster and DeleteGlobalCluster for what it created',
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
      'the delete removes every ReplicaRegions replica (secretsmanager:RemoveRegionsFromReplication), CloudFormation and cdkd alike',
  },
};
