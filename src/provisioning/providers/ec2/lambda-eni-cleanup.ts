import {
  DeleteNetworkInterfaceCommand,
  DescribeNetworkInterfacesCommand,
  type EC2Client,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

type CleanupLogger = { debug(message: string): void };

export type LambdaEniScope = { readonly name: 'group-id' | 'subnet-id'; readonly id: string };

/**
 * Event source mapping ENIs have a hash Description (the description glob misses them) and this
 * RequesterId.
 */
export const LAMBDA_ENI_PROVISIONING_REQUESTER = /^AROA[A-Z0-9]+:eni-provisioning-session$/;

export const LAMBDA_VPC_ENI_DESCRIPTION_GLOB = 'AWS Lambda VPC ENI-*';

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
    nextToken = resp.NextToken;
    if (nextToken !== undefined && seen.has(nextToken)) nextToken = undefined;
    if (nextToken !== undefined) seen.add(nextToken);
  } while (nextToken);
  return out;
}

export async function cleanupLambdaEnisInScope(
  ec2: EC2Client,
  logger: CleanupLogger,
  label: string,
  scope: LambdaEniScope
): Promise<number> {
  const where = { Name: scope.name, Values: [scope.id] };
  const found = new Map<string, string>();
  // Deletion safety: re-check the scope on each listed interface; do not trust the server-side
  // filter.
  const inScope = (ni: NetworkInterface): boolean =>
    scope.name === 'group-id'
      ? (ni.Groups ?? []).some((g) => g.GroupId === scope.id)
      : ni.SubnetId === scope.id;
  // List separately: one throttled listing must not cost the other's deletes.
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
