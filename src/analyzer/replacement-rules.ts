import { getLogger, type ConsoleLogger } from '../utils/logger.js';
import type { ReplacementRule, ReplacementSiblings } from './replacement-rules/types.js';
import { namesSameCreateTimeValue } from './replacement-rules/declared-defaults.js';
import { initializeRules } from './replacement-rules/rules.js';

export type { ReplacementSiblings } from './replacement-rules/types.js';
export {
  vpcInstanceTenancyChangeReplaces,
  instanceSecurityGroupIdsChangeReplaces,
  instanceTenancyChangeReplaces,
  instancePrivateDnsNameOptionsChangeReplaces,
  instanceBlockDeviceMappingsChangeReplaces,
  blockDeviceMappingsDifferOnlyInDeleteOnTermination,
  durableConfigPresenceToggled,
  workloadIdentityTemplatePresenceToggled,
  thingGroupKindChanged,
  eventInvokeConfigFunctionChanged,
  attributeTypeChangedForSharedAttribute,
  dynamoDbLocalSecondaryIndexesRemoved,
  budgetNameChanged,
  iamRolePathChanged,
  glueTableNameChanged,
  natZoneAddressesAddedToAutomaticGateway,
  ecsServiceLaunchTypeSetOrChanged,
  elastiCachePreferredAvailabilityZonesMovedToDisjoint,
  elastiCacheAzModeRemovedFromSingleAz,
  elastiCachePreferredAvailabilityZonesRemovedFromSingleAz,
  emrClusterInstancesReplaced,
  dbClusterEngineChangeReplaces,
  dbInstanceEngineChangeIsInPlace,
  dbInstanceEngineChangeReplaces,
} from './replacement-rules/predicates.js';
export {
  dbClusterGlobalClusterChangeReplaces,
  dbInstanceAvailabilityZoneChangeReplaces,
  dbInstancePerformanceInsightsKmsKeyChangeReplaces,
  dbInstanceReplicaSourceChangeReplaces,
  dbInstanceRestoreInputChangeReplaces,
  dbInstanceUseLatestRestorableTimeChangeReplaces,
} from './replacement-rules/rds-immutability.js';

export class ReplacementRulesRegistry {
  logger: ConsoleLogger = getLogger().child('ReplacementRulesRegistry');
  rules = new Map<string, ReplacementRule>();

  constructor() {
    this.initializeRules();
  }

  requiresReplacement(
    resourceType: string,
    propertyPath: string,
    oldValue: unknown,
    newValue: unknown,
    siblings?: ReplacementSiblings
  ): boolean {
    const rule = this.rules.get(resourceType);

    if (!rule) {
      this.logger.debug(
        `No replacement rule for ${resourceType}, conservatively assuming replacement may be required for ${propertyPath}`
      );
      return false;
    }

    if (rule.replacementProperties.has(propertyPath)) {
      if (namesSameCreateTimeValue(resourceType, propertyPath, oldValue, newValue, siblings)) {
        return false;
      }
      this.logger.debug(`Property ${propertyPath} of ${resourceType} requires replacement`);
      return true;
    }

    if (rule.updateableProperties?.has(propertyPath)) {
      return false;
    }

    if (rule.conditionalReplacements?.has(propertyPath)) {
      const condition = rule.conditionalReplacements.get(propertyPath);
      if (condition) {
        const requires = condition(oldValue, newValue, siblings);
        this.logger.debug(
          `Conditional replacement for ${propertyPath} of ${resourceType}: ${requires}`
        );
        return requires;
      }
    }

    return false;
  }

  conditionalReplacementVerdict(
    resourceType: string,
    propertyPath: string,
    oldValue: unknown,
    newValue: unknown,
    siblings?: ReplacementSiblings
  ): boolean | undefined {
    const condition = this.rules.get(resourceType)?.conditionalReplacements?.get(propertyPath);
    return condition === undefined ? undefined : condition(oldValue, newValue, siblings);
  }

  isClassified(resourceType: string, propertyPath: string): boolean {
    const rule = this.rules.get(resourceType);
    if (!rule) return false;
    return (
      rule.replacementProperties.has(propertyPath) ||
      (rule.updateableProperties?.has(propertyPath) ?? false) ||
      (rule.conditionalReplacements?.has(propertyPath) ?? false)
    );
  }

  /** False for a classified property that an update always writes in place, whatever its value. */
  canReplace(resourceType: string, propertyPath: string): boolean {
    const rule = this.rules.get(resourceType);
    if (!rule) return false;
    if (rule.replacementProperties.has(propertyPath)) return true;
    if (rule.updateableProperties?.has(propertyPath)) return false;
    return rule.conditionalReplacements?.has(propertyPath) ?? false;
  }

  /** Whether some new value of the property replaces the resource. */
  mayReplace(resourceType: string, propertyPath: string, oldValue: unknown): boolean {
    // Only clearing such a value replaces.
    if (this.rules.get(resourceType)?.replacedWhenEmptied?.has(propertyPath) === true) {
      return oldValue !== undefined && oldValue !== null && oldValue !== '';
    }
    return this.canReplace(resourceType, propertyPath);
  }

  private initializeRules(): void {
    return initializeRules.call(this);
  }
}
