import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { CloudWatchLogsClient, GetIntegrationCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  DescribeSecurityGroupRulesCommand,
  DescribeSecurityGroupsCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import { DescribeMountTargetsCommand, EFSClient } from '@aws-sdk/client-efs';
import { LambdaClient, ListLayerVersionsCommand } from '@aws-sdk/client-lambda';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { pasteableAwsCommand, type PasteableAwsCommand } from '../replacement-protection-advice.js';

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

/** The narrow client surface a reader uses: one `send`. */
interface Sender {
  send(command: unknown): Promise<unknown>;
}

/** Clients in the Cloud Control client's region, built only when a row reads. */
export interface DeleteCompanionClients {
  cloudControl: Sender;
  logs: () => Sender;
  lambda: () => Sender;
  ec2: () => Sender;
  efs: () => Sender;
}

export interface DeleteCompanionDeps {
  /** The Cloud Control client's region, printed on every command. */
  region: string;
  clients: DeleteCompanionClients;
}

/** One resource the delete leaves, and the commands that delete it, in order. */
export interface DeleteSurvivor {
  what: string;
  commands: readonly PasteableAwsCommand[];
}

export interface CapturedCompanions {
  /** Survivors known before the delete, or read once it succeeded. */
  survivors: () => Promise<readonly DeleteSurvivor[]>;
  /** What keeps costing, said once above the list. */
  billing: string;
  /** An ordering the commands need, said once below the list. */
  order?: string;
}

type CompanionReader = (
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps
) => Promise<CapturedCompanions | undefined>;

export interface DeleteCompanionRow {
  /** The service that creates the survivors, for the messages. */
  service: string;
  read: CompanionReader;
  /** How to find the survivors when the read failed (no ids to print). */
  findBy: (region: string) => string;
  /** The measurement that put the type here. */
  evidence: string;
}

function isNotFound(error: unknown): boolean {
  const errorName = (error as { name?: unknown } | null | undefined)?.name;
  return (
    !isWaitAbandonedError(error) &&
    (errorName === 'ResourceNotFoundException' || errorName === 'NotFound')
  );
}

async function ccModel(
  deps: DeleteCompanionDeps,
  typeName: string,
  identifier: string
): Promise<Record<string, unknown> | undefined> {
  let response: { ResourceDescription?: { Properties?: unknown } };
  try {
    response = (await deps.clients.cloudControl.send(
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
 * The OpenSearch application stays too, but CloudWatch Logs reuses an
 * existing one (measured: the second integration reused the first's), so
 * cdkd cannot say it was made for this integration and prints no delete.
 */
async function logsIntegrationCompanions(
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps
): Promise<CapturedCompanions | undefined> {
  let response: {
    integrationType?: string;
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
    response = (await deps.clients
      .logs()
      .send(new GetIntegrationCommand({ integrationName: physicalId }))) as typeof response;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const details = response.integrationDetails?.openSearchIntegrationDetails;
  if (details === undefined) return undefined;
  const cmd = pasteableAwsCommand();
  const region = deps.region;
  const survivors: DeleteSurvivor[] = [];
  const dataSource = str(details.dataSource?.dataSourceName);
  if (dataSource !== undefined) {
    survivors.push({
      what: `OpenSearch direct-query data source ${dataSource}`,
      commands: [
        cmd`aws opensearch delete-direct-query-data-source --data-source-name ${dataSource} --region ${region}`,
      ],
    });
  }
  const collectionArn = str(details.collection?.collectionArn);
  const collectionId = collectionArn?.match(/:collection\/([a-z0-9]+)$/)?.[1];
  if (collectionId !== undefined) {
    survivors.push({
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
    if (name !== undefined) survivors.push({ what: `${what} ${name}`, commands: [command(name)] });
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
  const declaredApplication = (
    (properties?.['ResourceConfig'] as Record<string, unknown> | undefined)?.[
      'OpenSearchResourceConfig'
    ] as Record<string, unknown> | undefined
  )?.['ApplicationArn'];
  const applicationId = str(details.application?.applicationId);
  if (applicationId !== undefined && declaredApplication === undefined) {
    survivors.push({
      what:
        `OpenSearch application ${applicationId} (CloudWatch Logs may have made it for this ` +
        `integration or reused an existing one; delete it only if nothing else uses it)`,
      commands: [cmd`aws opensearch delete-application --id ${applicationId} --region ${region}`],
    });
  }
  if (survivors.length === 0) return undefined;
  return {
    survivors: () => Promise.resolve(survivors),
    billing:
      'the OpenSearch Serverless collection keeps billing OpenSearch Compute Unit (OCU) hours until it is deleted',
    order:
      'Delete the data source and the collection first, and the policies once the collection is gone.',
  };
}

/**
 * `AWS::SageMaker::Domain`: measured on #7126 (`tests/integration/
 * sagemaker-domain-vpc`). After the Cloud Control delete the home EFS file
 * system (with its mount targets) and the two NFS security groups SageMaker
 * made for the domain remain: `DeleteDomain`'s `RetentionPolicy` defaults to
 * `Retain`, and `DeleteResource` cannot carry it. The groups are named for
 * the domain id, which SageMaker mints per domain, and each references the
 * other, so their rules go first.
 */
async function sageMakerDomainCompanions(
  physicalId: string,
  _properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps
): Promise<CapturedCompanions | undefined> {
  const model = await ccModel(deps, 'AWS::SageMaker::Domain', physicalId);
  if (model === undefined) return undefined;
  const domainId = str(model['DomainId']) ?? physicalId;
  if (!/^d-[a-z0-9]+$/.test(domainId)) return undefined;
  const efsId = str(model['HomeEfsFileSystemId']);
  const vpcId = str(model['VpcId']);
  const cmd = pasteableAwsCommand();
  const region = deps.region;
  const survivors: DeleteSurvivor[] = [];
  if (efsId !== undefined) {
    const mounts = (await deps.clients
      .efs()
      .send(new DescribeMountTargetsCommand({ FileSystemId: efsId }))) as {
      MountTargets?: Array<{ MountTargetId?: string }>;
    };
    const commands: PasteableAwsCommand[] = [];
    for (const mount of mounts.MountTargets ?? []) {
      const id = str(mount.MountTargetId);
      if (id !== undefined) {
        commands.push(cmd`aws efs delete-mount-target --mount-target-id ${id} --region ${region}`);
      }
    }
    commands.push(cmd`aws efs delete-file-system --file-system-id ${efsId} --region ${region}`);
    survivors.push({ what: `EFS file system ${efsId} (the domain's home directories)`, commands });
  }
  const groupNames = [
    `security-group-for-inbound-nfs-${domainId}`,
    `security-group-for-outbound-nfs-${domainId}`,
  ];
  const groups = (await deps.clients.ec2().send(
    new DescribeSecurityGroupsCommand({
      Filters: [
        { Name: 'group-name', Values: groupNames },
        ...(vpcId !== undefined ? [{ Name: 'vpc-id', Values: [vpcId] }] : []),
      ],
    })
  )) as { SecurityGroups?: Array<{ GroupId?: string; GroupName?: string }> };
  const groupIds = (groups.SecurityGroups ?? [])
    .filter((g) => g.GroupName !== undefined && groupNames.includes(g.GroupName))
    .map((g) => str(g.GroupId))
    .filter((id): id is string => id !== undefined);
  if (groupIds.length > 0) {
    const rules = (await deps.clients.ec2().send(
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
    for (const groupId of groupIds) {
      const commands: PasteableAwsCommand[] = [];
      for (const rule of rules.SecurityGroupRules ?? []) {
        const ruleId = str(rule.SecurityGroupRuleId);
        const peer = rule.ReferencedGroupInfo?.GroupId;
        if (rule.GroupId !== groupId || ruleId === undefined) continue;
        if (peer === undefined || peer === groupId || !groupIds.includes(peer)) continue;
        commands.push(
          rule.IsEgress === true
            ? cmd`aws ec2 revoke-security-group-egress --group-id ${groupId} --security-group-rule-ids ${ruleId} --region ${region}`
            : cmd`aws ec2 revoke-security-group-ingress --group-id ${groupId} --security-group-rule-ids ${ruleId} --region ${region}`
        );
      }
      commands.push(cmd`aws ec2 delete-security-group --group-id ${groupId} --region ${region}`);
      survivors.push({ what: `security group ${groupId} (NFS, made for the domain)`, commands });
    }
  }
  if (survivors.length === 0) return undefined;
  return {
    survivors: () => Promise.resolve(survivors),
    billing: 'the EFS file system keeps billing for the data it stores until it is deleted',
    order:
      'Delete the mount targets, then the file system once they are gone; revoke each group rule before deleting the groups.',
  };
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
  deps: DeleteCompanionDeps
): Promise<CapturedCompanions | undefined> {
  const model = await ccModel(deps, 'AWS::Synthetics::Canary', physicalId);
  if (model === undefined) return undefined;
  const id = str(model['Id']);
  const layerArn = str(
    (model['Code'] as Record<string, unknown> | undefined)?.['SourceLocationArn']
  );
  if (
    id === undefined ||
    layerArn === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  ) {
    return undefined;
  }
  const layerName = `cwsyn-${physicalId}-${id}`;
  // The layer the canary records must be the one named for it; any other
  // spelling is one cdkd has not measured, so it names nothing.
  if (!layerArn.includes(`:layer:${layerName}:`)) return undefined;
  const cmd = pasteableAwsCommand();
  const region = deps.region;
  return {
    survivors: async () => {
      const versions: number[] = [];
      let marker: string | undefined;
      do {
        let page: { LayerVersions?: Array<{ Version?: number }>; NextMarker?: string };
        try {
          page = (await deps.clients
            .lambda()
            .send(
              new ListLayerVersionsCommand({ LayerName: layerName, Marker: marker })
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
    },
    billing: 'each layer version is kept as Lambda code storage until it is deleted',
  };
}

/**
 * The types whose ordinary delete is MEASURED to leave a service-created
 * resource. `tests/unit/provisioning/cc-delete-companion-population-8232.test.ts`
 * fails when a type of the population has neither a row here, a
 * {@link DELETE_LEAVES_NOTHING} verdict, nor a line in the unreviewed baseline.
 */
export const DELETE_COMPANION_ROWS: Readonly<Record<string, DeleteCompanionRow>> = {
  'AWS::Logs::Integration': {
    service: 'CloudWatch Logs',
    read: logsIntegrationCompanions,
    findBy: (region) =>
      `list the collections (aws opensearchserverless list-collections --region ${region}) and ` +
      `read each one's tags (aws opensearchserverless list-tags-for-resource --resource-arn <arn> ` +
      `--region ${region}): CloudWatch Logs tags the collection it created ` +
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
      `(aws ec2 describe-security-groups --region ${region})`,
    evidence:
      '#7126: home EFS and both NFS security groups left (tests/integration/sagemaker-domain-vpc)',
  },
  'AWS::Synthetics::Canary': {
    service: 'Synthetics',
    read: canaryCompanions,
    findBy: (region) =>
      `the canary's earlier code layer versions (aws lambda list-layers --region ${region}; ` +
      `Synthetics names the layer cwsyn-<canary name>-<canary Id>)`,
    evidence: '#8232: Cloud Control delete after a code update left layer version 1 of 2',
  },
};

/**
 * Types of the population whose ordinary delete was measured to leave
 * nothing the service created, keyed by type, valued by the evidence.
 */
export const DELETE_LEAVES_NOTHING: Readonly<Record<string, string>> = {};

interface Logger {
  debug(message: string): void;
  warn(message: string): void;
}

/**
 * Reads what the delete will leave, before it runs. Never throws: a failed
 * read is warned (with how to find the survivors) and answers `undefined`,
 * since the delete must go ahead.
 */
export async function captureDeleteCompanions(
  resourceType: string,
  physicalId: string,
  logicalId: string,
  properties: Record<string, unknown> | undefined,
  deps: () => Promise<DeleteCompanionDeps>,
  logger: Logger
): Promise<CapturedCompanions | undefined> {
  const row = DELETE_COMPANION_ROWS[resourceType];
  if (row === undefined) return undefined;
  let region = 'the stack region';
  try {
    const resolved = await deps();
    region = resolved.region;
    return await row.read(physicalId, properties, resolved);
  } catch (error) {
    logger.warn(
      safeMsg`Could not read what ${row.service} created for ${logicalId} (${resourceType}) before ` +
        safeMsg`deleting it, so cdkd cannot name what the delete leaves in AWS (as CloudFormation's ` +
        safeMsg`delete does): ${describeAwsFailure(error).detail}. To find them, ${row.findBy(region)}.`
    );
    return undefined;
  }
}

/**
 * Warns naming each survivor and the commands that delete it, once the
 * delete succeeded. Never throws.
 */
export async function reportDeleteCompanions(
  captured: CapturedCompanions,
  resourceType: string,
  logicalId: string,
  logger: Logger
): Promise<void> {
  const row = DELETE_COMPANION_ROWS[resourceType];
  const service = row?.service ?? 'The service';
  let survivors: readonly DeleteSurvivor[];
  try {
    survivors = await captured.survivors();
  } catch (error) {
    logger.warn(
      safeMsg`Deleted ${logicalId} (${resourceType}), but could not list what ${service} left ` +
        safeMsg`for it in AWS: ${describeAwsFailure(error).detail}.`
    );
    return;
  }
  if (survivors.length === 0) {
    logger.debug(safeMsg`Deleted ${logicalId}; nothing ${service} created for it remains`);
    return;
  }
  const lines = survivors.map(
    (s) => safeMsg`  - ${s.what}:` + s.commands.map((c) => safeMsg`\n      ${c.render()}`).join('')
  );
  logger.warn(
    safeMsg`Deleted ${logicalId} (${resourceType}), but ${service} created resources for it that ` +
      safeMsg`the delete leaves in AWS, as CloudFormation's delete does; cdkd does not delete them, ` +
      safeMsg`and ${captured.billing}. Delete them yourself if nothing else uses them:\n` +
      // Each line is built by `safeMsg` above; only cdkd's own breaks join them.
      safeMsg`${asIsMessage(lines.join('\n'))}` +
      (captured.order !== undefined ? safeMsg`\n  ${captured.order}` : '')
  );
}

/** Builds the region-pinned clients a row reads with. */
export async function defaultDeleteCompanionDeps(
  cloudControl: Sender & { config: { region: () => Promise<string> } }
): Promise<DeleteCompanionDeps> {
  const region = canonicalizeRegion((await cloudControl.config.region())?.trim());
  if (region === undefined || region === '') {
    throw new Error("could not resolve the Cloud Control client's region");
  }
  const lazy = <T>(make: () => T): (() => T) => {
    let client: T | undefined;
    return () => (client ??= make());
  };
  return {
    region,
    clients: {
      cloudControl,
      logs: lazy(() => new CloudWatchLogsClient({ ...ambientClientDefaults(), region })),
      lambda: lazy(() => new LambdaClient({ ...ambientClientDefaults(), region })),
      ec2: lazy(() => new EC2Client({ ...ambientClientDefaults(), region })),
      efs: lazy(() => new EFSClient({ ...ambientClientDefaults(), region })),
    },
  };
}
