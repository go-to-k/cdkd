/**
 * The pre-flight guards `updateInstance` runs on the desired bag before any
 * mutating call, split from `instance-update.ts` (go-to-k/cdkd#7946, size cap).
 */
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { EC2Provider } from '../ec2-provider.js';
import { configBooleanRefusal, configStringRefusal } from '../../config-shape.js';
import { refusedBeforeApplying } from './instance-support.js';

// cfn-verdict: ec2-instance-update-shape-guards (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * go-to-k/cdkd#7946: a `CreditSpecification` that is not an object, or whose
 * `CPUCredits` is not a string, has no credit option `readCpuCredits` can
 * read, so the update used to skip it silently. CloudFormation refuses such a
 * value at template validation. Refused before any call (the create's twin is
 * in `buildLaunchOnlyInstanceOptions`); a state replay, whose record the user
 * cannot edit, warns and leaves the live credit option as it is.
 *
 * Not refused: `CreditSpecification: {}` (no `CPUCredits`). CloudFormation
 * accepts it and leaves the credit option alone on an update (`standard`
 * kept, #7683 batch 8) and launches with the instance family's default on a
 * create (`unlimited` for a t3.nano, us-west-2, 2026-12-10) — exactly what
 * the request with no credit option does.
 *
 * Also a `Monitoring` that is not a boolean: the update used to skip it
 * (`coerceBool` read nothing), while CloudFormation fails it ("Model
 * validation failed (#/Monitoring: expected type: Boolean, found: String)",
 * measured with `'yes'`, us-west-2, 2026-12-10).
 *
 * go-to-k/cdkd#8016: a `DisableApiTermination` that is not a boolean, which
 * the update used to skip the same way. CloudFormation reads `'True'` /
 * `'FALSE'` as the boolean (`coerceCfnBoolean`), so only an unreadable value
 * (`'yes'`, `null`) is refused.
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
  // A state replay or a `drift --revert` readback (whose bag the user cannot
  // edit) warns and leaves the live value, as `planInstanceEbsOptimized` does.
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

/** Why a present `CreditSpecification` has no readable credit option, or `undefined`. */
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

/**
 * go-to-k/cdkd#7946: why a `NetworkInterfaces[].EnaSrdSpecification` cannot
 * be read, or `undefined`. A non-boolean `EnaSrdEnabled` / `EnaSrdUdpEnabled`
 * or a non-object block used to be dropped from RunInstances; CloudFormation
 * fails each ("Model validation failed (#/NetworkInterfaces/0/
 * EnaSrdSpecification/EnaSrdEnabled: expected type: Boolean, found: String)";
 * a string `EnaSrdUdpSpecification` fails template validation; us-west-2,
 * 2026-12-10). `EnaSrdSpecification: {}` is parity: CloudFormation launched
 * the instance with no ENA Express setting, as the request without it does.
 */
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

/**
 * go-to-k/cdkd#8016: why a `NetworkInterfaces[]` boolean cannot be read, or
 * `undefined`. `AssociatePublicIpAddress`, `AssociateCarrierIpAddress`,
 * `DeleteOnTermination` and `PrivateIpAddresses[].Primary` used to be read by
 * an exact-case helper that dropped `'True'` and anything unreadable from
 * RunInstances; they now read through `coerceCfnBoolean`, and a value it
 * cannot read (`'yes'`, `null`) is refused rather than launched with AWS's
 * default, as every sibling boolean of the launch is (`Monitoring`,
 * `EnaSrdEnabled`; CloudFormation's schema validation fails a non-boolean).
 */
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

/** The {@link EC2Provider} methods this module defines. */
export const instanceUpdateGuardMethods = {
  guardInPlaceMemberShapes,
};
