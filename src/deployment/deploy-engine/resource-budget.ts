import type { DeployEngine } from '../deploy-engine.js';
import { resolvedResourceTimeoutMs } from '../../provisioning/resource-timeout-registry.js';
import { defaultOrBareDeadlineMs } from '../../provisioning/slow-cc-operation-timeouts.js';
import { DEFAULT_RESOURCE_TIMEOUT_MS, DEFAULT_RESOURCE_WARN_AFTER_MS } from './options.js';

export function resourceDeadlineBudget(
  engine: Pick<DeployEngine, 'providerRegistry' | 'options'>,
  resourceType: string,
  operationKind: 'CREATE' | 'UPDATE' | 'DELETE'
): { warnAfterMs: number; timeoutMs: number | undefined; isDefault: boolean } {
  const provider = engine.providerRegistry.getProvider(resourceType);
  const providerMinTimeoutMs = provider.getMinResourceTimeoutMs?.() ?? 0;
  const warnAfterMs =
    engine.options.resourceWarnAfterByType?.[resourceType] ??
    engine.options.resourceWarnAfterMs ??
    DEFAULT_RESOURCE_WARN_AFTER_MS;
  // The constructor fills the option in with the default, so an explicit 30m shows only in the
  // registry.
  const optionMs = engine.options.resourceTimeoutMs;
  const explicitMs =
    optionMs !== undefined && optionMs !== DEFAULT_RESOURCE_TIMEOUT_MS
      ? optionMs
      : resolvedResourceTimeoutMs(resourceType);
  const perTypeMs = engine.options.resourceTimeoutByType?.[resourceType];
  const timeoutMs =
    perTypeMs ??
    defaultOrBareDeadlineMs({
      resourceType,
      operation: operationKind,
      explicitMs,
      defaultMs: DEFAULT_RESOURCE_TIMEOUT_MS,
      providerMinMs: providerMinTimeoutMs,
    });
  return {
    warnAfterMs,
    timeoutMs,
    isDefault: perTypeMs === undefined && explicitMs === undefined,
  };
}
