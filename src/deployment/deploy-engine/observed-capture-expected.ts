/**
 * go-to-k/cdkd#8661: a drained read installed as a drift baseline holds the
 * record's value at each difference drift reports, for the deploy-start
 * refresh of a record with no baseline and for an in-place update's keys it
 * left unchanged.
 *
 * A record reaches the deploy with no `observedProperties` when its capture
 * was missed: a failed `--no-rollback` deploy (#8575), an interrupt, a read
 * that failed or found nothing (#8569), an import whose read failed. Its
 * `properties` are what cdkd applied, and `cdkd drift` compares AWS against
 * them. A change made out of band since then is drift; installing the read
 * as the baseline of a resource this deploy leaves alone reported it clean
 * from then on. The read is the baseline only where it agrees with the
 * record (`deployment/expected-baseline.ts`); the comparison reads what the
 * drain already holds, with no AWS call, and runs only for such a record.
 * A record this deploy writes takes its own write's capture instead (the
 * own write's task supersedes this one).
 */
import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../types/resource.js';
import { baselineHoldingExpected } from '../expected-baseline.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { markSameGenerationBag } from '../secret-redaction.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';

/**
 * Install `read` as `target`'s baseline, with `target`'s value at each
 * difference drift reports. Two drained reads take it (the drain's other
 * captures, a create or a replacement, have no earlier value proving AWS's
 * spelling and are installed as read):
 *  - the deploy-start refresh of a record with no baseline (`prior` absent):
 *    every difference from `properties`, as drift compares that record;
 *  - the read right after an in-place update (`prior`, the record before it):
 *    the keys the update left UNCHANGED, where the earlier baseline held the
 *    recorded value (the spelling proof; with no earlier baseline, drift
 *    compared `properties`) and the read does not. An out-of-band
 *    change to such a key was drift before the update and stays drift; a key
 *    the update changed is #8610's (`markUnappliedSentKeys`).
 * A failed comparison installs the read, as before. The persist choke point
 * redacts it as every drained capture. Its one caller is
 * `drainObservedCaptures` (pinned by the #2828 population test).
 */
export async function installExpectedBaseline(
  deps: { logger: Pick<Logger, 'debug'>; providerRegistry: ProviderRegistry },
  logicalId: string,
  target: ResourceState,
  read: Record<string, unknown>,
  stateResources: Record<string, ResourceState>,
  prior?: ResourceState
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
  // A comparison that fails answers the read itself (no evidence).
  const expected = await baselineHoldingExpected({
    logicalId,
    record: target,
    read,
    provider,
    readContext: buildReadCurrentStateContext({ resources: stateResources }, logicalId),
    ...(prior !== undefined && {
      against: 'template' as const,
      keys: unchangedKeys(prior.properties, target.properties, prior.observedProperties, read),
      // No earlier baseline: drift compared `properties`, as for a refresh.
      ...(prior.observedProperties !== undefined && { proof: prior.observedProperties }),
    }),
  });
  const baseline = expected.baseline;
  const seeded = expected.seeded.length > 0;
  if (seeded) {
    deps.logger.debug(
      safeMsg`${displaySafe(logicalId)}: AWS differs from the record at ${displaySafe(expected.seeded.join(', '))}; the drift baseline keeps the recorded value there, so 'cdkd drift' reports it.`
    );
  }
  // A refresh's seeded bag mixes an earlier record's values into this pass's
  // read, so it takes no same-generation mark (`secret-redaction/pairs.ts`).
  // An update's seeded leaves are this pass's own record's, and the read is
  // the update's own, so it keeps the mark: unmarked, the persist walk would
  // leave a short secret this update embedded in plaintext (#2516).
  target.observedProperties =
    seeded && prior === undefined ? { ...baseline } : markSameGenerationBag({ ...baseline });
}

/** The top-level keys `after` holds with the same value `before` held. */
function unchangedKeys(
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
    // Read back exactly as the earlier baseline held it: no difference, so an
    // ordinary update compares nothing.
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
