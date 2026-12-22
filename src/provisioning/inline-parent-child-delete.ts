import {
  DescribeAddressesCommand,
  DescribeSubnetsCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { GetSubscriptionAttributesCommand, type SNSClient } from '@aws-sdk/client-sns';
import type { ResourceDeleteResult } from '../types/resource.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { inlineParentHold, leftToInlineParent } from './inline-parent-holders.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';

type Bag = Record<string, unknown>;

/** The clients of the region the record is in. */
export interface InlineParentClients {
  readonly ec2: () => Promise<EC2Client>;
  readonly sns: <T>(use: (client: SNSClient) => Promise<T>) => Promise<T>;
}

const readable = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !isRedactedRecordedValue(value);

interface LiveChild {
  /** The properties a hold compares. */
  readonly properties: Bag;
  /** The object is there under another id, so the child's own is gone. */
  readonly underAnotherId?: boolean;
}

/** `gone`: nothing the child could hold is there. */
const LIVE_CHILD: Readonly<
  Record<
    string,
    (clients: InlineParentClients, physicalId: string, recorded: Bag) => Promise<LiveChild | 'gone'>
  >
> = {
  'AWS::SNS::Subscription': async ({ sns }, physicalId) => {
    const { Attributes } = await sns((client) =>
      client.send(new GetSubscriptionAttributesCommand({ SubscriptionArn: physicalId }))
    );
    return {
      properties: { Protocol: Attributes?.['Protocol'], Endpoint: Attributes?.['Endpoint'] },
    };
  },
  'AWS::EC2::EIPAssociation': async ({ ec2 }, physicalId, { AllocationId, EIP }) => {
    const { Addresses } = await (
      await ec2()
    ).send(
      new DescribeAddressesCommand(
        readable(AllocationId)
          ? { AllocationIds: [AllocationId] }
          : readable(EIP)
            ? { PublicIps: [EIP] }
            : { Filters: [{ Name: 'association-id', Values: [physicalId] }] }
      )
    );
    const address = Addresses?.[0];
    if (!address?.InstanceId) return 'gone';
    return {
      properties: {
        AllocationId: address.AllocationId,
        EIP: address.PublicIp,
        InstanceId: address.InstanceId,
      },
      underAnotherId: address.AssociationId !== physicalId,
    };
  },
  'AWS::EC2::SubnetCidrBlock': async ({ ec2 }, physicalId) => {
    const { Subnets } = await (
      await ec2()
    ).send(
      new DescribeSubnetsCommand({
        Filters: [{ Name: 'ipv6-cidr-block-association.association-id', Values: [physicalId] }],
      })
    );
    const block = Subnets?.[0]?.Ipv6CidrBlockAssociationSet?.find(
      (entry) => entry.AssociationId === physicalId
    );
    if (block === undefined) return 'gone';
    return {
      properties: { SubnetId: Subnets![0]!.SubnetId, Ipv6CidrBlock: block.Ipv6CidrBlock },
    };
  },
};

/** The child as AWS has it; `undefined` when the read failed. */
export async function readLiveChild(
  site: {
    readonly childType: string;
    readonly logicalId: string;
    readonly clients: InlineParentClients;
    readonly logger: { debug(message: string): void };
  },
  physicalId: string,
  recorded: Bag
): Promise<LiveChild | 'gone' | undefined> {
  const { childType, logicalId, clients, logger } = site;
  if (!Object.hasOwn(LIVE_CHILD, childType)) return undefined;
  try {
    return await LIVE_CHILD[childType]!(clients, physicalId, recorded);
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'NotFoundException') return 'gone';
    logger.debug(
      safeMsg`${logicalId}: reading its live association failed: ${describeAwsFailure(error).summary}`
    );
    return undefined;
  }
}

/**
 * The delete's result when a surviving parent record holds the child's object, so nothing is sent.
 * A value the child's record does not show in plain text is read from AWS.
 */
export async function childLeftToInlineParent(
  site: {
    readonly resourceType: string;
    readonly logicalId: string;
    readonly physicalId: string;
    readonly clients: InlineParentClients;
    readonly logger: {
      debug(message: string): void;
      info(message: string): void;
      warn(message: string): void;
    };
  },
  properties: Bag | undefined,
  recreatedAs: Readonly<Bag> | undefined
): Promise<ResourceDeleteResult | undefined> {
  const { resourceType: childType, logicalId, physicalId, logger } = site;
  let compared = properties;
  let underAnotherId = false;
  const hold = inlineParentHold(childType, logicalId, physicalId, properties, recreatedAs);
  if (hold.kind === 'none') return undefined;
  if (hold.kind === 'unreadable' && hold.liveChildTells) {
    const recorded = properties ?? {};
    const live = await readLiveChild({ ...site, childType }, physicalId, recorded);
    if (live === 'gone') return undefined;
    if (live !== undefined) {
      const { NetworkInterfaceId: _byInterface, ...rest } = recorded;
      compared = { ...rest };
      const always = ['InstanceId', 'Ipv6CidrBlock'];
      for (const [key, value] of Object.entries(live.properties)) {
        if (isRedactedRecordedValue(compared[key]) || always.includes(key)) compared[key] = value;
      }
      underAnotherId = live.underAnotherId === true;
    }
  }
  if (!leftToInlineParent(childType, logicalId, physicalId, compared, recreatedAs, logger)) {
    return undefined;
  }
  // With its own id gone, a rollback has nothing to re-adopt.
  return underAnotherId ? { outcome: 'deleted' } : { outcome: 'deleted', handedOver: true };
}
