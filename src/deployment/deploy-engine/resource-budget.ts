import type { DeployEngine } from '../deploy-engine.js';
import { slowCcOperationTimeoutMs } from '../../provisioning/slow-cc-operation-timeouts.js';
import { DEFAULT_RESOURCE_TIMEOUT_MS, DEFAULT_RESOURCE_WARN_AFTER_MS } from './options.js';

export function resourceDeadlineBudget(
  engine: Pick<DeployEngine, 'providerRegistry' | 'options'>,
  resourceType: string,
  operationKind: 'CREATE' | 'UPDATE' | 'DELETE'
): { warnAfterMs: number; timeoutMs: number } {
  const provider = engine.providerRegistry.getProvider(resourceType);
  const providerMinTimeoutMs = provider.getMinResourceTimeoutMs?.() ?? 0;
  const warnAfterMs =
    engine.options.resourceWarnAfterByType?.[resourceType] ??
    engine.options.resourceWarnAfterMs ??
    DEFAULT_RESOURCE_WARN_AFTER_MS;
  const globalTimeoutMs = engine.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS;
  const slowTypeMinTimeoutMs = slowCcOperationTimeoutMs(resourceType, operationKind, 'deadline');
  const timeoutMs =
    engine.options.resourceTimeoutByType?.[resourceType] ??
    Math.max(providerMinTimeoutMs, slowTypeMinTimeoutMs, globalTimeoutMs);
  return { warnAfterMs, timeoutMs };
}
