import { isDeepStrictEqual } from 'node:util';
import {
  DescribeAddressesCommand,
  DescribeSubnetsCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { getCurrentResourceSecrets } from '../../deployment/resource-secrets-scope.js';
import { recordLogOnlyValue } from '../../deployment/secret-redaction.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { scalarText } from '../comparable-scalars.js';
import { readLiveChild, type InlineParentClients } from '../inline-parent-child-delete.js';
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

/**
 * The handler unsubscribes what a new list leaves out, whether or not this update dropped it, so a
 * list that is written also carries what the surviving children hold.
 */
async function withHeldSubscriptions(site: Site, arn: string, plan: Planned): Promise<Planned> {
  const { logicalId, logger, clients } = site;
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
  for (const { holder, namesParent, physicalId, properties } of inlineChildHolds(
    child,
    logicalId,
    arn,
    {}
  )) {
    let own = properties;
    if (!namesParent) {
      warnUntoldChild(child, logicalId, holder, logger);
      continue;
    }
    if ([own['Protocol'], own['Endpoint']].some(isRedactedRecordedValue)) {
      const from = { childType: child, logicalId: holder, clients, logger };
      const live = await readLiveChild(from, physicalId, own);
      if (live === 'gone') continue;
      if (live === undefined) {
        warnUntoldChild(child, logicalId, holder, logger);
        continue;
      }
      own = live.properties;
      const secrets = getCurrentResourceSecrets();
      if (secrets !== undefined && typeof own['Endpoint'] === 'string') {
        recordLogOnlyValue(secrets, own['Endpoint']);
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
