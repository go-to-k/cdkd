import { isCfnIgnoredProperty } from '../provisioning/cfn-ignored-registry.js';
import {
  findActionableSdkUnwired,
  findSdkUnwiredProperties,
  getPropertyCoverage,
} from '../provisioning/property-coverage.js';
import { mayHoldSdkUnmodelledNestedMember } from '../provisioning/sdk-unmodelled-nested-paths.js';
import { hasNoCloudControlHandlers } from '../provisioning/unsupported-types.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';

/**
 * Whether an SDK write may have left out this declared property and Cloud Control would send it.
 * `allowed`: what `--prefer-sdk-route` names in this run. A value cdkd has not resolved yet may
 * hold such a member; the comparison that follows tells.
 */
export function mayBeUnsentProperty(
  type: string,
  key: string,
  value: unknown,
  allowed: ReadonlySet<string> | undefined
): boolean {
  const coverage = getPropertyCoverage(type);
  if (coverage?.ccRouteUnavailable || hasNoCloudControlHandlers(type)) return false;
  // One a record may hold although it was never sent: its removal and return replace the resource.
  if (coverage?.createOnlyDrops?.has(key) || isCfnIgnoredProperty(type, key)) return false;
  if (allowed?.has([type, key].join(':'))) return false;
  if (mayHoldSdkUnmodelledNestedMember(type, key, value)) return true;
  const own = { [key]: value };
  return (
    findSdkUnwiredProperties(type, own).length > 0 &&
    findActionableSdkUnwired(type, own, allowed ?? new Set()).length > 0
  );
}

/** `records`: where given, only a resource an SDK write may have left without it counts. */
export function declaresUnsentProperty(
  template: CloudFormationTemplate,
  allowed: ReadonlySet<string> | undefined,
  records?: Readonly<Record<string, ResourceState>>
): boolean {
  return Object.entries(template.Resources ?? {}).some(([logicalId, resource]) => {
    if (records !== undefined) {
      const record = Object.hasOwn(records, logicalId) ? records[logicalId] : undefined;
      if (record === undefined || record.provisionedBy === 'cc-api') return false;
    }
    return Object.entries(resource?.Properties ?? {}).some(([key, value]) =>
      mayBeUnsentProperty(resource.Type, key, value, allowed)
    );
  });
}

export function nestedUnsentPropertyNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a resource below it declares a property cdkd has not sent yet, so this deploy updates the nested stack to send it`;
}

export function nestedUnsentPropertyDeferredNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a resource below it may declare a property cdkd has not sent yet, but cdkd could not compare it, because it stores a value the comparison needs masked or could not read the record, so this deploy does not run it to send the property; the next deploy that changes the nested stack does`;
}

export function nestedUnsentPropertyUnprovenNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a resource below it may declare a property cdkd has not sent yet, but cdkd could not compare it, because it stores a value the comparison needs masked or could not read the record; the deploy sends the property if it runs the nested stack`;
}
