import type { DeployEngine } from '../deploy-engine.js';
import type { StackState, SupersededResourceRecord } from '../../types/state.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from '../rollback-executor/messages.js';
import {
  heldCopyReaderNames,
  heldCopyRemedy,
  heldKeysOfUser,
} from '../rollback-executor/credential-hold.js';
import { removeSuperseded, supersededResourcesOf } from '../superseded-resources.js';
import { resourceGone } from '../held-copy-gone.js';
import type { Logger } from '../../types/config.js';

const isHeld = (entry: SupersededResourceRecord): boolean =>
  entry.heldForCredentialReaders !== undefined;

/** Warns once per kept rotated key from state alone, before anything can fail the deploy. */
export function warnHeldCredentialCopies(
  logger: Pick<Logger, 'warn'>,
  stackName: string,
  state: Pick<StackState, 'supersededResources'>
): void {
  for (const entry of supersededResourcesOf(state)) {
    if (!isHeld(entry)) continue;
    const held = entry.heldForCredentialReaders as { holders?: unknown };
    logger.warn(
      safeMsg`⚠ ${displayStackName(stackName)}: the replaced copy of ${shownLogicalId(entry.logicalId)} ` +
        safeMsg`(access key id ${String(entry.state?.physicalId)}) is kept: ` +
        safeMsg`${heldCopyReaderNames(held?.holders)} may still read its secret. ` +
        safeMsg`${heldCopyRemedy(entry.state ?? { physicalId: undefined }, entry.heldForCredentialReaders)}.`
    );
  }
}

/**
 * The carried rows to send no delete: every kept rotated key (one IAM reports gone twice also
 * leaves `host`), and each old copy of an IAM user owning a key still kept. Reads run only when
 * such an entry exists.
 */
export async function credentialHeldCopies(
  engine: Pick<DeployEngine, 'providerRegistry' | 'logger'>,
  carried: readonly SupersededResourceRecord[],
  host?: Pick<StackState, 'supersededResources'>,
  dropped?: Set<SupersededResourceRecord>
): Promise<Set<SupersededResourceRecord>> {
  const kept = new Set<SupersededResourceRecord>();
  const held = carried.filter(isHeld);
  if (held.length === 0) return kept;
  const unsent = new Set(held);
  await Promise.all(
    held.map(async (entry) => {
      const gone =
        typeof entry.state?.physicalId === 'string' &&
        typeof entry.state.resourceType === 'string' &&
        (await resourceGone(
          {
            logicalId: entry.logicalId,
            resourceType: entry.state.resourceType,
            physicalId: entry.state.physicalId,
            provisionedBy: entry.state.provisionedBy,
            properties: entry.state.properties,
          },
          engine
        ));
      if (!gone) {
        kept.add(entry);
        return;
      }
      if (host !== undefined) removeSuperseded(host, entry);
      dropped?.add(entry);
      engine.logger.info(
        safeMsg`  The kept copy of ${shownLogicalId(entry.logicalId)} is gone from IAM; cdkd dropped its record`
      );
    })
  );
  for (const entry of carried) {
    if (entry.state?.resourceType !== 'AWS::IAM::User') continue;
    // Also a key dropped this run: its user goes at the next deploy, which `cdkd diff` previews.
    if (heldKeysOfUser(held, entry.state.physicalId).length > 0) unsent.add(entry);
  }
  return unsent;
}

/** The user names owning a kept rotated key among `kept`. */
export function heldKeyUserNames(kept: Iterable<SupersededResourceRecord>): Set<string> {
  const names = new Set<string>();
  for (const entry of kept) {
    if (!isHeld(entry) || entry.state?.resourceType !== 'AWS::IAM::AccessKey') continue;
    const userName = (entry.state.properties as Record<string, unknown> | undefined)?.['UserName'];
    // Lower-cased: IAM user names are case-insensitive.
    if (typeof userName === 'string' && userName !== '') names.add(userName.toLowerCase());
  }
  return names;
}
