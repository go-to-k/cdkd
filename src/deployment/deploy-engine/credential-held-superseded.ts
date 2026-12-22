import type { DeployEngine } from '../deploy-engine.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource/read-state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { shownLogicalId } from '../rollback-executor/messages.js';
import { credentialHolding, type CredentialHolding } from '../credential-holder-read.js';

/**
 * The carried entries a rotated credential's holder may still read: kept unless every holder is
 * proven to read another value, or AWS reports the copy itself gone. Reads nothing without one.
 */
export async function credentialHeldCopies(
  engine: Pick<DeployEngine, 'providerRegistry' | 'stackRegion' | 'logger'>,
  carried: readonly SupersededResourceRecord[],
  live: Record<string, ResourceState>
): Promise<Set<SupersededResourceRecord>> {
  const held = carried.filter((entry) => entry.heldForCredentialReaders !== undefined);
  const kept = new Set<SupersededResourceRecord>();
  if (held.length === 0) return kept;
  const scope = {
    region: engine.stackRegion,
    providerRegistry: engine.providerRegistry,
    logger: engine.logger,
  };
  await Promise.all(
    held.map(async (entry) => {
      const hold = entry.heldForCredentialReaders!;
      const holders = Array.isArray(hold.holders) ? hold.holders : [];
      const copy = {
        logicalId: entry.logicalId,
        physicalId: entry.state.physicalId,
        newCredentialMacs: hold.macs,
        newCredentialMacBinding: hold.binding,
      };
      const verdicts = await Promise.all(
        holders.map((holder): Promise<CredentialHolding> => {
          if (typeof holder.resourceType !== 'string') return Promise.resolve('unknown');
          const record = Object.hasOwn(live, holder.logicalId) ? live[holder.logicalId] : undefined;
          return credentialHolding(
            {
              logicalId: holder.logicalId,
              physicalId: holder.physicalId,
              provisionedBy: holder.provisionedBy,
              attribute: holder.attribute,
              path: holder.path,
              resourceType: holder.resourceType,
              properties: record?.physicalId === holder.physicalId ? record?.properties : undefined,
            },
            copy,
            scope
          ).catch(() => 'unknown' as const);
        })
      );
      if (holders.length > 0 && verdicts.every((verdict) => verdict === 'not-held')) return;
      if (await copyGone(engine, entry)) return;
      kept.add(entry);
      const still = [
        ...new Set(holders.filter((_, k) => verdicts[k] !== 'not-held').map((h) => h.logicalId)),
      ];
      const shown = still.length > 0 ? still : ['a reader cdkd could not name'];
      engine.logger.warn(
        safeMsg`  ⚠ The replaced copy of ${shownLogicalId(entry.logicalId)} was not deleted: ` +
          safeMsg`${shown.map(shownLogicalId).join(', ')} may still read its credential. ` +
          safeMsg`cdkd keeps it in state; rotate it again or update ${still.length === 1 ? 'that reader' : 'those readers'} with ` +
          safeMsg`${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}, and a later deploy deletes it once each one is shown to read another value.`
      );
    })
  );
  return kept;
}

async function copyGone(
  engine: Pick<DeployEngine, 'providerRegistry'>,
  entry: SupersededResourceRecord
): Promise<boolean> {
  try {
    const { provider } = engine.providerRegistry.getProviderFor({
      resourceType: entry.state.resourceType,
      ...(entry.state.provisionedBy !== undefined && { provisionedBy: entry.state.provisionedBy }),
    });
    const read = provider.readCurrentState?.bind(provider);
    if (read === undefined) return false;
    const live = await read(
      entry.state.physicalId,
      entry.logicalId,
      entry.state.resourceType,
      entry.state.properties
    );
    return live === RESOURCE_NOT_FOUND;
  } catch {
    return false;
  }
}
