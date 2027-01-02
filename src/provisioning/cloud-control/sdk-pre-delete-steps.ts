/** Load provider modules on demand; a step makes no AWS call for a record or stack it cannot touch. */
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { DeleteContext } from '../region-check.js';
import type { ResourceDeleteResult, ResourceProvider } from '../../types/resource.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../utils/display-safe.js';
import { maskerOrIdentity, createMaskedLogSinks } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { CloudControlOperationFailedError } from './shared.js';
import { directDeleteRegion } from './write-only-delete-parameters.js';

export interface CcDeleteStepArgs {
  readonly provider: CloudControlProvider;
  readonly resourceType: string;
  readonly logicalId: string;
  readonly physicalId: string;
  readonly properties: Record<string, unknown> | undefined;
  readonly context: DeleteContext | undefined;
}

export type CcDeleteResult = void | ResourceDeleteResult;

export type CcDeleteAround = (
  args: CcDeleteStepArgs,
  deleteViaCc: () => Promise<CcDeleteResult>
) => Promise<CcDeleteResult>;

function ccRegion(args: CcDeleteStepArgs): Promise<string> {
  return directDeleteRegion(
    args.provider.cloudControlClient,
    args.resourceType,
    args.logicalId,
    args.physicalId
  );
}

export function isCcDeleteRefusal(
  error: unknown,
  text: RegExp
): error is CloudControlOperationFailedError {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'DELETE' &&
    text.test(error.message)
  );
}

function stackRecords(): Array<readonly [string, { resourceType: string; properties?: unknown }]> {
  const view = getStackRecords();
  if (view === undefined) return [];
  return [...view.live(), ...view.survivors(), ...(view.removing?.() ?? [])];
}

/**
 * The CC IAM handler cannot remove instance-profile or group memberships (DeleteConflict), so hand
 * off to the SDK delete.
 */
async function iamHandOff(
  args: CcDeleteStepArgs,
  load: () => Promise<ResourceProvider>
): Promise<CcDeleteResult> {
  await ccRegion(args);
  args.provider.logger.debug(
    safeMsg`Delegating ${args.logicalId} (${args.resourceType}) delete to its SDK provider: it removes the stack's own holders first`
  );
  const sdk = await load();
  return sdk.delete(
    args.logicalId,
    args.physicalId,
    args.resourceType,
    args.properties,
    args.context
  );
}

/**
 * Lambda removes a deleted event source mapping's VPC interfaces only while its role exists, so
 * wait before deleting the role.
 */
export const iamRoleSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (args.context?.stackHoldersStillAttached === true) {
    return iamHandOff(args, async () => {
      const { IAMRoleProvider } = await import('../providers/iam-role-provider.js');
      return new IAMRoleProvider();
    });
  }
  const { hasPendingMappings, waitForRoleMappingEnis } =
    await import('../esm-role-interface-wait.js');
  if (hasPendingMappings()) {
    const { GetRoleCommand, NoSuchEntityException } = await import('@aws-sdk/client-iam');
    const { getAwsClients } = await import('../../utils/aws-clients.js');
    let roleId: string | undefined;
    try {
      roleId = (await getAwsClients().iam.send(new GetRoleCommand({ RoleName: args.physicalId })))
        .Role?.RoleId;
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) throw markNotGone(error);
    }
    if (roleId !== undefined) {
      await waitForRoleMappingEnis({
        roleId,
        logicalId: args.logicalId,
        resourceType: args.resourceType,
        logger: createMaskedLogSinks(args.provider.logger, args.context?.maskSecrets),
      });
    }
  }
  return deleteViaCc();
};

export const iamGroupSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (args.context?.stackHoldersStillAttached !== true) return deleteViaCc();
  return iamHandOff(args, async () => {
    const { IAMUserGroupProvider } = await import('../providers/iam-user-group-provider.js');
    return new IAMUserGroupProvider();
  });
};

/**
 * Register the mapping delete so later role deletes wait for its VPC interfaces; an unreadable
 * kind registers too.
 */
export const eventSourceMappingSteps: CcDeleteAround = async (args, deleteViaCc) => {
  const { classifyEventSourceFromProperties } =
    await import('../providers/lambda-eventsource/shared.js');
  const { KIND_HAS_VPC_INTERFACES, noteMappingDelete } =
    await import('../esm-role-interface-wait.js');
  if (KIND_HAS_VPC_INTERFACES[classifyEventSourceFromProperties(args.properties ?? {})]) {
    noteMappingDelete(await ccRegion(args), args.logicalId);
  }
  return deleteViaCc();
};

