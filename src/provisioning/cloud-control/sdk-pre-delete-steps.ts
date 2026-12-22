/**
 * go-to-k/cdkd#8667: the SDK delete's steps around its delete call, run on
 * the Cloud Control delete of a Cloud Control-recorded record
 * (`sdk-pre-delete-parity.ts` dispatches them). Each wraps the Cloud Control
 * delete (`deleteViaCc`): a step before it, a wait after it, a retry of its
 * refusal, or, where the step is the SDK delete's own sequence, a hand-off to
 * the SDK provider. Each makes no AWS call for a record or stack it cannot
 * touch; provider modules are loaded on demand (`lazy-provider-classes.test.ts`).
 */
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

/** What a step reads of the delete it wraps. */
export interface CcDeleteStepArgs {
  readonly provider: CloudControlProvider;
  readonly resourceType: string;
  readonly logicalId: string;
  readonly physicalId: string;
  readonly properties: Record<string, unknown> | undefined;
  readonly context: DeleteContext | undefined;
}

export type CcDeleteResult = void | ResourceDeleteResult;

/** A step around the Cloud Control delete: it calls `deleteViaCc` at most as the SDK delete would send its own. */
export type CcDeleteAround = (
  args: CcDeleteStepArgs,
  deleteViaCc: () => Promise<CcDeleteResult>
) => Promise<CcDeleteResult>;

/** The Cloud Control client's region, refused when unresolvable (`directDeleteRegion`). */
function ccRegion(args: CcDeleteStepArgs): Promise<string> {
  return directDeleteRegion(
    args.provider.cloudControlClient,
    args.resourceType,
    args.logicalId,
    args.physicalId
  );
}

/**
 * A FAILED Cloud Control delete whose handler message matches `text`. Read
 * off the operation's own failure only: its message also carries the logical
 * id, which has no space and so cannot spell any of these phrases.
 */
export function isCcDeleteRefusal(error: unknown, text: RegExp): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'DELETE' &&
    text.test(error.message)
  );
}

/** This stack's records, live, surviving or being removed. */
function stackRecords(): Array<readonly [string, { resourceType: string; properties?: unknown }]> {
  const view = getStackRecords();
  if (view === undefined) return [];
  return [...view.live(), ...view.survivors(), ...(view.removing?.() ?? [])];
}

/**
 * The SDK provider's whole delete, for a delete that may strip the stack's
 * own holders (`stackHoldersStillAttached`: a same-name re-create's
 * delete-first, go-to-k/cdkd#6808): the IAM handler holds no
 * `iam:RemoveRoleFromInstanceProfile` / `iam:RemoveUserFromGroup`, so its
 * delete fails `DeleteConflict` where the SDK delete removes the stack's own
 * holders and refuses any other. IAM is global; the region is still vetted,
 * as every other hand-off's is.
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
 * `AWS::IAM::Role`: the role's own holders on a delete-first (above); on
 * every delete, the wait for the VPC interfaces of event source mappings this
 * run deleted (go-to-k/cdkd#7936), which Lambda removes only while the role
 * exists. No mapping delete recorded: no call.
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
      // A role gone has nothing to wait for: the delete's not-found decides.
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

/** `AWS::IAM::Group`: the group's own members on a delete-first (above). */
export const iamGroupSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (args.context?.stackHoldersStillAttached !== true) return deleteViaCc();
  return iamHandOff(args, async () => {
    const { IAMUserGroupProvider } = await import('../providers/iam-user-group-provider.js');
    return new IAMUserGroupProvider();
  });
};

/**
 * `AWS::Lambda::EventSourceMapping`: register the mapping's delete, as the SDK
 * delete does, so the role deletes after it wait for its VPC interfaces
 * (go-to-k/cdkd#7936). Its kind is read from the record, so no call is made;
 * an unreadable kind registers, as the SDK delete's `unknown` does. The
 * handler itself waits until the mapping reads not-found.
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

/**
 * Whether this stack holds a record that can leave Lambda interfaces in a
 * security group: a function declaring a `VpcConfig`, or an event source
 * mapping of a kind that has VPC interfaces (`KIND_HAS_VPC_INTERFACES`).
 * Read from the records alone, no call.
 */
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

