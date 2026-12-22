import {
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  GetIpamPoolAllocationsCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { waitForGoneAfterDelete } from './delete-gone-wait.js';
import { halfTimeoutWaitCapMs } from './resource-timeout-registry.js';
import { safeMsg } from '../utils/display-safe.js';
import { deadlineSleep } from '../deployment/resource-deadline.js';

type ReleaseLogger = {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
};

export const IPAM_CIDR_HAS_ALLOCATIONS = 'The CIDR has one or more allocations.';

export const ipamPoolCidrReleaseWait = { pollIntervalMs: 10_000, maxWaitMs: 25 * 60_000 };

/** One budget for all of a pool CIDR delete's release waits, across re-sends. */
export function ipamPoolCidrReleaseBudgetMs(resourceType: string): number {
  return halfTimeoutWaitCapMs(resourceType, ipamPoolCidrReleaseWait.maxWaitMs);
}

export type IpamReleaseVerdict = 'released' | 'recheck' | 'none' | 'not-released';

export const MAX_IPAM_RECHECKS = 3;

const IPAM_POOL_ID = /^ipam-pool-[0-9a-z]+$/;
const MAX_ALLOCATION_PAGES = 10;
/** EC2 limits a filter to 200 values. */
const IDS_PER_DESCRIBE = 100;

async function liveIds(
  ids: ReadonlySet<string>,
  describe: (
    chunk: string[],
    next: string | undefined
  ) => Promise<{ ids: (string | undefined)[]; next: string | undefined }>
): Promise<Set<string>> {
  const live = new Set<string>();
  const all = [...ids];
  for (let i = 0; i < all.length; i += IDS_PER_DESCRIBE) {
    const chunk = all.slice(i, i + IDS_PER_DESCRIBE);
    let next: string | undefined;
    do {
      const page = await describe(chunk, next);
      for (const id of page.ids) if (id) live.add(id);
      next = page.next;
    } while (next);
  }
  return live;
}

export function ipamPoolIdOfPoolCidr(physicalId: string): string | undefined {
  const parts = physicalId.split('|');
  if (parts.length !== 2) return undefined;
  const poolId = parts[0]!;
  return IPAM_POOL_ID.test(poolId) ? poolId : undefined;
}

/**
 * Only same-account, same-region resources count: elsewhere an empty describe does not mean
 * deleted.
 */
export async function lingeringIpamAllocations(
  ec2: EC2Client,
  poolId: string,
  accountId: string,
  region: string
): Promise<{ lingering: string[]; total: number }> {
  const vpcIds = new Set<string>();
  const subnetIds = new Set<string>();
  let token: string | undefined;
  let pages = 0;
  let total = 0;
  do {
    const page = await ec2.send(
      new GetIpamPoolAllocationsCommand({ IpamPoolId: poolId, NextToken: token })
    );
    for (const a of page.IpamPoolAllocations ?? []) {
      total++;
      if (typeof a.ResourceId !== 'string' || a.ResourceId === '') continue;
      if (a.ResourceOwner !== accountId) continue;
      if (a.ResourceRegion !== region) continue;
      if (a.ResourceType === 'vpc') vpcIds.add(a.ResourceId);
      else if (a.ResourceType === 'subnet') subnetIds.add(a.ResourceId);
    }
    token = page.NextToken;
    pages++;
  } while (token && pages < MAX_ALLOCATION_PAGES);

  const liveVpcs = await liveIds(vpcIds, async (ids, next) => {
    const resp = await ec2.send(
      new DescribeVpcsCommand({ Filters: [{ Name: 'vpc-id', Values: ids }], NextToken: next })
    );
    return { ids: (resp.Vpcs ?? []).map((v) => v.VpcId), next: resp.NextToken };
  });
  const liveSubnets = await liveIds(subnetIds, async (ids, next) => {
    const resp = await ec2.send(
      new DescribeSubnetsCommand({
        Filters: [{ Name: 'subnet-id', Values: ids }],
        NextToken: next,
      })
    );
    return { ids: (resp.Subnets ?? []).map((s) => s.SubnetId), next: resp.NextToken };
  });
  const lingering = [
    ...[...vpcIds].filter((id) => !liveVpcs.has(id)),
    ...[...subnetIds].filter((id) => !liveSubnets.has(id)),
  ];
  return { lingering: lingering.sort(), total };
}

export async function waitForLingeringIpamAllocations(opts: {
  ec2: EC2Client;
  poolId: string;
  accountId: string;
  region: string;
  resourceType: string;
  logger: ReleaseLogger;
  maxWaitMs: number;
  afterRelease?: boolean;
  allowRecheck?: boolean;
  sleep?: (ms: number) => Promise<void>;
}): Promise<IpamReleaseVerdict> {
  const startedAt = Date.now();
  const sleep = opts.sleep ?? ((ms: number) => deadlineSleep(ms));
  let sawLingering = false;
  let released = false;
  let lastTotal = 0;
  await waitForGoneAfterDelete({
    what: `the IPAM pool ${opts.poolId} allocations of deleted VPCs and subnets`,
    stopped: `the IPAM pool ${opts.poolId} allocations of deleted VPCs and subnets: cdkd stopped waiting for AWS to release them`,
    resourceType: opts.resourceType,
    consequence: `the pool refuses to deprovision its CIDR ("${IPAM_CIDR_HAS_ALLOCATIONS}") until AWS releases them, so re-run the destroy once it has.`,
    describe: async () => {
      const { lingering, total } = await lingeringIpamAllocations(
        opts.ec2,
        opts.poolId,
        opts.accountId,
        opts.region
      );
      lastTotal = total;
      if (lingering.length === 0) {
        released = true;
        return undefined;
      }
      if (!sawLingering) {
        sawLingering = true;
        // Info log: AWS-minted ids only.
        opts.logger.info(
          safeMsg`  IPAM pool ${opts.poolId} still holds the allocations of deleted ${lingering.join(', ')}; waiting for AWS to release them (it can take about 20 minutes), then deleting the pool CIDR again`
        );
      }
      return `allocated to ${lingering.join(', ')}`;
    },
    logger: opts.logger,
    pollIntervalMs: ipamPoolCidrReleaseWait.pollIntervalMs,
    maxWaitMs: opts.maxWaitMs,
    sleep,
  });
  if (!released) return 'not-released';
  if (sawLingering) return 'released';
  if (opts.allowRecheck !== true || (lastTotal > 0 && opts.afterRelease !== true)) return 'none';
  const remainingMs = opts.maxWaitMs - (Date.now() - startedAt);
  if (remainingMs <= 0) return 'none';
  await sleep(Math.min(ipamPoolCidrReleaseWait.pollIntervalMs, remainingMs));
  return 'recheck';
}
