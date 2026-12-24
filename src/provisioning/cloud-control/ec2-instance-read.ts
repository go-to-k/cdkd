import { noteUnreadElement, unreadCause } from '../unread-keys.js';
import type { ReadCurrentStateContext } from '../../types/resource.js';
import { DescribeInstancesCommand, type InstanceBlockDeviceMapping } from '@aws-sdk/client-ec2';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { maskCallerIdentity } from './caller-identity.js';

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Cloud Control's GetResource lags EC2 by minutes on DeleteOnTermination; overlay the flags from
 * DescribeInstances.
 */
export async function overlayLiveDeleteOnTermination(
  this: CloudControlProvider,
  physicalId: string,
  model: Bag,
  context?: ReadCurrentStateContext
): Promise<void> {
  const mappings = model['BlockDeviceMappings'];
  if (!Array.isArray(mappings) || mappings.length === 0) return;
  let live: InstanceBlockDeviceMapping[];
  try {
    const client = await this.ec2ClientInCcRegion(
      'AWS::EC2::Instance',
      'the instance read',
      physicalId
    );
    const resp = await client.send(new DescribeInstancesCommand({ InstanceIds: [physicalId] }));
    live = resp.Reservations?.[0]?.Instances?.[0]?.BlockDeviceMappings ?? [];
  } catch (err) {
    this.logger.debug(
      safeMsg`Could not read the live DeleteOnTermination flags through EC2; keeping Cloud Control's: ${maskCallerIdentity(describeAwsFailure(err).detail)}`
    );
    const recorded = context?.afterOwnWrite === true ? undefined : context?.driftBaseline;
    const devices = Array.isArray(recorded?.['BlockDeviceMappings'])
      ? recorded['BlockDeviceMappings'].map((m) => (isBag(m) ? m['DeviceName'] : undefined))
      : [];
    const unread = mappings.filter(
      (m): m is Bag =>
        isBag(m) && typeof m['DeviceName'] === 'string' && devices.includes(m['DeviceName'])
    );
    if (unread.length > 0) {
      this.logger.warn(
        safeMsg`The DeleteOnTermination flags of the volumes of ${physicalId} were not read (${unreadCause(err, 'ec2:DescribeInstances')}), so those volumes are not compared.`
      );
    }
    for (const m of unread)
      noteUnreadElement(context, 'BlockDeviceMappings', 'DeviceName', m['DeviceName'] as string);
    return;
  }
  for (const mapping of mappings) {
    if (!isBag(mapping) || !isBag(mapping['Ebs'])) continue;
    const device = mapping['DeviceName'];
    const matches = live.filter((m) => m.DeviceName === device);
    const flag = matches.length === 1 ? matches[0]!.Ebs?.DeleteOnTermination : undefined;
    if (typeof flag === 'boolean')
      mapping['Ebs'] = { ...mapping['Ebs'], DeleteOnTermination: flag };
  }
}
