import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { EC2Provider } from '../ec2-provider.js';
import { configBooleanRefusal, configStringRefusal } from '../../config-shape.js';
import { refusedBeforeApplying } from './instance-support.js';

// cfn-verdict: ec2-instance-update-shape-guards (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Do not refuse `CreditSpecification: {}`: CloudFormation accepts it and leaves the credit option
 * alone.
 */
export function guardInPlaceMemberShapes(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  const refusal =
    configBooleanRefusal(properties, 'Monitoring', resourceType) ??
    configBooleanRefusal(properties, 'DisableApiTermination', resourceType) ??
    creditSpecificationRefusal(properties['CreditSpecification'], resourceType);
  if (refusal === undefined) return;
  if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
    this.logger.warn(safeMsg`${refusal}. cdkd leaves the live value as it is.`);
    return;
  }
  throw refusedBeforeApplying(
    new ProvisioningError(
      refusal + safeMsg`. The instance ${logicalId} was not updated.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export function creditSpecificationRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  const path = `${resourceType} CreditSpecification`;
  return (
    configStringRefusal(value, 'CPUCredits', '', path) ??
    configStringRefusal(value, 'CpuCredits', '', path)
  );
}

export function enaSrdSpecificationRefusal(
  networkInterfaces: unknown,
  resourceType: string
): string | undefined {
  if (!Array.isArray(networkInterfaces)) return undefined;
  for (const [i, ni] of networkInterfaces.entries()) {
    if (ni === null || typeof ni !== 'object' || Array.isArray(ni)) continue;
    const spec = (ni as Record<string, unknown>)['EnaSrdSpecification'];
    const path = `${resourceType} NetworkInterfaces[${i}].EnaSrdSpecification`;
    const refusal =
      configBooleanRefusal(spec, 'EnaSrdEnabled', path) ??
      (spec !== null && typeof spec === 'object'
        ? configBooleanRefusal(
            (spec as Record<string, unknown>)['EnaSrdUdpSpecification'],
            'EnaSrdUdpEnabled',
            `${path}.EnaSrdUdpSpecification`
          )
        : undefined);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

export function networkInterfaceBooleansRefusal(
  networkInterfaces: unknown,
  resourceType: string
): string | undefined {
  if (!Array.isArray(networkInterfaces)) return undefined;
  for (const [i, ni] of networkInterfaces.entries()) {
    if (ni === null || typeof ni !== 'object' || Array.isArray(ni)) continue;
    const path = `${resourceType} NetworkInterfaces[${i}]`;
    for (const key of [
      'AssociatePublicIpAddress',
      'AssociateCarrierIpAddress',
      'DeleteOnTermination',
    ]) {
      const refusal = configBooleanRefusal(ni, key, path);
      if (refusal !== undefined) return refusal;
    }
    const addresses = (ni as Record<string, unknown>)['PrivateIpAddresses'];
    if (!Array.isArray(addresses)) continue;
    for (const [j, address] of addresses.entries()) {
      if (address === null || typeof address !== 'object' || Array.isArray(address)) continue;
      const refusal = configBooleanRefusal(address, 'Primary', `${path}.PrivateIpAddresses[${j}]`);
      if (refusal !== undefined) return refusal;
    }
  }
  return undefined;
}

export const instanceUpdateGuardMethods = {
  guardInPlaceMemberShapes,
};
