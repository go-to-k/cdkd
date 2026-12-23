import { ccDeleteMayHandOff } from '../provisioning/cloud-control/delete-guards.js';
import type { DeleteContext } from '../provisioning/region-check.js';
import type { ProvisionedBy, ProviderRegistry } from '../provisioning/provider-registry.js';
import {
  resolvedPerTypeResourceTimeoutMs,
  resolvedResourceTimeoutMs,
  resolvedResourceWarnAfterMs,
} from '../provisioning/resource-timeout-registry.js';
import { defaultOrBareDeadlineMs } from '../provisioning/slow-cc-operation-timeouts.js';
import type { ResourceProvider } from '../types/resource.js';
import { ResourceTimeoutError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  DEFAULT_RESOURCE_WARN_AFTER_MS,
} from './deploy-engine/options.js';
import { withOptionalResourceDeadline } from './optional-resource-deadline.js';
import { formatWarnElapsed } from './resource-deadline.js';

/**
 * A Cloud Control delete that may hand off to the SDK provider needs that provider's timeout
 * floor, which a lowered --resource-timeout would cut.
 */
export function deleteMinTimeoutMs(input: {
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>;
  provider: Pick<ResourceProvider, 'getMinResourceTimeoutMs'>;
  resourceType: string;
  provisionedBy: ProvisionedBy | undefined;
  context: DeleteContext;
}): number {
  const { providerRegistry, provider, resourceType, provisionedBy, context } = input;
  const delegateMs =
    provisionedBy === 'cc-api' && ccDeleteMayHandOff(resourceType, context)
      ? (providerRegistry
          .getProviderFor({ resourceType, provisionedBy: 'sdk', quiet: true })
          .provider.getMinResourceTimeoutMs?.() ?? 0)
      : 0;
  return Math.max(provider.getMinResourceTimeoutMs?.() ?? 0, delegateMs);
}

/** The per-resource deadline of a delete no resource row of the run encloses. */
export async function withOwnDeleteDeadline<T>(
  target: {
    logicalId: string;
    resourceType: string;
    region: string;
    minTimeoutMs: number;
    /** What the warning calls it, e.g. `Old MyGroup`. */
    label: string;
    warn: (message: string) => void;
  },
  operation: () => Promise<T>
): Promise<T> {
  const { logicalId, resourceType, region } = target;
  const perTypeMs = resolvedPerTypeResourceTimeoutMs(resourceType);
  const explicitMs = resolvedResourceTimeoutMs(resourceType);
  return withOptionalResourceDeadline(operation, {
    warnAfterMs: resolvedResourceWarnAfterMs(resourceType) ?? DEFAULT_RESOURCE_WARN_AFTER_MS,
    timeoutMs:
      perTypeMs ??
      defaultOrBareDeadlineMs({
        resourceType,
        operation: 'DELETE',
        explicitMs,
        defaultMs: DEFAULT_RESOURCE_TIMEOUT_MS,
        providerMinMs: target.minTimeoutMs,
      }),
    isDefault: explicitMs === undefined,
    onWarn: (elapsedMs) =>
      target.warn(
        safeMsg`${target.label} (${resourceType}) has been deleting for ${formatWarnElapsed(elapsedMs)} — still waiting`
      ),
    onTimeout: (elapsedMs, limitMs) =>
      new ResourceTimeoutError(logicalId, resourceType, region, elapsedMs, 'DELETE', limitMs),
  });
}
