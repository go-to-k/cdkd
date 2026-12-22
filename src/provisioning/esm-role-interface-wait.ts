import {
  DescribeNetworkInterfacesCommand,
  EC2Client,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';
import type { EventSourceKind } from './providers/lambda-eventsource/shared.js';
import { waitForGoneAfterDelete } from './delete-gone-wait.js';
import { startInterruptWatch } from './interrupt-watch.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { getAwsClients } from '../utils/aws-clients.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { halfTimeoutWaitCapMs } from './resource-timeout-registry.js';

/**
 * An MSK mapping's ENI is released minutes after the mapping is gone; deleting the role first
 * strands it forever, so the role delete waits.
 */

export const KIND_HAS_VPC_INTERFACES: Readonly<Record<EventSourceKind, boolean>> = {
  sqs: false,
  kinesis: false,
  dynamodb: false,
  kafka: true,
  mq: true,
  documentdb: true,
  unknown: true,
};

/**
 * Keyed by region, not role: an ENI carries the role id current at its creation, which a replaced
 * role no longer matches.
 */
const pending = new Map<string, Set<string>>();

export function noteMappingDelete(region: string, mapping: string): void {
  const set = pending.get(region) ?? new Set<string>();
  set.add(mapping);
  pending.set(region, set);
}

export function hasPendingMappings(): boolean {
  return pending.size > 0;
}

export function pendingMappingsInRegion(region: string): string[] {
  return [...(pending.get(region) ?? [])];
}

export function resetPendingMappings(): void {
  pending.clear();
  regionalClients.clear();
}

export function pendingMappingRegions(): string[] {
  return [...pending.keys()];
}

const regionalClients = new Map<string, EC2Client>();

async function ec2ClientFor(region: string): Promise<EC2Client> {
  const own = getAwsClients().ec2;
  const ownRegion = await own.config.region().catch(() => undefined);
  if (ownRegion === region) return own;
  let client = regionalClients.get(region);
  if (!client) {
    client = new EC2Client({ ...ambientClientDefaults(), region });
    regionalClients.set(region, client);
  }
  return client;
}

export const ROLE_ENI_POLL_INTERVAL_MS = 10_000;
/**
 * MSK releases ENIs ~3.5 min after the mapping is gone; keep the cap above that and under the
 * 30-minute resource deadline.
 */
export const ROLE_ENI_MAX_WAIT_MS = 10 * 60_000;

export function mappingEniRequesterId(roleId: string): string {
  return `${roleId}:eni-provisioning-session`;
}

function isAuthorizationError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return (
    name === 'UnauthorizedOperation' || name === 'AccessDenied' || name === 'AccessDeniedException'
  );
}

async function describeRoleMappingEnis(
  ec2: EC2Client,
  roleId: string,
  logger: { debug(message: string): void }
): Promise<string | undefined> {
  const requester = mappingEniRequesterId(roleId);
  const found: NetworkInterface[] = [];
  const seen = new Set<string>();
  let nextToken: string | undefined;
  do {
    let resp;
    try {
      resp = await ec2.send(
        new DescribeNetworkInterfacesCommand({
          Filters: [{ Name: 'requester-id', Values: [requester] }],
          NextToken: nextToken,
        })
      );
    } catch (error) {
      if (isAuthorizationError(error)) {
        logger.debug(
          safeMsg`DescribeNetworkInterfaces refused (${describeAwsFailure(error).summary}); not waiting for event source mapping interfaces`
        );
        return undefined;
      }
      throw error;
    }
    found.push(...(resp.NetworkInterfaces ?? []).filter((ni) => ni.RequesterId === requester));
    nextToken = resp.NextToken;
    if (nextToken !== undefined && seen.has(nextToken)) nextToken = undefined;
    if (nextToken !== undefined) seen.add(nextToken);
  } while (nextToken);
  if (found.length === 0) return undefined;
  return found
    .map((ni) => {
      const groups = (ni.Groups ?? []).map((g) => g.GroupId).join(',');
      return `${ni.NetworkInterfaceId ?? '?'} ${ni.Status ?? 'unknown'}${groups ? ` in ${groups}` : ''}`;
    })
    .join('; ');
}

/**
 * An interrupt must throw, keeping the role so Lambda can still remove the ENIs; the cap or an
 * unreadable listing only warns.
 */
async function waitInRegion(opts: {
  ec2: EC2Client;
  roleId: string;
  region: string;
  logicalId: string;
  resourceType: string;
  logger: { debug(message: string): void; warn(message: string): void };
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const mappings = pendingMappingsInRegion(opts.region);
  if (mappings.length === 0) return;
  const what = `Network interfaces of event source mapping(s) ${mappings.join(', ')} under IAM role ${opts.logicalId}`;
  const watch = startInterruptWatch(`${what} wait`);
  try {
    await waitForGoneAfterDelete({
      what,
      resourceType: opts.resourceType,
      describe: () => describeRoleMappingEnis(opts.ec2, opts.roleId, opts.logger),
      stopped:
        `IAM role ${opts.logicalId}: cdkd stopped waiting for Lambda to remove the network ` +
        `interfaces of event source mapping(s) ${mappings.join(', ')} before deleting the role`,
      consequence:
        'Lambda removes such an interface only while the role exists. Past the cap or an ' +
        'unreadable listing cdkd deletes the role, and an interface left then stays `available` ' +
        'and blocks the delete of its security group and subnets (aws ec2 ' +
        'delete-network-interface removes it); on Ctrl-C the role is kept, so Lambda can still ' +
        'remove them. An interface still `in-use` can belong to another event source mapping ' +
        'that uses this role.',
      logger: opts.logger,
      pollIntervalMs: opts.pollIntervalMs ?? ROLE_ENI_POLL_INTERVAL_MS,
      maxWaitMs: opts.maxWaitMs ?? ROLE_ENI_MAX_WAIT_MS,
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
    if (watch.isInterrupted()) throw watch.onInterrupted();
  } finally {
    watch.dispose();
  }
}

export async function waitForRoleMappingEnis(opts: {
  roleId: string;
  logicalId: string;
  resourceType: string;
  logger: { debug(message: string): void; warn(message: string): void };
  clientFor?: (region: string) => Promise<EC2Client>;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const regions = pendingMappingRegions();
  if (regions.length === 0) return;
  const now = opts.now ?? Date.now;
  const capMs = halfTimeoutWaitCapMs(opts.resourceType, opts.maxWaitMs ?? ROLE_ENI_MAX_WAIT_MS);
  const startedAt = now();
  for (const region of regions) {
    let ec2: EC2Client;
    try {
      ec2 = await (opts.clientFor ?? ec2ClientFor)(region);
    } catch (error) {
      opts.logger.debug(
        safeMsg`Not waiting for event source mapping interfaces in ${region}: no EC2 client (${describeAwsFailure(error).summary})`
      );
      continue;
    }
    await waitInRegion({
      ec2,
      roleId: opts.roleId,
      region,
      logicalId: opts.logicalId,
      resourceType: opts.resourceType,
      logger: opts.logger,
      maxWaitMs: Math.max(0, capMs - (now() - startedAt)),
      ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
  }
}
