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
import { resolvedResourceTimeoutMs } from './resource-timeout-registry.js';

/**
 * go-to-k/cdkd#7936: an IAM role's delete waits until Lambda has removed the
 * network interfaces of the event source mappings this process deleted under
 * that role.
 *
 * Lambda creates a VPC mapping's interface under the function's execution
 * role (`RequesterId` `<role id>:eni-provisioning-session`) and removes it
 * after the mapping is deleted, but only while that role still exists. For a
 * self-managed Kafka mapping the interface goes with the mapping, which the
 * mapping's delete already waits for (#7934). For MSK it is released minutes
 * LATER (measured us-west-2: the mapping gone at +25 s, the interface `in-use`
 * until ~+3.5 min): a role deleted in between strands the interface
 * `available` for good, in whatever security group it sits, a cluster's
 * outside the stack included, where nothing of the stack's ever cleans it.
 * CloudFormation's delete of the same template leaves nothing.
 *
 * The wait lives in the ROLE's delete, the one step that strands the
 * interface: a mapping removed while its role stays (a template update, a
 * role outside the stack) costs nothing, and the interfaces are judged by
 * the role id step 0 of the role's delete already read. The IAM role
 * provider serves every stack, so the wait is gated on this registry: a role
 * no deleted mapping named makes no extra call. Registered only for the kinds
 * that can place interfaces in a VPC ({@link KIND_HAS_VPC_INTERFACES}).
 */

/**
 * Whether a mapping of the kind can own interfaces Lambda creates in a VPC.
 * A `Record` over every kind: a kind added to the classifier fails the build
 * until it is decided here. `unknown` registers: an unread kind waits, as
 * CloudFormation's slower delete effectively does.
 */
export const KIND_HAS_VPC_INTERFACES: Readonly<Record<EventSourceKind, boolean>> = {
  // Lambda polls these from its own fleet; no interface in the user's VPC.
  sqs: false,
  kinesis: false,
  dynamodb: false,
  // MSK (the cluster's subnets / groups) and self-managed Kafka
  // (`VPC_SUBNET` / `VPC_SECURITY_GROUP`).
  kafka: true,
  // Amazon MQ: the broker's VPC (unmeasured: `CreateBroker` refuses this
  // account's credentials; registered because it CAN have interfaces).
  mq: true,
  // DocumentDB: the cluster's VPC.
  documentdb: true,
  unknown: true,
};

/**
 * Region -> logical ids of the mappings this process deleted there. Keyed by
 * REGION, not by the function's role: an interface carries the role id that
 * was current when Lambda created it, so a deploy that replaces the role and
 * removes the mapping leaves the interfaces under the OLD role, which a key
 * read from the function at the mapping's delete would miss. Every role
 * deleted afterwards in the region checks the interfaces under its own role
 * id instead: one listing, and a wait only when one is there.
 */
const pending = new Map<string, Set<string>>();

/** Record that `mapping` (a logical id, for the messages) is being deleted in `region`. */
export function noteMappingDelete(region: string, mapping: string): void {
  const set = pending.get(region) ?? new Set<string>();
  set.add(mapping);
  pending.set(region, set);
}

/** Whether any mapping delete was recorded (no client touched otherwise). */
export function hasPendingMappings(): boolean {
  return pending.size > 0;
}

/** The mappings deleted in `region`. No API call: the common role delete stops here. */
export function pendingMappingsInRegion(region: string): string[] {
  return [...(pending.get(region) ?? [])];
}

/** Tests only. */
export function resetPendingMappings(): void {
  pending.clear();
  regionalClients.clear();
}

/** The regions a mapping delete was recorded in. */
export function pendingMappingRegions(): string[] {
  return [...pending.keys()];
}

/** EC2 clients for regions other than the run's own, one per region. */
const regionalClients = new Map<string, EC2Client>();

/**
 * An EC2 client for `region`: the run's own client when it is in that
 * region, else one built for it (an IAM role is global; a mapping using it
 * can sit in any region).
 */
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

/** How often, and how long, the role's delete waits for the interfaces. */
export const ROLE_ENI_POLL_INTERVAL_MS = 10_000;
/**
 * Measured release after the mapping is gone: ~3.5 min (MSK Serverless,
 * us-west-2, 2026-12-09). The cap leaves room above it and stays under the
 * default 30-minute resource deadline; an explicit `--resource-timeout` lowers
 * it to half (waitForGoneAfterDelete).
 */
export const ROLE_ENI_MAX_WAIT_MS = 10 * 60_000;

/** The `RequesterId` Lambda's provisioning session gives a mapping's interface under `roleId`. */
export function mappingEniRequesterId(roleId: string): string {
  return `${roleId}:eni-provisioning-session`;
}

function isAuthorizationError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return (
    name === 'UnauthorizedOperation' || name === 'AccessDenied' || name === 'AccessDeniedException'
  );
}

/**
 * The role's mapping interfaces still present: `undefined` when none, else a
 * short listing (`eni-... in-use in sg-...`) the wait logs and, at its cap,
 * warns with. The requester is re-checked on each listed interface.
 */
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
      // A caller without ec2:DescribeNetworkInterfaces: every role deleted in
      // such a run would otherwise warn, though none may have an interface.
      // Debug, and the role's delete goes on as before #7936.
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
 * Before a role is stripped and deleted: when this process deleted an event
 * source mapping in the region, wait (bounded) until Lambda has removed every
 * interface its provisioning session made under the role.
 *
 * Every interface under the role is waited for, not only the deleted
 * mapping's: the role's delete strands whichever is left, and the requester
 * names the role, not the mapping. A mapping of the same role this run does
 * NOT delete keeps its interfaces `in-use`; the wait then stops at its cap and
 * warns naming each interface, and the role is deleted as CloudFormation
 * deletes it. The cap and an unreadable listing warn and return: the role's
 * delete is never failed by them. An interrupt (Ctrl-C) throws instead: the
 * role stays, with its record, so Lambda can still remove the interfaces and
 * a re-run deletes it; going on would strand them right after the user
 * stopped the run.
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
  // Per wait (providers serve concurrent resources): seen by the helper's own
  // watch too, which warns and returns; this one turns that into a throw.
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

/**
 * {@link waitInRegion} for every region a mapping delete was recorded in,
 * each with that region's EC2 client: an IAM role is global, so a role this
 * stack deletes can be the execution role of a mapping another region's
 * stack deleted in the same run. The regions share one budget (the cap, or
 * half of an explicit `--resource-timeout`). Nothing recorded: no call.
 */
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
  const userTimeoutMs = resolvedResourceTimeoutMs(opts.resourceType);
  const capMs = Math.min(
    opts.maxWaitMs ?? ROLE_ENI_MAX_WAIT_MS,
    userTimeoutMs === undefined ? Number.POSITIVE_INFINITY : userTimeoutMs / 2
  );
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
