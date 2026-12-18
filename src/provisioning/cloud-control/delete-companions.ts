import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { CloudWatchLogsClient, GetIntegrationCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  DescribeSecurityGroupRulesCommand,
  DescribeSecurityGroupsCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { DescribeDBInstancesCommand, RDSClient, type DBInstance } from '@aws-sdk/client-rds';
import {
  declaresBackupReplication,
  replicatedBackupsOf,
} from '../providers/rds/replicated-backups.js';
import { DescribeMountTargetsCommand, EFSClient } from '@aws-sdk/client-efs';
import { LambdaClient, ListLayerVersionsCommand } from '@aws-sdk/client-lambda';
import { RedshiftClient } from '@aws-sdk/client-redshift';
import { RedshiftServerlessClient } from '@aws-sdk/client-redshift-serverless';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { pasteableAwsCommand, type PasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  ECR_REPLICA_BILLING,
  ecrReplicaSurvivors,
  replicationRules,
  repositoryNames,
} from './ecr-replica-companions.js';
import {
  EFS_REPLICA_BILLING,
  efsReplicaOrder,
  efsReplicaSurvivors,
  everyDestinationDeclared,
  readEfsReplication,
} from './efs-replica-companions.js';
import { BLUE_GREEN_ROWS } from './blue-green-companions.js';
import { SECURITY_LAKE_ROWS } from './security-lake-companions.js';
import { SNAPSHOT_COPY_ROWS } from './snapshot-copy-companions.js';
import { withReadDeadline } from './companion-read-deadline.js';

/**
 * What an ORDINARY delete leaves in AWS that the service created on the
 * user's behalf (go-to-k/cdkd#8232). The failed-CREATE twin is
 * `remnant-companions.ts` (#7997), which deletes what it finds; this table
 * deletes nothing. CloudFormation's delete handler leaves these resources
 * too, so cdkd keeps parity and does not remove them, but the delete must not
 * be silent: once the resource is gone, nothing names them.
 *
 * Each row reads, BEFORE the delete, what identifies the survivors (the
 * delete erases that link) and, once the delete succeeded, the destroy or
 * deploy warns naming each one with the command that deletes it. Survivors
 * are addressed by an identity read from the resource itself, never by a
 * name prefix: a prefix would also match a live resource's companions.
 *
 * Only a listed type's delete makes these calls, so an ordinary deploy pays
 * nothing. A type joins when its ordinary delete is MEASURED to leave a
 * service-created resource; `scripts/cc-delete-companion-population.ts`
 * names the types still to measure.
 */

/** The narrow client surface a reader uses: one `send`, abortable. */
interface Sender {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

/** Clients in the Cloud Control client's region, built only when a row reads. */
export interface DeleteCompanionClients {
  cloudControl: Sender;
  logs: () => Sender;
  lambda: () => Sender;
  ec2: () => Sender;
  efs: () => Sender;
  rds: () => Sender;
  /** ECR in `region` (a replication destination may be another region). */
  ecrIn: (region: string) => Sender;
  /** Redshift and Redshift Serverless in `region` (a snapshot copy's region too). */
  redshiftIn: (region: string) => Sender;
  redshiftServerlessIn: (region: string) => Sender;
}

export interface DeleteCompanionDeps {
  /** The Cloud Control client's region, printed on every command. */
  region: string;
  clients: DeleteCompanionClients;
  /** The delete's secret masker, applied to every value a command names. */
  mask?: ((text: string) => string) | undefined;
  /** Aborted at the read's deadline, so no read outlives it. */
  signal?: AbortSignal | undefined;
}

/** One resource the delete leaves, and the commands that delete it, in order. */
export interface DeleteSurvivor {
  what: string;
  commands: readonly PasteableAwsCommand[];
}

/**
 * What a reader has found SO FAR. Readers fill it as they go, so a read that
 * fails or times out part-way keeps what it already identified.
 */
export interface CompanionSink {
  survivors: DeleteSurvivor[];
  /** What part of the read could not identify, each with how to find it. */
  unidentified: string[];
  /** What keeps costing, said once above the list. */
  billing?: string;
  /** An ordering the commands need, said once below the list. */
  order?: string;
  /** Survivors read only once the delete succeeded (replaces `survivors`). */
  after?: (signal?: AbortSignal) => Promise<readonly DeleteSurvivor[]>;
}

export interface CapturedCompanions {
  /** Survivors known before the delete, or read once it succeeded. */
  survivors: (signal?: AbortSignal) => Promise<readonly DeleteSurvivor[]>;
  unidentified?: readonly string[];
  billing: string;
  order?: string;
}

type CompanionReader = (
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
) => Promise<void>;

export interface DeleteCompanionRow {
  /** The service that creates the survivors, for the messages. */
  service: string;
  read: CompanionReader;
  /** How to find the survivors when the read failed (no ids to print). */
  findBy: (region: string) => string;
  /** The measurement that put the type here. */
  evidence: string;
  /**
   * The delete erases the link to the survivors BEFORE it can fail (EFS
   * deletes the replication, then the file system): a delete that fails or
   * is abandoned still warns, once, naming them, since a re-run reads nothing.
   */
  warnIfDeleteFails?: true;
  /**
   * For a type with an SDK provider: the properties that route it to Cloud
   * Control (its provider's `unhandledByDesign`), the only way a row's
   * delete reaches `CloudControlProvider`.
   */
  routedToCloudControlBy?: readonly string[];
  /**
   * The survivors are a same-service copy (a replication destination), the
   * #8546 population (`scripts/delete-copy-population.ts`).
   */
  namesSameServiceCopy?: true;
  /**
   * The survivors may be the user's own (an ECR destination repository of the
   * same name receives the copies too): the warning never says the service
   * created them, and asks to check each before deleting it.
   */
  survivorsMayBeTheUsers?: true;
}

function isNotFound(error: unknown): boolean {
  const errorName = (error as { name?: unknown } | null | undefined)?.name;
  return (
    !isWaitAbandonedError(error) &&
    (errorName === 'ResourceNotFoundException' || errorName === 'NotFound')
  );
}

function send(deps: DeleteCompanionDeps, client: Sender, command: unknown): Promise<unknown> {
  return client.send(command, deps.signal !== undefined ? { abortSignal: deps.signal } : undefined);
}

async function ccModel(
  deps: DeleteCompanionDeps,
  typeName: string,
  identifier: string
): Promise<Record<string, unknown> | undefined> {
  let response: { ResourceDescription?: { Properties?: unknown } };
  try {
    response = (await send(
      deps,
      deps.clients.cloudControl,
      new GetResourceCommand({ TypeName: typeName, Identifier: identifier })
    )) as typeof response;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const model = response.ResourceDescription?.Properties;
  return typeof model === 'string' ? (JSON.parse(model) as Record<string, unknown>) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * `AWS::Logs::Integration` (OPENSEARCH): measured on #8232. Cloud Control's
 * delete sends `DeleteIntegration` with `force: true` (CloudTrail
 * `invokedBy: cloudformation.amazonaws.com`); without `force` AWS refuses it
 * ("linked resources are not deleted"). After it, the collection, its
 * encryption, network, data-access and retention-lifecycle policies, and the
 * direct-query data source all remain, and the collection bills OCU hours.
 * The OpenSearch application stays too, but it is SHARED: CloudWatch Logs
 * reuses an existing one (measured), so it is named without a delete.
 */
async function logsIntegrationCompanions(
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  let response: {
    integrationDetails?: {
      openSearchIntegrationDetails?: {
        dataSource?: { dataSourceName?: string };
        application?: { applicationId?: string };
        collection?: { collectionArn?: string };
        encryptionPolicy?: { policyName?: string };
        networkPolicy?: { policyName?: string };
        accessPolicy?: { policyName?: string };
        lifecyclePolicy?: { policyName?: string };
      };
    };
  };
  try {
    response = (await send(
      deps,
      deps.clients.logs(),
      new GetIntegrationCommand({ integrationName: physicalId })
    )) as typeof response;
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  const details = response.integrationDetails?.openSearchIntegrationDetails;
  if (details === undefined) return;
  sink.billing =
    'the OpenSearch Serverless collection keeps billing OpenSearch Compute Unit (OCU) hours until it is deleted';
  sink.order =
    'Delete the data source and the collection first, and the policies once the collection is gone.';
  const cmd = pasteableAwsCommand(deps.mask);
  const region = deps.region;
  const dataSource = str(details.dataSource?.dataSourceName);
  if (dataSource !== undefined) {
    sink.survivors.push({
      what: `OpenSearch direct-query data source ${dataSource}`,
      commands: [
        cmd`aws opensearch delete-direct-query-data-source --data-source-name ${dataSource} --region ${region}`,
      ],
    });
  }
  const collectionArn = str(details.collection?.collectionArn);
  const collectionId = collectionArn?.match(/:collection\/([a-z0-9]+)$/)?.[1];
  if (collectionId !== undefined) {
    sink.survivors.push({
      what: `OpenSearch Serverless collection ${collectionId}`,
      commands: [
        cmd`aws opensearchserverless delete-collection --id ${collectionId} --region ${region}`,
      ],
    });
  }
  const policy = (
    what: string,
    name: string | undefined,
    command: (n: string) => PasteableAwsCommand
  ): void => {
    if (name !== undefined)
      sink.survivors.push({ what: `${what} ${name}`, commands: [command(name)] });
  };
  policy(
    'OpenSearch Serverless encryption policy',
    str(details.encryptionPolicy?.policyName),
    (n) =>
      cmd`aws opensearchserverless delete-security-policy --type encryption --name ${n} --region ${region}`
  );
  policy(
    'OpenSearch Serverless network policy',
    str(details.networkPolicy?.policyName),
    (n) =>
      cmd`aws opensearchserverless delete-security-policy --type network --name ${n} --region ${region}`
  );
  policy(
    'OpenSearch Serverless data access policy',
    str(details.accessPolicy?.policyName),
    (n) =>
      cmd`aws opensearchserverless delete-access-policy --type data --name ${n} --region ${region}`
  );
  policy(
    'OpenSearch Serverless lifecycle policy',
    str(details.lifecyclePolicy?.policyName),
    (n) =>
      cmd`aws opensearchserverless delete-lifecycle-policy --type retention --name ${n} --region ${region}`
  );
  // The application is SHARED: CloudWatch Logs reuses an existing one, and
  // other OpenSearch UI users may hold it. It is named, never with a delete
  // command, and not at all when the template declares it (CloudFormation
  // spells the property `ApplicationARN`).
  const declaredApplication = (
    (properties?.['ResourceConfig'] as Record<string, unknown> | undefined)?.[
      'OpenSearchResourceConfig'
    ] as Record<string, unknown> | undefined
  )?.['ApplicationARN'];
  const applicationId = str(details.application?.applicationId);
  if (applicationId !== undefined && declaredApplication === undefined) {
    sink.survivors.push({
      what:
        `OpenSearch application ${applicationId}, which may be shared (CloudWatch Logs reuses ` +
        `an existing one); cdkd prints no delete for it`,
      commands: [],
    });
  }
}

/**
 * `AWS::SageMaker::Domain`: measured on #7126 (`tests/integration/
 * sagemaker-domain-vpc`). After the Cloud Control delete the home EFS file
 * system (with its mount targets) and the two NFS security groups SageMaker
 * made for the domain remain: `DeleteDomain`'s `RetentionPolicy` defaults to
 * `Retain`, and `DeleteResource` cannot carry it. The groups are named for
 * the domain id, which SageMaker mints per domain, and each references the
 * other, so their rules go first. Each read adds to the sink as soon as it
 * answers: a later read that fails or times out keeps what came before.
 */
async function sageMakerDomainCompanions(
  physicalId: string,
  _properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  const model = await ccModel(deps, 'AWS::SageMaker::Domain', physicalId);
  if (model === undefined) return;
  const domainId = str(model['DomainId']) ?? physicalId;
  if (!/^d-[a-z0-9]+$/.test(domainId)) return;
  const efsId = str(model['HomeEfsFileSystemId']);
  const vpcId = str(model['VpcId']);
  const cmd = pasteableAwsCommand(deps.mask);
  const region = deps.region;
  sink.billing = 'the EFS file system keeps billing for the data it stores until it is deleted';
  sink.order =
    'Delete the mount targets, then the file system once they are gone; revoke the group rules, then delete the groups.';
  if (efsId !== undefined) {
    // Named before its mount targets are read, so a failed or unfinished
    // read still names the file system.
    const efs: DeleteSurvivor = {
      what: `EFS file system ${efsId} (the domain's home directories)`,
      commands: [cmd`aws efs delete-file-system --file-system-id ${efsId} --region ${region}`],
    };
    sink.survivors.push(efs);
    try {
      const mounts = (await send(
        deps,
        deps.clients.efs(),
        new DescribeMountTargetsCommand({ FileSystemId: efsId })
      )) as { MountTargets?: Array<{ MountTargetId?: string }> };
      const first: PasteableAwsCommand[] = [];
      for (const mount of mounts.MountTargets ?? []) {
        const id = str(mount.MountTargetId);
        if (id !== undefined) {
          first.push(cmd`aws efs delete-mount-target --mount-target-id ${id} --region ${region}`);
        }
      }
      efs.commands = [...first, ...efs.commands];
    } catch (error) {
      sink.unidentified.push(
        `the mount targets of ${efsId} (${describeAwsFailure(error).summary}); list them with ` +
          cmd`aws efs describe-mount-targets --file-system-id ${efsId} --region ${region}`.render()
      );
    }
  }
  const groupNames = [
    `security-group-for-inbound-nfs-${domainId}`,
    `security-group-for-outbound-nfs-${domainId}`,
  ];
  let groupIds: string[];
  try {
    const groups = (await send(
      deps,
      deps.clients.ec2(),
      new DescribeSecurityGroupsCommand({
        Filters: [
          { Name: 'group-name', Values: groupNames },
          ...(vpcId !== undefined ? [{ Name: 'vpc-id', Values: [vpcId] }] : []),
        ],
      })
    )) as { SecurityGroups?: Array<{ GroupId?: string; GroupName?: string }> };
    groupIds = (groups.SecurityGroups ?? [])
      .filter((g) => g.GroupName !== undefined && groupNames.includes(g.GroupName))
      .map((g) => str(g.GroupId))
      .filter((id): id is string => id !== undefined);
  } catch (error) {
    sink.unidentified.push(
      `the NFS security groups ${groupNames.join(' and ')} (${describeAwsFailure(error).summary}); ` +
        `find them with ` +
        cmd`aws ec2 describe-security-groups --region ${region}`.render()
    );
    return;
  }
  if (groupIds.length === 0) return;
  // Named before their rules are read, so a failed or unfinished rule read
  // still names the groups.
  const groupsSurvivor: DeleteSurvivor = {
    what: `security groups ${groupIds.join(', ')} (NFS, made for the domain)`,
    commands: groupIds.map(
      (groupId) => cmd`aws ec2 delete-security-group --group-id ${groupId} --region ${region}`
    ),
  };
  sink.survivors.push(groupsSurvivor);
  try {
    const rules = (await send(
      deps,
      deps.clients.ec2(),
      new DescribeSecurityGroupRulesCommand({
        Filters: [{ Name: 'group-id', Values: groupIds }],
      })
    )) as {
      SecurityGroupRules?: Array<{
        SecurityGroupRuleId?: string;
        GroupId?: string;
        IsEgress?: boolean;
        ReferencedGroupInfo?: { GroupId?: string };
      }>;
    };
    // Every cross-reference of BOTH groups is revoked before EITHER is
    // deleted: a group another group's rule names cannot be deleted.
    const revokes: PasteableAwsCommand[] = [];
    for (const rule of rules.SecurityGroupRules ?? []) {
      const ruleId = str(rule.SecurityGroupRuleId);
      const groupId = rule.GroupId;
      const peer = rule.ReferencedGroupInfo?.GroupId;
      if (groupId === undefined || !groupIds.includes(groupId) || ruleId === undefined) continue;
      if (peer === undefined || peer === groupId || !groupIds.includes(peer)) continue;
      revokes.push(
        rule.IsEgress === true
          ? cmd`aws ec2 revoke-security-group-egress --group-id ${groupId} --security-group-rule-ids ${ruleId} --region ${region}`
          : cmd`aws ec2 revoke-security-group-ingress --group-id ${groupId} --security-group-rule-ids ${ruleId} --region ${region}`
      );
    }
    groupsSurvivor.commands = [...revokes, ...groupsSurvivor.commands];
  } catch (error) {
    sink.unidentified.push(
      `the rules of ${groupIds.join(' and ')}, which may reference each other and must be revoked ` +
        `first (${describeAwsFailure(error).summary}); list them with ` +
        cmd`aws ec2 describe-security-group-rules --filters Name=group-id,Values=${groupIds.join(',')} --region ${region}`.render()
    );
  }
}

/**
 * `AWS::Synthetics::Canary`: measured on #8232. A canary on a runtime that
 * publishes its code as a layer (`Code.SourceLocationArn`; puppeteer up to
 * 10.0) gets a new layer version per code update. The Cloud Control delete
 * removes the backing function and the CURRENT layer version only; every
 * earlier version stays. They are read AFTER the delete (`ListLayerVersions`
 * on the layer Synthetics named `cwsyn-<name>-<canary Id>`; the Id is minted
 * per canary), so only what is left is named.
 */
async function canaryCompanions(
  physicalId: string,
  _properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  const model = await ccModel(deps, 'AWS::Synthetics::Canary', physicalId);
  if (model === undefined) return;
  const id = str(model['Id']);
  const layerArn = str(
    (model['Code'] as Record<string, unknown> | undefined)?.['SourceLocationArn']
  );
  if (
    id === undefined ||
    layerArn === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  ) {
    return;
  }
  const layerName = `cwsyn-${physicalId}-${id}`;
  // The layer the canary records must be the one named for it; any other
  // spelling is one cdkd has not measured, so it names nothing.
  if (!layerArn.includes(`:layer:${layerName}:`)) return;
  const cmd = pasteableAwsCommand(deps.mask);
  const region = deps.region;
  sink.billing = 'each layer version is kept as Lambda code storage until it is deleted';
  // After the delete, under the report's own deadline signal (never the pre-delete read's).
  const lambda = deps.clients.lambda();
  sink.after = async (signal) => {
    const versions: number[] = [];
    let marker: string | undefined;
    do {
      let page: { LayerVersions?: Array<{ Version?: number }>; NextMarker?: string };
      try {
        page = (await lambda.send(
          new ListLayerVersionsCommand({ LayerName: layerName, Marker: marker }),
          signal !== undefined ? { abortSignal: signal } : undefined
        )) as typeof page;
      } catch (error) {
        if (isNotFound(error)) break;
        throw error;
      }
      for (const v of page.LayerVersions ?? []) {
        if (v.Version !== undefined) versions.push(v.Version);
      }
      marker = page.NextMarker;
    } while (marker);
    return versions.map((version) => ({
      what: `Lambda layer ${layerName} version ${version}`,
      commands: [
        cmd`aws lambda delete-layer-version --layer-name ${layerName} --version-number ${String(version)} --region ${region}`,
      ],
    }));
  };
}

/**
 * `AWS::EFS::FileSystem` (replication source): measured on #8546. Read
 * before the delete, which removes the replication and with it the only
 * link from the source to its destination.
 */
async function efsReplicaCompanions(
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  if (everyDestinationDeclared(properties)) return;
  const read = await readEfsReplication(deps.clients.efs(), physicalId, deps.signal);
  const found = efsReplicaSurvivors(read, physicalId, properties, deps.region, deps.mask);
  if (found.survivors.length === 0 && found.unidentified.length === 0) return;
  sink.billing = EFS_REPLICA_BILLING;
  if (found.survivors.length > 0) sink.order = efsReplicaOrder(found.survivors);
  for (const s of found.survivors) sink.survivors.push({ what: s.what, commands: s.commands });
  sink.unidentified.push(...found.unidentified);
}

/**
 * `AWS::RDS::DBInstance` on the Cloud Control route (a template property
 * routes it there, and the delete is not handed to the SDK provider):
 * measured on #8546 (`providers/rds/replicated-backups.ts`, the SDK route's
 * twin). The replicated automated backups stay `retained` in the other region.
 */
async function rdsReplicatedBackupCompanions(
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  // Only a record declaring a replication region pays the describe, as on the
  // SDK route (`instance-delete.ts`): an ordinary delete makes no extra call.
  // A replication started outside the template is not read here.
  if (!declaresBackupReplication(properties)) return;
  let response: { DBInstances?: DBInstance[] };
  try {
    response = (await send(
      deps,
      deps.clients.rds(),
      new DescribeDBInstancesCommand({ DBInstanceIdentifier: physicalId })
    )) as typeof response;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault') return;
    throw error;
  }
  const backups = replicatedBackupsOf(response.DBInstances?.[0]);
  if (backups.length === 0) return;
  const cmd = pasteableAwsCommand(deps.mask);
  sink.billing =
    'the replicated automated backups keep billing for their storage until they are deleted';
  for (const b of backups) {
    sink.survivors.push({
      what: `the automated backups RDS replicated to ${b.region} (kept as retained backups)`,
      commands: [
        cmd`aws rds delete-db-instance-automated-backup --db-instance-automated-backups-arn ${b.arn} --region ${b.region}`,
      ],
    });
  }
}

/**
 * `AWS::ECR::ReplicationConfiguration`: measured on #8546 (see
 * `ecr-replica-companions.ts`). The rules are read before the delete empties
 * them; the destination repositories after nothing else links them.
 */
async function ecrReplicaCompanions(
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  const model =
    (await ccModel(deps, 'AWS::ECR::ReplicationConfiguration', physicalId)) ?? properties;
  const rules = replicationRules(model);
  if (rules.length === 0) return;
  const source = await repositoryNames(deps.clients.ecrIn(deps.region), deps.signal);
  sink.billing = ECR_REPLICA_BILLING;
  const found = await ecrReplicaSurvivors(
    rules,
    physicalId,
    source,
    (region) => repositoryNames(deps.clients.ecrIn(region), deps.signal),
    deps.mask
  );
  sink.survivors.push(...found.survivors);
  sink.unidentified.push(...found.unidentified);
}

/**
 * The types whose ordinary delete is MEASURED to leave a service-created
 * resource. `tests/unit/provisioning/cc-delete-companion-population-8232.test.ts`
 * fails when a type of the population has neither a row here, a
 * {@link DELETE_LEAVES_NOTHING} verdict, nor a line in the unreviewed baseline.
 */
/** The find-it hints' commands, through the same gate as every printed command. */
const hint = pasteableAwsCommand();

export const DELETE_COMPANION_ROWS: Readonly<Record<string, DeleteCompanionRow>> = {
  'AWS::Logs::Integration': {
    service: 'CloudWatch Logs',
    read: logsIntegrationCompanions,
    findBy: (region) =>
      `list the collections (${hint`aws opensearchserverless list-collections --region ${region}`.render()}) and ` +
      `read each one's tags (${hint`aws opensearchserverless list-tags-for-resource --resource-arn COLLECTION_ARN --region ${region}`.render()}): ` +
      `CloudWatch Logs tags the collection it created ` +
      `CloudWatchOpenSearchIntegration=Dashboards, and names its policies and data source with ` +
      `the same suffix`,
    evidence:
      '#8232: CloudTrail DeleteIntegration force=true, collection + 4 policies + data source left',
  },
  'AWS::SageMaker::Domain': {
    service: 'SageMaker',
    read: sageMakerDomainCompanions,
    findBy: (region) =>
      `the domain's home EFS file system and the security groups named ` +
      `security-group-for-inbound-nfs-<domain id> and security-group-for-outbound-nfs-<domain id> ` +
      `(${hint`aws ec2 describe-security-groups --region ${region}`.render()})`,
    evidence:
      '#7126: home EFS and both NFS security groups left (tests/integration/sagemaker-domain-vpc)',
  },
  'AWS::Synthetics::Canary': {
    service: 'Synthetics',
    read: canaryCompanions,
    findBy: (region) =>
      `the canary's earlier code layer versions (${hint`aws lambda list-layers --region ${region}`.render()}; ` +
      `Synthetics names the layer cwsyn-<canary name>-<canary Id>)`,
    evidence: '#8232: Cloud Control delete after a code update left layer version 1 of 2',
  },
  'AWS::EFS::FileSystem': {
    service: 'EFS',
    read: efsReplicaCompanions,
    findBy: (region) =>
      `the replication destination file system (${hint`aws efs describe-file-systems --region ${region}`.render()}, ` +
      `and the destination region's): EFS names no link to the source once the replication is gone`,
    evidence:
      '#8546: CloudTrail DeleteReplicationConfiguration then DeleteFileSystem on both Cloud Control ' +
      'and CloudFormation; the destination file system left in its region',
    warnIfDeleteFails: true,
    routedToCloudControlBy: ['ReplicationConfiguration'],
    namesSameServiceCopy: true,
  },
  'AWS::ECR::ReplicationConfiguration': {
    service: 'ECR',
    read: ecrReplicaCompanions,
    findBy: (region) =>
      `the repositories replication created in each destination region ` +
      `(${hint`aws ecr describe-repositories --region ${region}`.render()}, with the destination's --region): ` +
      `ECR names them as the source repositories`,
    evidence:
      '#8546: Cloud Control delete put an empty configuration; the replicated repository and its image stayed',
    // The delete only empties the configuration: a failed attempt changed nothing.
    namesSameServiceCopy: true,
    // Nothing records when replication began, so a same-named repository
    // cannot be told from one replication created.
    survivorsMayBeTheUsers: true,
  },
  'AWS::RDS::DBInstance': {
    service: 'RDS',
    read: rdsReplicatedBackupCompanions,
    findBy: (region) =>
      `the retained automated backups in the replication region ` +
      `(${hint`aws rds describe-db-instance-automated-backups --region ${region}`.render()}, with that region's --region)`,
    evidence:
      '#8546: DeleteDBInstance (SkipFinalSnapshot, DeleteAutomatedBackups unset) left the us-east-2 replicated backups retained; the managed master secret went with it',
    routedToCloudControlBy: ['Domain', 'DBSecurityGroups', 'TdeCredentialArn'],
    namesSameServiceCopy: true,
  },
  ...SNAPSHOT_COPY_ROWS,
  ...BLUE_GREEN_ROWS,
  ...SECURITY_LAKE_ROWS,
};

/**
 * Types of the population whose ordinary delete was measured to leave
 * nothing the service created, keyed by type, valued by the evidence.
 */
export const DELETE_LEAVES_NOTHING: Readonly<Record<string, string>> = {
  'AWS::DocDB::DBCluster':
    '#8543: Cloud Control delete of a cluster created with ManageMasterUserPassword sent ' +
    'DeleteDBCluster with SkipFinalSnapshot; no snapshot was left and the rds! secret was ' +
    'deleted outright with the cluster',
  'AWS::ElasticLoadBalancingV2::TargetGroup':
    '#8543: Cloud Control delete of a QUIC target group with QuicCidEncryptionEnabled; ' +
    'Elastic Load Balancing scheduled its elasticloadbalancing-nlb! secret for deletion with it',
};

interface Logger {
  debug(message: string): void;
  warn(message: string): void;
}

/**
 * What the pre-delete read found: the survivors, or that it could not
 * identify them (said only once the delete succeeded).
 */
export type CompanionCapture =
  | { kind: 'identified'; captured: CapturedCompanions; region: string }
  | { kind: 'unidentified'; summary: string; region: string };

/**
 * How long a failed attempt's read is reused by the next attempt: past the
 * engine's whole retry schedule (`withRetry`, eight backoffs of at most 8 s),
 * so a retry reuses it and a later, separate delete reads again.
 */
export const COMPANION_RETRY_REUSE_MS = 5 * 60_000;

/** The bound on the whole pre-delete read, so a hanging read cannot eat the delete's own wait. */
export const COMPANION_READ_TIMEOUT_MS = 30_000;

/**
 * Reads what the delete will leave, before it runs. Never throws and never
 * warns. A read that fails or misses its deadline keeps what it already
 * identified, with a "not identified" note for the rest; one that identified
 * nothing answers `unidentified`, reported after the delete. `undefined`
 * when the type has no row or the read found nothing. At the deadline the
 * pending reads are aborted.
 */
export async function captureDeleteCompanions(
  resourceType: string,
  physicalId: string,
  logicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: () => Promise<DeleteCompanionDeps>,
  logger: Logger,
  regionHint: string,
  timeoutMs = COMPANION_READ_TIMEOUT_MS
): Promise<CompanionCapture | undefined> {
  const row = DELETE_COMPANION_ROWS[resourceType];
  if (row === undefined) return undefined;
  const sink: CompanionSink = { survivors: [], unidentified: [] };
  const controller = new AbortController();
  let region = regionHint;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: string | undefined;
  try {
    const read = (async () => {
      const resolved = await deps();
      region = resolved.region;
      await row.read(physicalId, properties, { ...resolved, signal: controller.signal }, sink);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`the read did not answer within ${timeoutMs / 1000}s`)),
        timeoutMs
      );
      (timer as { unref?: () => void }).unref?.();
    });
    await Promise.race([read, timeout]);
  } catch (error) {
    const described = describeAwsFailure(error);
    logger.debug(
      safeMsg`The pre-delete read of what ${row.service} created for ${logicalId} failed: ${described.detail}`
    );
    failure = described.summary;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
  const found =
    sink.survivors.length > 0 || sink.unidentified.length > 0 || sink.after !== undefined;
  if (failure !== undefined && !found) return { kind: 'unidentified', summary: failure, region };
  if (!found || sink.billing === undefined) return undefined;
  const unidentified = [...sink.unidentified];
  if (failure !== undefined) {
    unidentified.push(`anything the unfinished read missed (${failure}); ${row.findBy(region)}`);
  }
  // Copied now: a read still settling after its deadline cannot change it.
  const survivors = sink.survivors.map((s) => ({ ...s, commands: [...s.commands] }));
  const after = sink.after;
  return {
    kind: 'identified',
    region,
    captured: {
      survivors: after ?? (() => Promise.resolve(survivors)),
      unidentified,
      billing: sink.billing,
      ...(sink.order !== undefined && { order: sink.order }),
    },
  };
}

/**
 * Warns naming each survivor and the commands that delete it, or how to
 * find them, once the delete succeeded. Never throws. A failed attempt's
 * twin is {@link reportFailedDeleteCompanions}.
 */
export async function reportDeleteCompanions(
  capture: CompanionCapture,
  resourceType: string,
  logicalId: string,
  logger: Logger,
  timeoutMs = COMPANION_READ_TIMEOUT_MS
): Promise<void> {
  const row = DELETE_COMPANION_ROWS[resourceType];
  if (row === undefined) return;
  const service = row.service;
  if (capture.kind === 'unidentified') {
    logger.warn(
      safeMsg`Deleted ${logicalId} (${resourceType}), but could not read beforehand what ${service} ` +
        safeMsg`created for it (${capture.summary}), so cdkd cannot name what the delete leaves in ` +
        safeMsg`AWS, as CloudFormation's delete does; what is left can keep billing. To find it, ` +
        safeMsg`${asIsMessage(row.findBy(capture.region))}.`
    );
    return;
  }
  const captured = capture.captured;
  let survivors: readonly DeleteSurvivor[];
  try {
    survivors = await withReadDeadline((s) => captured.survivors(s), timeoutMs);
  } catch (error) {
    logger.warn(
      safeMsg`Deleted ${logicalId} (${resourceType}), but could not list what ${service} left ` +
        safeMsg`for it in AWS (${describeAwsFailure(error).summary}). To find it, ` +
        safeMsg`${asIsMessage(row.findBy(capture.region))}.`
    );
    return;
  }
  const unidentified = captured.unidentified ?? [];
  if (survivors.length === 0 && unidentified.length === 0) {
    logger.debug(safeMsg`Deleted ${logicalId}; nothing ${service} created for it remains`);
    return;
  }
  const lines = survivorLines(survivors, unidentified);
  if (row.survivorsMayBeTheUsers === true) {
    logger.warn(
      safeMsg`Deleted ${logicalId} (${resourceType}), but resources ${service} may have created ` +
        safeMsg`for it stay in AWS, as CloudFormation's delete leaves them; cdkd does not delete ` +
        safeMsg`them, and ${captured.billing}. Each may also be one of yours: check it before ` +
        safeMsg`deleting it:\n` +
        safeMsg`${asIsMessage(lines.join('\n'))}` +
        (captured.order !== undefined ? safeMsg`\n  ${captured.order}` : '')
    );
    return;
  }
  logger.warn(
    safeMsg`Deleted ${logicalId} (${resourceType}), but ${service} created resources for it that ` +
      safeMsg`the delete leaves in AWS, as CloudFormation's delete does; cdkd does not delete them, ` +
      safeMsg`and ${captured.billing}. Delete them yourself if nothing else uses them:\n` +
      // Each line is built by `safeMsg` above; only cdkd's own breaks join them.
      safeMsg`${asIsMessage(lines.join('\n'))}` +
      (captured.order !== undefined ? safeMsg`\n  ${captured.order}` : '')
  );
}

/**
 * go-to-k/cdkd#8546: the success of a retry whose failed attempt already
 * named the survivors: says the delete is done and points at that list,
 * rather than printing it twice.
 */
export function reportDeleteCompanionsNamedEarlier(
  resourceType: string,
  logicalId: string,
  logger: Logger
): void {
  const row = DELETE_COMPANION_ROWS[resourceType];
  if (row === undefined) return;
  logger.warn(
    safeMsg`Deleted ${logicalId} (${resourceType}) on a retry; what ${row.service} created for it ` +
      safeMsg`stays in AWS, as named in the warning of the failed attempt above.`
  );
}

function survivorLines(
  survivors: readonly DeleteSurvivor[],
  unidentified: readonly string[]
): string[] {
  return [
    ...survivors.map(
      (s) =>
        safeMsg`  - ${s.what}` +
        (s.commands.length > 0 ? ':' : '') +
        s.commands.map((c) => safeMsg`\n      ${c.render()}`).join('')
    ),
    ...unidentified.map((u) => safeMsg`  - not identified: ${u}`),
  ];
}

/**
 * go-to-k/cdkd#8546: the delete failed or was abandoned, possibly after it
 * removed the only link to the survivors (EFS deletes the replication
 * first), so a re-run reads nothing. Names them now, as known before the
 * delete. Only a pre-delete list: an after-the-delete read cannot run here.
 * Answers whether it printed anything, so a retry's success names the
 * survivors itself when it did not.
 */
export async function reportFailedDeleteCompanions(
  capture: CompanionCapture,
  resourceType: string,
  logicalId: string,
  logger: Logger,
  failure: string,
  timeoutMs = COMPANION_READ_TIMEOUT_MS
): Promise<boolean> {
  const row = DELETE_COMPANION_ROWS[resourceType];
  if (row === undefined) return false;
  const service = row.service;
  if (capture.kind === 'unidentified') {
    logger.warn(
      safeMsg`An attempt to delete ${logicalId} (${resourceType}) failed (${failure}), and cdkd ` +
        safeMsg`could not read beforehand what ${service} created for it (${capture.summary}). ` +
        safeMsg`The delete may already have removed what links it to them, so a re-run cannot ` +
        safeMsg`name them; what is left can keep billing. To find it, ` +
        safeMsg`${asIsMessage(row.findBy(capture.region))}.`
    );
    return true;
  }
  const captured = capture.captured;
  let survivors: readonly DeleteSurvivor[];
  try {
    survivors = await withReadDeadline((s) => captured.survivors(s), timeoutMs);
  } catch {
    survivors = [];
  }
  const unidentified = captured.unidentified ?? [];
  if (survivors.length === 0 && unidentified.length === 0) return false;
  logger.warn(
    safeMsg`An attempt to delete ${logicalId} (${resourceType}) failed (${failure}). It may ` +
      safeMsg`already have removed what links it to resources ${service} created for it, so a ` +
      safeMsg`re-run cannot name them: they stay in AWS once ${logicalId} is deleted, as ` +
      safeMsg`CloudFormation's delete leaves them; cdkd does not delete them, and ` +
      safeMsg`${captured.billing}. Delete them yourself, once ${logicalId} is gone, if nothing ` +
      safeMsg`else uses them:\n` +
      safeMsg`${asIsMessage(survivorLines(survivors, unidentified).join('\n'))}` +
      (captured.order !== undefined ? safeMsg`\n  ${captured.order}` : '')
  );
  return true;
}

/**
 * Builds the clients a row reads with FROM the Cloud Control client's own
 * resolved credentials and region, so the read is by construction the same
 * identity and region as the delete. cdkd runs per-stack AWS scopes, so the
 * ACTIVE clients (`ambientClientDefaults()`) can belong to another stack's
 * scope; the rest of the ambient config (proxy, user agent) still applies.
 */
export async function defaultDeleteCompanionDeps(
  cloudControl: Sender & {
    config: { region: () => Promise<string>; credentials?: unknown };
  }
): Promise<DeleteCompanionDeps> {
  const region = canonicalizeRegion((await cloudControl.config.region())?.trim());
  if (region === undefined || region === '') {
    throw new Error("could not resolve the Cloud Control client's region");
  }
  const credentials = cloudControl.config.credentials as
    | ReturnType<typeof ambientClientDefaults>['credentials']
    | undefined;
  if (credentials === undefined) {
    throw new Error("could not read the Cloud Control client's credentials");
  }
  const lazy = <T>(make: () => T): (() => T) => {
    let client: T | undefined;
    return () => (client ??= make());
  };
  const perRegion = <T>(make: (r: string) => T): ((r: string) => T) => {
    const byRegion = new Map<string, T>();
    return (r) => byRegion.get(r) ?? byRegion.set(r, make(r)).get(r)!;
  };
  return {
    region,
    clients: {
      cloudControl,
      logs: lazy(
        () => new CloudWatchLogsClient({ ...ambientClientDefaults(), credentials, region })
      ),
      lambda: lazy(() => new LambdaClient({ ...ambientClientDefaults(), credentials, region })),
      ec2: lazy(() => new EC2Client({ ...ambientClientDefaults(), credentials, region })),
      efs: lazy(() => new EFSClient({ ...ambientClientDefaults(), credentials, region })),
      rds: lazy(() => new RDSClient({ ...ambientClientDefaults(), credentials, region })),
      ecrIn: perRegion(
        (r) => new ECRClient({ ...ambientClientDefaults(), credentials, region: r })
      ),
      redshiftIn: perRegion(
        (r) => new RedshiftClient({ ...ambientClientDefaults(), credentials, region: r })
      ),
      redshiftServerlessIn: perRegion(
        (r) => new RedshiftServerlessClient({ ...ambientClientDefaults(), credentials, region: r })
      ),
    },
  };
}
