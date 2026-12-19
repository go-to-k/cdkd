import {
  DeleteNetworkInterfaceCommand,
  DescribeNetworkInterfacesCommand,
  type EC2Client,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

/** Minimal logger surface used here. */
type CleanupLogger = { debug(message: string): void };

/** The scope a cleanup lists in: the security group or subnet being deleted. */
export type LambdaEniScope = { readonly name: 'group-id' | 'subnet-id'; readonly id: string };

/**
 * The `RequesterId` of an interface Lambda creates for an event source
 * mapping in a VPC: the function's execution role's id (`AROA...`) and the
 * session Lambda assumes it under (go-to-k/cdkd#7934, measured us-west-2:
 * self-managed Kafka and MSK mappings; the role id matched the stack's role).
 * Such an interface's `Description` is a bare hash, so the description glob
 * below never finds it.
 */
export const LAMBDA_ENI_PROVISIONING_REQUESTER = /^AROA[A-Z0-9]+:eni-provisioning-session$/;

/** The description Lambda gives a function's VPC interfaces (and a DocumentDB mapping's). */
export const LAMBDA_VPC_ENI_DESCRIPTION_GLOB = 'AWS Lambda VPC ENI-*';

/**
 * Whether a listed interface is a mapping's interface Lambda left behind:
 * `available`, attached to nothing, and created under Lambda's ENI
 * provisioning session. Lambda deletes such an interface itself while the
 * execution role it was created under exists; once that role is deleted it
 * stays `available` for good (go-to-k/cdkd#7934: 19+ minutes measured) and
 * blocks the delete of its security group and subnet. An interface in use,
 * attached, or made by anyone else is never selected.
 */
export function isStrandedLambdaProvisionedEni(ni: NetworkInterface): boolean {
  return (
    ni.Status === 'available' &&
    ni.Attachment === undefined &&
    typeof ni.RequesterId === 'string' &&
    LAMBDA_ENI_PROVISIONING_REQUESTER.test(ni.RequesterId)
  );
}

async function describe(
  ec2: EC2Client,
  filters: Array<{ Name: string; Values: string[] }>
): Promise<NetworkInterface[]> {
  const out: NetworkInterface[] = [];
  const seen = new Set<string>();
  let nextToken: string | undefined;
  do {
    const resp = await ec2.send(
      new DescribeNetworkInterfacesCommand({ Filters: filters, NextToken: nextToken })
    );
    out.push(...(resp.NetworkInterfaces ?? []));
    // A token seen before (A -> B -> A) would loop forever.
    nextToken = resp.NextToken;
    if (nextToken !== undefined && seen.has(nextToken)) nextToken = undefined;
    if (nextToken !== undefined) seen.add(nextToken);
  } while (nextToken);
  return out;
}

/**
 * Best-effort: delete the Lambda interfaces that keep a security group or
 * subnet from being deleted, then return; the caller retries its delete.
 *
 * Two kinds are selected, each listed inside `scope` only (the scope and
 * each selecting field are re-checked on the listed interface):
 *  - a function's VPC interfaces, by Lambda's description (any status: an
 *    in-use one simply refuses the delete and is retried next round);
 *  - an event source mapping's interface Lambda can no longer remove
 *    ({@link isStrandedLambdaProvisionedEni}), checked on every field of the
 *    listed interface, not only by the server-side filters.
 *
 * A failed listing or delete is logged at debug and swallowed: the caller's
 * own delete reports what still blocks it. Answers how many selected
 * interfaces are left (their delete refused: one still in use, or a failed
 * call); a failed listing counts none.
 */
export async function cleanupLambdaEnisInScope(
  ec2: EC2Client,
  logger: CleanupLogger,
  label: string,
  scope: LambdaEniScope
): Promise<number> {
  const where = { Name: scope.name, Values: [scope.id] };
  const found = new Map<string, string>();
  // The scope is re-checked on the listed interface, not trusted to the filter.
  const inScope = (ni: NetworkInterface): boolean =>
    scope.name === 'group-id'
      ? (ni.Groups ?? []).some((g) => g.GroupId === scope.id)
      : ni.SubnetId === scope.id;
  // Each listing on its own: a throttled one must not cost the other's deletes.
  const list = async (
    filters: Array<{ Name: string; Values: string[] }>,
    keep: (ni: NetworkInterface) => boolean
  ): Promise<void> => {
    try {
      for (const ni of await describe(ec2, [where, ...filters])) {
        if (ni.NetworkInterfaceId && inScope(ni) && keep(ni)) {
          found.set(ni.NetworkInterfaceId, ni.Status ?? 'unknown');
        }
      }
    } catch (err) {
      logger.debug(
        safeMsg`${label}: DescribeNetworkInterfaces failed for ${scope.id}: ${describeAwsFailure(err).detail}`
      );
    }
  };
  await list([{ Name: 'description', Values: [LAMBDA_VPC_ENI_DESCRIPTION_GLOB] }], (ni) =>
    (ni.Description ?? '').startsWith(LAMBDA_VPC_ENI_DESCRIPTION_GLOB.slice(0, -1))
  );
  await list(
    [
      { Name: 'status', Values: ['available'] },
      { Name: 'requester-id', Values: ['*:eni-provisioning-session'] },
    ],
    isStrandedLambdaProvisionedEni
  );
  let left = 0;
  await Promise.all(
    [...found].map(async ([id, status]) => {
      try {
        await ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: id }));
        logger.debug(safeMsg`${label}: deleted Lambda ENI ${id} in ${scope.id}`);
      } catch (err) {
        left++;
        logger.debug(
          safeMsg`${label}: ENI ${id} (status=${status}) not yet deletable: ${describeAwsFailure(err).detail}`
        );
      }
    })
  );
  return left;
}
