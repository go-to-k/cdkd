import type { ResourceProvider } from '../types/resource.js';
import { withGuardReadRetry } from './guard-read-retry.js';
import { isThrottlingError } from './retryable-errors/marks.js';

/** The `names` AWS is still changing, all of them when a throttled read cannot tell. */
export async function unsettledMoving(
  args: {
    provider: ResourceProvider;
    logicalId: string;
    physicalId: string;
    resourceType: string;
    recordedProperties: Record<string, unknown>;
  },
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  const { provider } = args;
  if (provider.unsettledInTransition === undefined || names.size === 0) return new Set();
  const inTransition = provider.unsettledInTransition.bind(provider);
  return withGuardReadRetry(
    () =>
      inTransition(
        args.physicalId,
        args.logicalId,
        args.resourceType,
        names,
        args.recordedProperties
      ),
    args.logicalId
  ).catch((error: unknown) => {
    if (isThrottlingError(error)) return names;
    throw error;
  });
}