/** The handler's refusal of a group still in use ("resource sg-... has a dependent object", measured). */
const SG_DEPENDENT_OBJECT = /has a dependent object/;

/** The pre-delete cleanup's attempts and spacing: the SDK delete's retry schedule (10 attempts, attempt * 5 s apart). */
export const SG_ENI_CLEANUP_ATTEMPTS = 10;

/**
 * `AWS::EC2::SecurityGroup`: the Lambda interfaces that keep the group (a
 * function's, and a mapping's Lambda can no longer remove, go-to-k/cdkd#7934)
 * are deleted. The SDK delete cleans on each dependent-object refusal, up to
 * 10 attempts; the Cloud Control handler waits on the dependency instead
 * (measured, us-east-1: in progress for 922 s, then FAILED "has a dependent
 * object", past cdkd's 15-minute wait), so the cleanup runs first, on the
 * same schedule until none is left, in a stack holding a VPC Lambda function
 * or mapping record, or in a run that deleted a VPC-kind mapping (a rollback
 * drops its records as it deletes them); any other makes no call. On the
 * handler's refusal, in any stack, it cleans once more and re-sends the
 * delete once.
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

/**
 * `AWS::EC2::VPC`: after the delete, the wait for an IPAM pool to release
 * the VPC's allocation (go-to-k/cdkd#5633), which the pool CIDR's delete
 * needs. Only a record holding a pool id cdkd can send waits.
 */
export const vpcSteps: CcDeleteAround = async (args, deleteViaCc) => {
  if (typeof args.properties?.['Ipv4IpamPoolId'] !== 'string') return deleteViaCc();
  // Resolved before the delete: a refused client must not leave a deleted VPC
  // whose every re-run is refused the same way.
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

/**
 * `AWS::ServiceDiscovery::HttpNamespace` / `PrivateDnsNamespace`: the delete
 * is re-sent while ECS Service Connect's Cloud Map services drain, on the SDK
 * delete's schedule; any other failure surfaces at once.
 */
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
  } finally {
    watch.dispose();
  }
};

/** The handler's refusal of a bus with rules ("EventBus can't be deleted since it has rules.", measured). */
const BUS_HAS_RULES = /since it has rules/i;

/**
 * `AWS::Events::EventBus`: the delete is re-sent while only rules an AWS
 * service manages remain (go-to-k/cdkd#6479), and refused naming any other
 * rule. `ListRules` is read only after the handler's refusal.
 */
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
  } finally {
    client.destroy();
  }
  return result;
};

/**
 * `AWS::S3Tables::TableBucket`: emptied before the delete under a
 * replacement's `forceDataDelete` consent (go-to-k/cdkd#6749); the handler
 * holds only `s3tables:DeleteTableBucket`. A bucket gone meanwhile leaves the
 * outcome to the delete. Without the consent: no call.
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

/**
 * The bucket name in a vector bucket ARN (`arn:<partition>:s3vectors:<region>:
 * <account>:bucket/<name>`), the Cloud Control identifier; anything else is
 * taken as the name itself, the SDK route's identifier.
 */
export function vectorBucketNameOf(identifier: string): string {
  return /^arn:[\w-]+:s3vectors:[^:]*:[^:]*:bucket\/([^/]+)$/.exec(identifier)?.[1] ?? identifier;
}

/** `AWS::S3Vectors::VectorBucket`: its indexes deleted under `forceDataDelete`, as the table bucket above. */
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
 * `AWS::ECR::Repository`: before a forced delete (`ecrRepositoryEmptyOnDelete`:
 * a declared `EmptyOnDelete`, the CDK `autoDeleteImages` tag or
 * `forceDataDelete`), a record holding a `CreatedAt` refuses a repository of
 * its name created at another time, as the SDK delete does (#6665): the
 * forced delete takes its images too, and Cloud Control's identity pre-flight
 * skips the type (`CC_MODEL_OMITS_IDENTITY`). One `DescribeRepositories`,
 * only for such a record; a repository gone leaves the outcome to the delete.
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
