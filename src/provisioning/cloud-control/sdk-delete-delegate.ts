import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { ResourceProvider } from '../../types/resource.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import {
  REMOVE_PROTECTION_SDK_DELETE_FAMILIES,
  SDK_DELETE_FAMILIES,
  SNAPSHOT_SDK_DELETE_FAMILIES,
  sdkDeleteFamilyOf,
  type SdkDeleteFamily,
} from './delete-guards.js';
import type { DeleteContext } from '../region-check.js';
import { DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS } from '../providers/dynamodb-delete-budget.js';

/**
 * The SDK delete delegate for this type's family (issues #3993, #4029,
 * go-to-k/cdkd#7915), its client pinned to THIS provider's Cloud Control
 * client region: the region the recorded-region pre-flight vetted. An
 * ambient-region client can differ from it (a command that swaps the AWS
 * clients without the environment), and RDS and ElastiCache identifiers are
 * names, so a delete there could remove a same-named resource in another
 * region and then read its absence as success. An unresolvable region is
 * refused, as `ec2ClientInCcRegion` does for a volume.
 */
export async function sdkDeleteDelegateInCcRegion(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<ResourceProvider> {
  let ccRegion: string | undefined;
  try {
    ccRegion = canonicalizeRegion((await this.cloudControlClient.config.region())?.trim());
  } catch {
    ccRegion = undefined;
  }
  if (ccRegion === undefined || ccRegion === '') {
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to delete ${logicalId} (${resourceType}, ${physicalId}): cdkd could not ` +
          `resolve the Cloud Control client's region, so it cannot show the SDK delete ` +
          `would reach this resource. Re-run with --region set to the stack's region.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const family = sdkDeleteFamilyOf(resourceType);
  if (family === undefined) {
    throw new ProvisioningError(
      `No SDK delete delegate for ${resourceType}`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const cached = this.sdkDeleteDelegates.get(family);
  if (cached !== undefined && cached.region === ccRegion) return cached.provider;
  const provider = await buildDelegate(family, ccRegion);
  this.sdkDeleteDelegates.set(family, { region: ccRegion, provider });
  return provider;
}

async function buildDelegate(family: SdkDeleteFamily, region: string): Promise<ResourceProvider> {
  switch (family) {
    case 'rds':
      return new (await import('../providers/rds-provider.js')).RDSProvider({ region });
    case 'neptune':
      return new (await import('../providers/neptune-provider.js')).NeptuneProvider({ region });
    case 'elasticache':
      return new (await import('../providers/elasticache-provider.js')).ElastiCacheProvider({
        region,
      });
    case 'docdb':
      return new (await import('../providers/docdb-provider.js')).DocDBProvider({ region });
    case 'cognito':
      return new (await import('../providers/cognito-provider.js')).CognitoUserPoolProvider({
        region,
      });
    case 'elbv2':
      return new (await import('../providers/elbv2-provider.js')).ELBv2Provider({ region });
    case 'dynamodb-table':
      return new (await import('../providers/dynamodb-table-provider.js')).DynamoDBTableProvider({
        region,
      });
    case 'dynamodb-globaltable':
      return new (
        await import('../providers/dynamodb-globaltable-provider.js')
      ).DynamoDBGlobalTableProvider({ region });
    case 'logs-loggroup':
      return new (await import('../providers/logs-loggroup-provider.js')).LogsLogGroupProvider({
        region,
      });
  }
}

/**
 * Whether `CloudControlProvider.delete` MAY hand this delete to an SDK
 * delegate: per table, the condition its branch in `cloud-control/delete.ts`
 * requires (`--remove-protection` for {@link REMOVE_PROTECTION_SDK_DELETE_FAMILIES},
 * a final-snapshot identifier for {@link SNAPSHOT_SDK_DELETE_FAMILIES}, and a
 * `Delete` policy, `--skip-final-snapshot` or an identifier for
 * {@link SDK_DELETE_FAMILIES}). The branches' property checks (a recorded
 * global cluster) are left out, so this is a superset of the real hand-off,
 * which is what a deadline FLOOR needs.
 */
export function ccDeleteMayHandOff(
  resourceType: string,
  context: DeleteContext | undefined
): boolean {
  if (context === undefined) return false;
  if (
    context.removeProtection === true &&
    REMOVE_PROTECTION_SDK_DELETE_FAMILIES.has(resourceType)
  ) {
    return true;
  }
  if (
    context.finalSnapshotIdentifier !== undefined &&
    SNAPSHOT_SDK_DELETE_FAMILIES.has(resourceType)
  ) {
    return true;
  }
  return (
    SDK_DELETE_FAMILIES.has(resourceType) &&
    (context.deletionPolicy === 'Delete' ||
      context.skipFinalSnapshot === true ||
      context.finalSnapshotIdentifier !== undefined)
  );
}

/**
 * The delegate's own `getMinResourceTimeoutMs()` per family, without building
 * it (the build is async and constructs clients).
 * `remove-protection-cc-handoff-8549.test.ts` binds each value to the built
 * delegate's report.
 */
export function sdkDeleteDelegateMinTimeoutMs(family: SdkDeleteFamily): number {
  switch (family) {
    case 'dynamodb-table':
    case 'dynamodb-globaltable':
      return DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS;
    case 'rds':
    case 'neptune':
    case 'elasticache':
    case 'docdb':
    case 'cognito':
    case 'elbv2':
    case 'logs-loggroup':
      return 0;
  }
}

/**
 * go-to-k/cdkd#8549: the per-resource deadline floor of a Cloud
 * Control-routed delete, which the destroy runner reads off the Cloud Control
 * provider: the delegate family's minimum when the delete may be handed off
 * (#1955's DynamoDB budget would otherwise be cut by a lowered
 * `--resource-timeout`), else none.
 */
export function ccDeleteMinTimeoutMs(
  resourceType: string | undefined,
  context: DeleteContext | undefined
): number {
  if (resourceType === undefined || !ccDeleteMayHandOff(resourceType, context)) return 0;
  return sdkDeleteDelegateMinTimeoutMs(sdkDeleteFamilyOf(resourceType)!);
}
