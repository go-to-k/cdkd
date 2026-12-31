import { waitUnlessInterrupted } from './handler-settle.js';

type Model = Record<string, unknown>;

/**
 * EC2 may still drain secondary addresses after SUCCESS; require a model so a missing response
 * cannot confirm an empty list.
 */
export async function confirmNatClear(
  model: Model,
  reread: () => Promise<{ model: Model } | { unanswered?: boolean }>,
  sleep: (ms: number) => Promise<void>
): Promise<Model | undefined> {
  for (let attempt = 0; ; attempt++) {
    const count = model['SecondaryPrivateIpAddressCount'];
    const ips = model['SecondaryPrivateIpAddresses'];
    if (
      (count === undefined || count === 0) &&
      (ips === undefined || (Array.isArray(ips) && ips.length === 0)) &&
      [model['NatGatewayId'], model['SubnetId']].some(
        (id) => typeof id === 'string' && id.length > 0
      )
    )
      return model;

    if (attempt === 3 || !(await waitUnlessInterrupted(sleep, 5000, 'NAT gateway address release')))
      return undefined;
    const read = await reread();
    if ('model' in read) model = read.model;
    else if (read.unanswered !== true) return undefined;
  }
}