async function stackHoldsVpcLambda(): Promise<boolean> {
  const records = stackRecords();
  if (records.length === 0) return false;
  const { classifyEventSourceFromProperties } =
    await import('../providers/lambda-eventsource/shared.js');
  const { KIND_HAS_VPC_INTERFACES } = await import('../esm-role-interface-wait.js');
  return records.some(([, record]) => {
    const properties = (record.properties ?? {}) as Record<string, unknown>;
    if (record.resourceType === 'AWS::Lambda::Function') return properties['VpcConfig'] != null;
    return (
      record.resourceType === 'AWS::Lambda::EventSourceMapping' &&
      KIND_HAS_VPC_INTERFACES[classifyEventSourceFromProperties(properties)]
    );
  });
}

const SG_DEPENDENT_OBJECT = /has a dependent object/;

export const SG_ENI_CLEANUP_ATTEMPTS = 10;

/**
 * The CC handler waits on ENI dependencies past cdkd's timeout, so clean first; a rollback drops
 * mapping records, so also check this run's deletes.
 */
export const securityGroupSteps: CcDeleteAround = async (args, deleteViaCc) => {
  const ec2 = (): Promise<import('@aws-sdk/client-ec2').EC2Client> =>
    args.provider.ec2ClientInCcRegion(args.resourceType, args.logicalId, args.physicalId);
  const cleanup = async (): Promise<number> => {
    const client = await ec2();
    const { cleanupLambdaEnisInScope } = await import('../providers/ec2/lambda-eni-cleanup.js');
    return cleanupLambdaEnisInScope(
      client,
      args.provider.logger,
      'cleanupSecurityGroupLambdaEnis',
      {
        name: 'group-id',
        id: args.physicalId,
      }
    );
  };
  const { hasPendingMappings } = await import('../esm-role-interface-wait.js');
  if (hasPendingMappings() || (await stackHoldsVpcLambda())) {
    for (let attempt = 1; (await cleanup()) > 0 && attempt < SG_ENI_CLEANUP_ATTEMPTS; attempt++) {
      await args.provider.sleep(attempt * 5000);
    }
  }
  try {
    return await deleteViaCc();
  } catch (error) {
    if (!isCcDeleteRefusal(error, SG_DEPENDENT_OBJECT)) throw error;
    await cleanup();
    return deleteViaCc();
  }
};

/** IPAM releases a deleted VPC's allocation late, and the pool CIDR delete needs it released. */
export const vpcSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (typeof args.properties?.['Ipv4IpamPoolId'] !== 'string') return deleteViaCc();
  // Resolve before the delete: a refused client must not leave a deleted VPC whose every re-run is
  // refused.
  const ec2Client = await args.provider.ec2ClientInCcRegion(
    args.resourceType,
    args.logicalId,
    args.physicalId
  );
  const result = await deleteViaCc();
  if (result !== undefined && result.outcome === 'skipped') return result;
  const { vpcIpamReleaseWaitWith } = await import('../providers/ec2/vpc.js');
  await vpcIpamReleaseWaitWith(
    { ec2Client, logger: args.provider.logger },
    args.physicalId,
    args.resourceType,
    args.properties,
    args.context
  );
  return result;
};

export const namespaceSteps: CcDeleteAround = async (args, deleteViaCc) => {
  const { withRetry } = await import('../../deployment/retry.js');
  const { NAMESPACE_DRAIN_RETRY, NAMESPACE_HAS_SERVICES } =
    await import('../providers/servicediscovery/namespace.js');
  const watch = startInterruptWatch(`Cloud Map namespace ${args.logicalId}`);
  try {
    return await withRetry(deleteViaCc, args.logicalId, {
      stopAtResourceDeadline: true,
      ...NAMESPACE_DRAIN_RETRY,
      isRetryable: (_message, error) => isCcDeleteRefusal(error, NAMESPACE_HAS_SERVICES),
      logger: args.provider.logger,
      sleep: (ms) => args.provider.sleep(ms),
      isInterrupted: watch.isInterrupted,
      onInterrupted: watch.onInterrupted,
    });
  } catch (error) {
    throw isCcDeleteRefusal(error, NAMESPACE_HAS_SERVICES) ? markNonRetryable(error) : error;
  } finally {
    watch.dispose();
  }
};

const BUS_HAS_RULES = /since it has rules/i;

