import { waitUnlessInterrupted } from './handler-settle.js';

type Model = Record<string, unknown>;

/**
 * EC2 can still be draining the last secondary address when Cloud Control
 * reports SUCCESS (#8336). Confirm the clear without repeating the update.
 * A cleared gateway omits both fields. Require a gateway model so that a
 * missing response cannot confirm an empty list.
 */
export async function confirmNatClear(
  model: Model,
  reread: () => Promise<Model | undefined>,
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
    const fresh = await reread();
    if (!fresh) return undefined;
    model = fresh;
  }
}
