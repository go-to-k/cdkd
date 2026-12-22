import { applyDefaultNameForFallback } from '../../provisioning/resource-name.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { deriveLabelRouting } from '../label-routing.js';
import type { DeployEngineOptions } from './options.js';

/**
 * Keep stack-scoped: child engines inherit the options and logical ids are unique only per
 * template.
 */
export function isPinnedToCcApi(
  options: Pick<DeployEngineOptions, 'pinCcApi'>,
  stackName: string,
  logicalId: string
): boolean {
  return options.pinCcApi?.stackName === stackName && options.pinCcApi.logicalIds.has(logicalId);
}

export function recreateDirectionFor(
  options: Pick<DeployEngineOptions, 'recreateTargets'>,
  stackName: string,
  logicalId: string
): 'sdk' | 'cc-api' | undefined {
  const targets =
    options.recreateTargets?.stackName === stackName ? options.recreateTargets : undefined;
  if (targets === undefined) return undefined;
  if (targets.viaCcApi.has(logicalId)) return 'cc-api';
  if (targets.viaSdkProvider.has(logicalId)) return 'sdk';
  return undefined;
}

export function peekRoutingForLabel(
  providerRegistry: ProviderRegistry,
  options: Pick<DeployEngineOptions, 'pinCcApi'>,
  change: ResourceChange,
  existingState: ResourceState | undefined,
  stackName: string,
  logicalId: string,
  needsReplacement = false,
  recreateDirection?: 'sdk' | 'cc-api'
): 'sdk' | 'cc-api' | undefined {
  // needsReplacement includes the --recreate-via flag; the verb and this tag must use the same
  // value.
  if (needsReplacement) {
    // Must mirror replaceDecision's getProviderFor arguments: it routes the NEW resource, so never
    // pass the record's provisionedBy layer.
    const hintRecord = {
      ...(recreateDirection !== undefined && { provisionedBy: recreateDirection }),
      ...(existingState?.properties !== undefined && { properties: existingState.properties }),
    };
    return deriveLabelRouting(change, hintRecord, providerRegistry, recreateDirection === 'cc-api');
  }
  return deriveLabelRouting(
    change,
    existingState,
    providerRegistry,
    isPinnedToCcApi(options, stackName, logicalId)
  );
}

export function preparePropertiesForCcApi(
  providerRegistry: ProviderRegistry,
  resourceType: string,
  resolvedProps: Record<string, unknown>,
  logicalId: string,
  underivable: 'refuse' | 'omit' = 'refuse'
): Record<string, unknown> {
  const sdkProvider = providerRegistry.getRegisteredTypes().includes(resourceType)
    ? providerRegistry.getProvider(resourceType)
    : undefined;
  if (sdkProvider?.preparePropertiesForFallback) {
    return sdkProvider.preparePropertiesForFallback(logicalId, resourceType, resolvedProps);
  }
  return applyDefaultNameForFallback(logicalId, resourceType, resolvedProps, underivable);
}
