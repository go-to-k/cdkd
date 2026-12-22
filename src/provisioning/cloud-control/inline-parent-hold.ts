import { isDeepStrictEqual } from 'node:util';
import {
  DescribeAddressesCommand,
  DescribeSubnetsCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { ListSubscriptionsByTopicCommand, type Subscription } from '@aws-sdk/client-sns';
import { getCurrentResourceSecrets } from '../../deployment/resource-secrets-scope.js';
import { recordLogOnlyValue } from '../../deployment/secret-redaction.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { scalarText } from '../comparable-scalars.js';
import type { InlineParentClients } from '../inline-parent-child-delete.js';
import { inlineChildHolds, leftToInlineChild, warnUntoldChild } from '../inline-parent-holders.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';

type Bag = Record<string, unknown>;
interface Site {
  readonly resourceType: string;
  readonly logicalId: string;
  /** Check the recorded region before they answer a client. */
  readonly clients: InlineParentClients;
  readonly logger: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
  };
}

const EIP_ASSOCIATION = 'AWS::EC2::EIPAssociation';

async function answered(
  site: Site,
  physicalId: string,
  read: (ec2: EC2Client, physicalId: string) => Promise<(string | undefined)[]>
): Promise<(string | undefined)[] | undefined> {
  const ec2 = await site.clients.ec2();
  try {
    return await read(ec2, physicalId);
  } catch (error) {
    site.logger.debug(
      safeMsg`${site.logicalId}: reading its live association failed: ${describeAwsFailure(error).summary}`
    );
    return undefined;
  }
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

interface Planned {
  readonly properties: Bag;
  readonly previous: Bag;
  readonly context: UpdateContext | undefined;
}

const listOf = (value: unknown): Bag[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is Bag => typeof entry === 'object' && entry !== null)
    : [];

/** `undefined` when the read failed. */
async function liveSubscriptions(site: Site, arn: string): Promise<Subscription[] | undefined> {
  try {
    return await site.clients.sns(async (client) => {
      const all: Subscription[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListSubscriptionsByTopicCommand({ TopicArn: arn, ...(token && { NextToken: token }) })
        );
        all.push(...(page.Subscriptions ?? []));
        token = page.NextToken;
      } while (token);
      return all;
    });
  } catch (error) {
    site.logger.debug(
      safeMsg`${site.logicalId}: listing its live subscriptions failed: ${describeAwsFailure(error).summary}`
    );
    return undefined;
  }
}

const isArn = (id: string | undefined): boolean => id?.startsWith('arn:') === true;

/**
 * The handler unsubscribes what a new list leaves out, whether or not this update dropped it, so a
 * list that is written also carries what the surviving children hold. One deleted by hand is left
 * out, or the handler would create it again under an ARN no record has.
 */
async function withHeldSubscriptions(site: Site, arn: string, plan: Planned): Promise<Planned> {
  const { logicalId, logger } = site;
  const child = 'AWS::SNS::Subscription';
  const key = 'Subscription';
  const unsettled = plan.context?.unsettledProperties?.has(key) === true;
  if (!unsettled && isDeepStrictEqual(plan.properties[key], plan.previous[key])) return plan;
  const spell = (entry: Bag): string =>
    JSON.stringify([scalarText(entry['Protocol']), scalarText(entry['Endpoint'])]);
  const desired = listOf(plan.properties[key]);
  const recorded = listOf(plan.previous[key]);
  const sent = new Set(desired.map(spell));
  const kept = new Map<string, Bag>();
  const holds = inlineChildHolds(child, logicalId, arn, {}).filter(
    ({ properties }) => !sent.has(spell(properties))
  );
  if (holds.length === 0) return plan;
  const live = await liveSubscriptions(site, arn);
  for (const { holder, namesParent, physicalId, properties } of holds) {
    let own = properties;
    const redacted = [own['Protocol'], own['Endpoint']].some(isRedactedRecordedValue);
    if (!namesParent || (live === undefined && redacted)) {
      warnUntoldChild(child, logicalId, holder, logger);
      continue;
    }
    if (live !== undefined) {
      // A subscription confirmed after its create is still recorded under a placeholder id.
      const found = live.find(({ SubscriptionArn, Protocol, Endpoint }) =>
        isArn(physicalId)
          ? SubscriptionArn === physicalId
          : isArn(SubscriptionArn) && spell({ Protocol, Endpoint }) === spell(own)
      );
      if (found === undefined) continue;
      if (redacted) own = { Protocol: found.Protocol, Endpoint: found.Endpoint };
      const secrets = getCurrentResourceSecrets();
      if (redacted && secrets !== undefined && found.Endpoint !== undefined) {
        recordLogOnlyValue(secrets, found.Endpoint);
      }
    }
    if (unset(own['Protocol']) || unset(own['Endpoint']) || sent.has(spell(own))) continue;
    kept.set(spell(own), { Protocol: own['Protocol'], Endpoint: own['Endpoint'] });
    logger.info(
      safeMsg`  ${logicalId}: ${holder} of this stack holds a subscription its ${key} does not declare, so it was left in place`
    );
  }
  if (kept.size === 0) return plan;
  // When every entry it drops is held, there is nothing to write.
  const stays = recorded.every((entry) => sent.has(spell(entry)) || kept.has(spell(entry)));
  const had = new Set(recorded.map(spell));
  const same = stays && desired.every((entry) => had.has(spell(entry)));
  return {
    ...plan,
    properties: {
      ...plan.properties,
      [key]: same && !unsettled ? plan.previous[key] : [...desired, ...kept.values()],
    },
  };
}

/** The record keeps what the template declares, not the held entries sent with it. */
export function withDeclaredSubscription(
  result: ResourceUpdateResult,
  declared: Bag
): ResourceUpdateResult {
  if (result.effectiveProperties === undefined) return result;
  const { Subscription: _sent, ...rest } = result.effectiveProperties;
  return {
    ...result,
    effectiveProperties: {
      ...rest,
      ...(Object.hasOwn(declared, 'Subscription') && { Subscription: declared['Subscription'] }),
    },
  };
}

/**
 * What to send for an update that drops what a surviving child holds, without the
 * dropped property: the handler detaches whatever its patch removes.
 */
export async function withoutWhatInlineChildHolds(
  site: Site,
  physicalId: string,
  properties: Bag,
  previous: Bag,
  context: UpdateContext | undefined
): Promise<Planned> {
  const { resourceType, logicalId, logger } = site;
  const same = { properties, previous, context };
  if (resourceType === 'AWS::SNS::Topic') return withHeldSubscriptions(site, physicalId, same);
  if (!Object.hasOwn(PARENTS, resourceType)) return same;
  const { child, key, live } = PARENTS[resourceType]!;
  const unsettled = context?.unsettledProperties;
  if (!unset(properties[key]) || (unset(previous[key]) && unsettled?.has(key) !== true))
    return same;
  const holds = inlineChildHolds(child, logicalId, physicalId, previous[key]);
  if (holds.length === 0) return same;
  if (!leftToInlineChild(child, logicalId, holds, logger)) {
    const ids = await answered(site, physicalId, live);
    if (ids === undefined) {
      warnUntoldChild(child, logicalId, holds[0]!.holder, logger);
      return same;
    }
    if (!leftToInlineChild(child, logicalId, holds, logger, ids)) return same;
  }
  const { [key]: _held, ...rest } = previous;
  return {
    properties,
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
