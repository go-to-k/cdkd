import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../types/resource.js';
import { type SettleBaseline, baselineHoldingExpected } from '../expected-baseline.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { markSameGenerationBag } from '../secret-redaction.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';

export async function installExpectedBaseline(
  deps: {
    logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
    providerRegistry: ProviderRegistry;
  },
  logicalId: string,
  target: ResourceState,
  read: Record<string, unknown>,
  stateResources: Record<string, ResourceState>,
  prior?: ResourceState,
  settle?: SettleBaseline
): Promise<void> {
  let provider: ResourceProvider | undefined;
  try {
    provider = deps.providerRegistry.getProviderFor({
      resourceType: target.resourceType,
      provisionedBy: target.provisionedBy,
    }).provider;
  } catch {
    // No route: the seeder answers the read itself.
  }
  const keys =
    prior && unchangedKeys(prior.properties, target.properties, prior.observedProperties, read);
  const expected = await baselineHoldingExpected({
    logicalId,
    record: target,
    read,
    settle,
    provider,
    readContext: buildReadCurrentStateContext({ resources: stateResources }, logicalId),
    ...(prior !== undefined && {
      against: 'template' as const,
      keys: keys!,
      ...(prior.observedProperties !== undefined && {
        proof: prior.observedProperties,
        unsent: prior.observedProperties,
      }),
    }),
  });
  const baseline = expected.baseline;
  const seeded = expected.seeded.length > 0;
  if (seeded) {
    deps.logger.debug(
      safeMsg`${displaySafe(logicalId)}: AWS differs from the record at ${displaySafe(expected.seeded.join(', '))}; the drift baseline keeps the recorded value there, so 'cdkd drift' reports it.`
    );
  }
  if (!expected.compared && provider !== undefined && prior?.observedProperties === undefined) {
    warnUncompared(deps.logger, logicalId, target.resourceType);
  }
  // A refresh mixes in earlier values, so no same-generation mark; an update needs it or short
  // embedded secrets persist in plaintext.
  target.observedProperties =
    seeded && prior === undefined ? { ...baseline } : markSameGenerationBag({ ...baseline });
}

/** For a read stored with no earlier baseline to keep. */
export function warnUncompared(
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>,
  logicalId: string,
  resourceType: string
): void {
  (logger.warn ?? logger.debug).call(
    logger,
    safeMsg`${displaySafe(logicalId)} (${displaySafe(resourceType)}): cdkd could not compare what AWS holds with the record, so 'cdkd drift' does not report a property AWS holds differently now. Check the resource against its template.`
  );
}

/** The declared keys an update left alone, where AWS no longer holds what the baseline does. */
export function unchangedKeys(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  earlier: Record<string, unknown> | undefined,
  read: Record<string, unknown>
): Set<string> {
  const out = new Set<string>();
  if (before === undefined || after === undefined) return out;
  for (const key of Object.keys(after)) {
    if (
      !Object.hasOwn(before, key) ||
      keyOrderFreeJson(before[key]) !== keyOrderFreeJson(after[key])
    ) {
      continue;
    }
    if (
      earlier !== undefined &&
      Object.hasOwn(earlier, key) === Object.hasOwn(read, key) &&
      keyOrderFreeJson(earlier[key]) === keyOrderFreeJson(read[key])
    ) {
      continue;
    }
    out.add(key);
  }
  return out;
}
