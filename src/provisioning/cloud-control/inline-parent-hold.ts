import {
  DescribeAddressesCommand,
  DescribeSubnetsCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { UpdateContext } from '../../types/resource.js';
import {
  inlineChildHold,
  inlineParentHold,
  leftToInlineChild,
  leftToInlineParent,
} from '../inline-parent-holders.js';

type Bag = Record<string, unknown>;
interface Site {
  readonly resourceType: string;
  readonly logicalId: string;
  /** Checks the recorded region before it answers a client. */
  readonly ec2: () => Promise<EC2Client>;
  readonly logger: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
  };
}

const EIP_ASSOCIATION = 'AWS::EC2::EIPAssociation';

async function answered<T>(
  site: Site,
  read: (ec2: EC2Client) => Promise<T>
): Promise<T | undefined> {
  const ec2 = await site.ec2();
  try {
    return await read(ec2);
  } catch (error) {
    site.logger.debug(
      safeMsg`${site.logicalId}: reading its live association failed: ${describeAwsFailure(error).summary}`
    );
    return undefined;
  }
}

/** An association by network interface is compared by the instance its address is on. */
export async function childLeftToInlineParent(
  site: Site,
  properties: Bag | undefined,
  recreatedAs: Readonly<Bag> | undefined
): Promise<boolean> {
  const { resourceType, logicalId, logger } = site;
  let compared = properties;
  if (
    resourceType === EIP_ASSOCIATION &&
    properties !== undefined &&
    inlineParentHold(resourceType, logicalId, properties, recreatedAs).kind === 'unreadable'
  ) {
    const { AllocationId: allocation, EIP: ip } = properties;
    const found = await answered(site, (ec2) =>
      ec2.send(
        new DescribeAddressesCommand(
          typeof allocation === 'string' && allocation !== ''
            ? { AllocationIds: [allocation] }
            : { PublicIps: [String(ip)] }
        )
      )
    );
    const address = found?.Addresses?.[0];
    if (address !== undefined) {
      if (!address.InstanceId) return false;
      const { NetworkInterfaceId: _live, ...rest } = properties;
      compared = { ...rest, InstanceId: address.InstanceId };
    }
  }
  return leftToInlineParent(resourceType, logicalId, compared, recreatedAs, logger);
}

const PARENTS: Readonly<
  Record<
    string,
    {
      readonly child: string;
      readonly key: string;
      readonly live: (ec2: EC2Client, physicalId: string) => Promise<(string | undefined)[]>;
    }
  >
> = {
  'AWS::EC2::EIP': {
    child: EIP_ASSOCIATION,
    key: 'InstanceId',
    live: async (ec2, physicalId) => {
      const { Addresses } = await ec2.send(
        new DescribeAddressesCommand({ PublicIps: [physicalId.split('|')[0]!] })
      );
      return [Addresses?.[0]?.AssociationId, Addresses?.[0]?.NetworkInterfaceId];
    },
  },
  'AWS::EC2::Subnet': {
    child: 'AWS::EC2::SubnetCidrBlock',
    key: 'Ipv6CidrBlock',
    live: async (ec2, physicalId) => {
      const { Subnets } = await ec2.send(new DescribeSubnetsCommand({ SubnetIds: [physicalId] }));
      return (Subnets?.[0]?.Ipv6CidrBlockAssociationSet ?? [])
        .filter((entry) => entry.Ipv6CidrBlockState?.State === 'associated')
        .map((entry) => entry.AssociationId);
    },
  },
};

const unset = (value: unknown): boolean => value === undefined || value === null || value === '';

/**
 * The previous side and context of an update that drops what a surviving child holds, without the
 * dropped property: the handler detaches whatever its patch removes.
 */
export async function withoutWhatInlineChildHolds(
  site: Site,
  physicalId: string,
  properties: Bag,
  previous: Bag,
  context: UpdateContext | undefined
): Promise<{ previous: Bag; context: UpdateContext | undefined }> {
  const { resourceType, logicalId, logger } = site;
  const same = { previous, context };
  if (!Object.hasOwn(PARENTS, resourceType)) return same;
  const { child, key, live } = PARENTS[resourceType]!;
  const unsettled = context?.unsettledProperties;
  if (!unset(properties[key]) || (unset(previous[key]) && unsettled?.has(key) !== true))
    return same;
  const hold = inlineChildHold(child, logicalId, physicalId, previous[key]);
  if (hold === undefined) return same;
  const ids =
    hold.kind === 'unreadable'
      ? ((await answered(site, (ec2) => live(ec2, physicalId))) ?? [])
      : [];
  if (!leftToInlineChild(child, logicalId, hold, logger, ids)) return same;
  const { [key]: _held, ...rest } = previous;
  return {
    previous: rest,
    context:
      unsettled?.has(key) === true
        ? {
            ...context,
            unsettledProperties: new Set([...unsettled].filter((name) => name !== key)),
          }
        : context,
  };
}
