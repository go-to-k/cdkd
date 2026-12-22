import type { EC2Client } from '@aws-sdk/client-ec2';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAccountInfo } from '../../deployment/intrinsic-function-resolver.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CloudControlOperationFailedError } from './shared.js';
import {
  IPAM_CIDR_HAS_ALLOCATIONS,
  ipamPoolIdOfPoolCidr,
  waitForLingeringIpamAllocations,
  type IpamReleaseVerdict,
} from '../ipam-pool-cidr-release.js';

/**
 * Match only a FAILED DELETE operation. Its message also carries the logical id, but a logical id
 * cannot spell this sentence.
 */
export function isCidrHasAllocationsRefusal(error: unknown): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'DELETE' &&
    error.message.includes(IPAM_CIDR_HAS_ALLOCATIONS)
  );
}

export async function awaitIpamPoolCidrRelease(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  budgetMs: number,
  afterRelease: boolean,
  allowRecheck: boolean
): Promise<IpamReleaseVerdict> {
  const poolId = ipamPoolIdOfPoolCidr(physicalId);
  if (poolId === undefined || budgetMs <= 0) return 'none';
  let ec2: EC2Client;
  let accountId: string;
  let region: string;
  try {
    ec2 = await this.ec2ClientInCcRegion(resourceType, logicalId, physicalId);
    region = canonicalizeRegion((await ec2.config.region()).trim());
    accountId = (await getAccountInfo(region)).accountId;
  } catch (error) {
    this.logger.debug(
      safeMsg`${logicalId}: cannot read IPAM pool ${poolId}'s allocations, so the pool CIDR delete is not retried: ${describeAwsFailure(error).detail}`
    );
    return 'none';
  }
  return waitForLingeringIpamAllocations({
    ec2,
    poolId,
    accountId,
    region,
    resourceType,
    logger: this.logger,
    maxWaitMs: budgetMs,
    afterRelease,
    allowRecheck,
    sleep: (ms) => this.sleep(ms),
  });
}
