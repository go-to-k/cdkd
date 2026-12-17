/**
 * go-to-k/cdkd#5975: the Cloud Control delete's wait for an IPAM pool CIDR's
 * lingering allocations, split from `delete.ts` (file size, go-to-k/cdkd#8543).
 */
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
 * go-to-k/cdkd#5975: the handler's own refusal of a pool CIDR delete while
 * the CIDR has allocations. Read off the FAILED operation only: the message
 * also carries the logical id, which cannot spell this sentence.
 */
export function isCidrHasAllocationsRefusal(error: unknown): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'DELETE' &&
    error.message.includes(IPAM_CIDR_HAS_ALLOCATIONS)
  );
}

/**
 * go-to-k/cdkd#5975: the release wait {@link waitForLingeringIpamAllocations}
 * describes, for a refused `AWS::EC2::IPAMPoolCidr` delete. Anything that
 * keeps it from reading (an identifier of another shape, a region mismatch, an
 * unknown account, a spent budget) answers `'none'`, so the caller fails with
 * the handler's refusal, as before.
 */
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
