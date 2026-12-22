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
  model: Bag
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
