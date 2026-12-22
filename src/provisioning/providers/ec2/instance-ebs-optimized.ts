import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean, configBooleanRefusal } from '../../config-shape.js';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { type InstanceMemberPlan, refusedBeforeApplying } from './instance-support.js';
import type { EC2Provider } from '../ec2-provider.js';

/** cfn-verdict: ec2-instance-ebs-optimized-removal (dated in scripts/cfn-verdicts.ts, #8006) */
export function planInstanceEbsOptimized(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: UpdateContext | undefined,
  plan: InstanceMemberPlan,
  changed: (key: string, same: (a: unknown, b: unknown) => boolean) => boolean,
  standInSkips: (key: string) => boolean
): void {
  const key = 'EbsOptimized';
  const same = (a: unknown, b: unknown): boolean => {
    const x = coerceCfnBoolean(a);
    return x !== undefined && x === coerceCfnBoolean(b);
  };
  if (!changed(key, same)) return;
  const raw = properties[key];
  if (raw === undefined) {
    if (context?.replayingState === true) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): the state being restored does not declare ${key}; the rollback leaves it at its current AWS value.`
      );
      return;
    }
    // cfn-verdict: ec2-instance-ebs-optimized-removal (dated in scripts/cfn-verdicts.ts, #8006)
    throw refusedBeforeApplying(
      new ProvisioningError(
        safeMsg`${logicalId} (${resourceType}): ${key} was removed from the template; its default depends on the instance type, and changing it needs the instance stopped. Keep it declared (set it to false to turn EBS optimization off). The instance was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (standInSkips(key)) return;
  const want = coerceCfnBoolean(raw);
  if (want === undefined) {
    const refusal = configBooleanRefusal(properties, key, resourceType);
    if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): ${refusal ?? `${key} is not a boolean`}; it is left at its current AWS value.`
      );
      return;
    }
    throw refusedBeforeApplying(
      new ProvisioningError(
        `${refusal ?? `${resourceType}.${key} must be a boolean`}. The instance ${logicalId} was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  plan.ebsOptimized = want;
}

export const instanceEbsOptimizedMethods = {
  planInstanceEbsOptimized,
};