export const eventBusSteps: CcDeleteAround = async (args, deleteViaCc) => {
  const region = await ccRegion(args);
  const { EventBridgeClient } = await import('@aws-sdk/client-eventbridge');
  const { deleteBusOnceManagedRulesClear, MANAGED_RULE_WAIT } =
    await import('../providers/eventbridge-bus-delete.js');
  const client = new EventBridgeClient({ ...ambientClientDefaults(), region });
  let result: CcDeleteResult = undefined;
  try {
    await deleteBusOnceManagedRulesClear({
      client,
      logicalId: args.logicalId,
      busName: args.physicalId,
      resourceType: args.resourceType,
      mask: maskerOrIdentity(args.context?.maskSecrets),
      wait: { ...MANAGED_RULE_WAIT, sleep: (ms) => args.provider.sleep(ms) },
      remove: async () => {
        result = await deleteViaCc();
      },
      isRefusal: (error) => isCcDeleteRefusal(error, BUS_HAS_RULES),
    });
  } catch (error) {
    throw isCcDeleteRefusal(error, BUS_HAS_RULES) ? markNonRetryable(error) : error;
  } finally {
    client.destroy();
  }
  return result;
};

/**
 * Empty the bucket only under a replacement's forceDataDelete consent; the CC handler holds only
 * s3tables:DeleteTableBucket, so it cannot empty it.
 */
export const tableBucketSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (args.context?.forceDataDelete !== true) return deleteViaCc();
  const region = await ccRegion(args);
  const { S3TablesClient } = await import('@aws-sdk/client-s3tables');
  const { emptyTableBucket } = await import('../providers/s3-tables/table-bucket.js');
  const client = new S3TablesClient({ ...ambientClientDefaults(), region });
  try {
    await emptyTableBucket.call(
      { getClient: () => client, logger: args.provider.logger },
      args.physicalId
    );
  } catch (error) {
    if (!isNamed(error, 'NotFoundException')) throw markNotGone(error);
  } finally {
    client.destroy();
  }
  return deleteViaCc();
};

export function vectorBucketNameOf(identifier: string): string {
  return /^arn:[\w-]+:s3vectors:[^:]*:[^:]*:bucket\/([^/]+)$/.exec(identifier)?.[1] ?? identifier;
}

export const vectorBucketSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (args.context?.forceDataDelete !== true) return deleteViaCc();
  const region = await ccRegion(args);
  const { S3VectorsClient } = await import('@aws-sdk/client-s3vectors');
  const { emptyVectorBucket } = await import('../providers/s3-vectors/empty.js');
  const client = new S3VectorsClient({ ...ambientClientDefaults(), region });
  try {
    await emptyVectorBucket(
      client,
      args.provider.logger,
      args.logicalId,
      vectorBucketNameOf(args.physicalId)
    );
  } catch (error) {
    if (!isNamed(error, 'NotFoundException')) throw markNotGone(error);
  } finally {
    client.destroy();
  }
  return deleteViaCc();
};

function isNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * A forced delete takes images too, and CC's identity pre-flight skips ECR, so check CreatedAt
 * here.
 */
export const ecrRepositorySteps: CcDeleteAround = async (args, deleteViaCc) => {
  const { recordedIdentityId, assertRecordedIdentity } = await import('../recorded-identity.js');
  if (recordedIdentityId(args.resourceType, args.context) === undefined) return deleteViaCc();
  const { ecrRepositoryEmptyOnDelete } =
    await import('./write-only-delete-parameters/force-deletes.js');
  if (!ecrRepositoryEmptyOnDelete.applies(args.properties, args.context)) return deleteViaCc();
  const region = await ccRegion(args);
  const { ECRClient, DescribeRepositoriesCommand } = await import('@aws-sdk/client-ecr');
  const { identityTimestamp } = await import('../../deployment/recorded-identity-attributes.js');
  const { deniedIdentityReadRefusal } = await import('../identity-read-denied.js');
  const client = new ECRClient({ ...ambientClientDefaults(), region });
  const readCreatedAt = async (): Promise<string | undefined> => {
    const repo = (
      await client.send(new DescribeRepositoriesCommand({ repositoryNames: [args.physicalId] }))
    ).repositories?.[0];
    return repo?.repositoryName === args.physicalId ? identityTimestamp(repo.createdAt) : undefined;
  };
  try {
    await assertRecordedIdentity({
      label: 'ECR repository',
      resourceType: args.resourceType,
      logicalId: args.logicalId,
      physicalId: args.physicalId,
      liveId: await readCreatedAt(),
      reread: readCreatedAt,
      context: args.context,
    });
  } catch (error) {
    if (isNamed(error, 'RepositoryNotFoundException')) return deleteViaCc();
    const denied = deniedIdentityReadRefusal(error, {
      label: 'ECR repository',
      permission: 'ecr:DescribeRepositories',
      resourceType: args.resourceType,
      logicalId: args.logicalId,
      physicalId: args.physicalId,
      context: args.context,
    });
    throw markNotGone(denied ?? error);
  } finally {
    client.destroy();
  }
  return deleteViaCc();
};
