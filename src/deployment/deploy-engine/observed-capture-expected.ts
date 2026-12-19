/**
 * go-to-k/cdkd#8661: the deploy-start refresh of a record with no drift
 * baseline installs its read holding the record's value at each difference.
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
import { baselineHoldingExpected } from '../expected-baseline.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { markSameGenerationBag } from '../secret-redaction.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';

/**
 * Install `read` as `target`'s baseline, with `target`'s value at each
 * difference drift reports. A failed comparison installs the read, as before.
 * The persist choke point redacts it as every drained capture.
 */
export async function installRefreshedBaseline(
  deps: { logger: Pick<Logger, 'debug'>; providerRegistry: ProviderRegistry },
  logicalId: string,
  target: ResourceState,
  read: Record<string, unknown>,
  stateResources: Record<string, ResourceState>
): Promise<void> {
  let baseline = read;
  try {
    const { provider } = deps.providerRegistry.getProviderFor({
      resourceType: target.resourceType,
      provisionedBy: target.provisionedBy,
    });
    const expected = await baselineHoldingExpected({
      logicalId,
      record: target,
      read,
      provider,
      readContext: buildReadCurrentStateContext({ resources: stateResources }, logicalId),
    });
    baseline = expected.baseline;
    if (expected.seeded.length > 0) {
      deps.logger.debug(
        safeMsg`${displaySafe(logicalId)}: AWS differs from the record at ${displaySafe(expected.seeded.join(', '))}; the refreshed drift baseline keeps the recorded value there, so 'cdkd drift' reports it.`
      );
    }
  } catch {
    // No evidence either way: AWS's read, as before go-to-k/cdkd#8661.
  }
  target.observedProperties = markSameGenerationBag({ ...baseline });
}
