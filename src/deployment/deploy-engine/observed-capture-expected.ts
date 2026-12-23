import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../types/resource.js';
import { type SettleBaseline, baselineHoldingExpected } from '../expected-baseline.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { markSameGenerationBag } from '../secret-redaction.js';
import { withKeptSiblings } from '../outside-members.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { withoutRedactedSiblingMembers } from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import { keysReadDifferently, unsentKeys } from '../unsent-baseline.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';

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
  settle?: SettleBaseline,
  keptInAws: readonly ResourceState[] = []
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
  const readContext = buildReadCurrentStateContext({ resources: stateResources }, logicalId);
  const recorded = prior?.observedProperties;
  // An older snapshot may hold a member with a sibling's secret.
  const earlier =
    recorded &&
    withoutRedactedSiblingMembers(
      target.resourceType,
      target.physicalId,
      recorded,
      target.properties,
      readContext.siblings,
      { previous: recorded, context: { ...readContext, afterOwnWrite: true } }
    );
  const resent = unsettledPropertiesOf(prior);
  const { unsettledProperties: _resent, ...settledPrior } = prior ?? {};
  const expected = await baselineHoldingExpected({
    logicalId,
    record: earlier === undefined ? target : { ...settledPrior, ...target },
    read,
    settle,
    provider,
    readContext: withKeptSiblings(readContext, keptInAws),
    ...(prior !== undefined && {
      against: 'template' as const,
      keys: keysReadDifferently(
        unsentKeys(target.resourceType, prior.properties, target.properties),
        earlier,
        read
      ),
      unsent: earlier,
      // The two routes spell a resource differently, and an unsettled key was sent again.
      byTemplate: (key: string) => prior.provisionedBy !== target.provisionedBy || resent.has(key),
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
