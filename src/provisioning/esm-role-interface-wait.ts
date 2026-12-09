import {
  DescribeNetworkInterfacesCommand,
  type EC2Client,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';
import type { EventSourceKind } from './providers/lambda-eventsource/shared.js';
import { waitForGoneAfterDelete } from './delete-gone-wait.js';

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

/** A role name the mapping's function could not be read for: every role waits. */
export const ANY_ROLE = '*';

type PendingEntry = { readonly region: string; readonly mapping: string };

/** Role name -> mappings this process deleted under it (per region). */
const pending = new Map<string, PendingEntry[]>();

/**
 * Record that `mapping` (a logical id, for the messages) is being deleted
 * under the execution role `roleName` (or {@link ANY_ROLE}) in `region`.
 */
export function noteMappingDeleteUnderRole(
  roleName: string,
  region: string,
  mapping: string
): void {
  const list = pending.get(roleName) ?? [];
  if (!list.some((e) => e.region === region && e.mapping === mapping)) {
    list.push({ region, mapping });
  }
  pending.set(roleName, list);
}

/** Whether any mapping delete was recorded (no client touched otherwise). */
export function hasPendingMappings(): boolean {
  return pending.size > 0;
}

/**
 * The mappings deleted under `roleName` in `region` (named, or under
 * {@link ANY_ROLE}). No API call: the common role delete stops here.
 */
export function pendingMappingsForRole(roleName: string, region: string): string[] {
  const out = new Set<string>();
  for (const key of [roleName, ANY_ROLE]) {
    for (const e of pending.get(key) ?? []) if (e.region === region) out.add(e.mapping);
  }
  return [...out];
}

/** Drop the role's entries once its wait ran (never the {@link ANY_ROLE} ones). */
export function clearPendingMappingsForRole(roleName: string, region: string): void {
  if (roleName === ANY_ROLE) return;
  const kept = (pending.get(roleName) ?? []).filter((e) => e.region !== region);
  if (kept.length === 0) pending.delete(roleName);
  else pending.set(roleName, kept);
}

/** Tests only. */
export function resetPendingMappingRoles(): void {
  pending.clear();
}

/** The role name of an execution role ARN (`arn:...:role/<path>/<name>`). */
export function roleNameFromArn(arn: string | undefined): string | undefined {
  if (arn === undefined) return undefined;
  const m = /^arn:[^:]+:iam::[^:]*:role\/(?:.*\/)?([^/]+)$/.exec(arn);
  return m?.[1];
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

/**
 * The role's mapping interfaces still present: `undefined` when none, else a
 * short listing (`eni-... in-use in sg-...`) the wait logs and, at its cap,
 * warns with. The requester is re-checked on each listed interface.
 */
async function describeRoleMappingEnis(
  ec2: EC2Client,
  roleId: string
): Promise<string | undefined> {
  const requester = mappingEniRequesterId(roleId);
  const found: NetworkInterface[] = [];
  const seen = new Set<string>();
  let nextToken: string | undefined;
  do {
    const resp = await ec2.send(
      new DescribeNetworkInterfacesCommand({
        Filters: [{ Name: 'requester-id', Values: [requester] }],
        NextToken: nextToken,
      })
    );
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
 * source mapping under it, wait (bounded) until Lambda has removed every
 * interface its provisioning session made under the role.
 *
 * Every interface under the role is waited for, not only the deleted
 * mapping's: the role's delete strands whichever is left, and the requester
 * names the role, not the mapping. A mapping of the same role this run does
 * NOT delete keeps its interfaces `in-use`; the wait then stops at its cap and
 * warns naming each interface, and the role is deleted as CloudFormation
 * deletes it. Every non-gone exit (cap, interrupt, an unreadable listing)
 * warns and returns: the role's delete is never failed by this wait.
 */
export async function waitForRoleMappingEnis(opts: {
  ec2: EC2Client;
  roleId: string;
  roleName: string;
  region: string;
  logicalId: string;
  resourceType: string;
  logger: { debug(message: string): void; warn(message: string): void };
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const mappings = pendingMappingsForRole(opts.roleName, opts.region);
  if (mappings.length === 0) return;
  const what = `Network interfaces of event source mapping(s) ${mappings.join(', ')} under IAM role ${opts.logicalId}`;
  await waitForGoneAfterDelete({
    what,
    resourceType: opts.resourceType,
    describe: () => describeRoleMappingEnis(opts.ec2, opts.roleId),
    stopped:
      `IAM role ${opts.logicalId}: cdkd stopped waiting for Lambda to remove the network ` +
      `interfaces of event source mapping(s) ${mappings.join(', ')} before deleting the role`,
    consequence:
      'Lambda removes such an interface only while the role exists: once the role is deleted ' +
      'it stays `available` and blocks the delete of its security group and subnets ' +
      '(aws ec2 delete-network-interface removes it). An interface still `in-use` can belong ' +
      'to another event source mapping that uses this role.',
    logger: opts.logger,
    pollIntervalMs: opts.pollIntervalMs ?? ROLE_ENI_POLL_INTERVAL_MS,
    maxWaitMs: opts.maxWaitMs ?? ROLE_ENI_MAX_WAIT_MS,
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  clearPendingMappingsForRole(opts.roleName, opts.region);
}
