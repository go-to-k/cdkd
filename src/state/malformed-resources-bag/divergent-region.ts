import { CdkdError } from '../../utils/error-handler.js';
import { verboseAwareText } from '../../utils/aws-failure-text.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { STACK_REF_MAX_CODE_POINTS, isPasteableIdent } from '../../utils/display-safe.js';
import { shellQuote } from '../lock-contention-message.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { describeRegionValueKind, isReadableBag } from '../../types/state.js';
import type { StackState } from '../../types/state.js';
import { safeIdentifier } from './core.js';
import {
  dropRecordTemplate,
  withheldListingPointerProse,
  withheldListingPointer,
  withheldAccountClause,
  destroyAccountClause,
} from './account-args.js';
import { rendersExactly, inspectCommand } from './inspect-command.js';

export const STATE_REGION_DIVERGED = 'STATE_REGION_DIVERGED';

/**
 * A provider's NotFound reads as already deleted, so destroying in the wrong region would drop
 * records of live resources.
 */
export function divergentRecordRegionRefusalMessage(
  stackName: string,
  keyRegion: string,
  divergentBodyRegion: unknown,
  resourceCount: number | undefined,
  recovery?: LockRecoveryContext,
  provenOrphans = 0
): string {
  const cap = STACK_REF_MAX_CODE_POINTS;
  // Not mayNameTargetWithDestructiveRemedy: it measures the region at 128, but this KEY region
  // renders at the stack cap.
  const exact =
    rendersExactly(stackName, cap) &&
    rendersExactly(keyRegion, cap) &&
    isPasteableIdent(stackName) &&
    isPasteableIdent(keyRegion);
  const lists =
    resourceCount === undefined
      ? 'its resources map cannot be read'
      : resourceCount === 0 && provenOrphans > 0
        ? `its rollback journal holds ${provenOrphans} failed create${provenOrphans === 1 ? '' : 's'} ` +
          `whose resource the destroy would delete`
        : `it still lists ${resourceCount} resource${resourceCount === 1 ? '' : 's'}`;
  // Print only the body region's kind, never its value.
  const kind = describeRegionValueKind(divergentBodyRegion);
  const opening = exact
    ? `cdkd will not destroy stack ${shellQuote(safeIdentifier(stackName, cap))} ` +
      `(${shellQuote(safeIdentifier(keyRegion, cap))}): the state record read from that ` +
      `region's key carries a 'region' of its own (${kind}) that is not the key's, and ${lists}`
    : `cdkd will not destroy the state record this command loaded: it carries a 'region' of its ` +
      `own (${kind}) that is not the region of the key it was read from, and ${lists}`;
  const listing = withheldListingPointer(recovery);
  const remedy = exact
    ? verboseAwareText(
        "Re-run with --verbose to see what the record's region field holds, then either destroy ",
        "The debug output shows what the record's region field holds. Either destroy "
      ) +
      `against the region the resources are really in, or repair that field to match the key it ` +
      `is stored under and re-run. ` +
      withheldAccountClause(recovery, 'the command at the end of this message prints') +
      `To drop the record and leave the live resources standing, ` +
      `spelled out rather than pasteable because that command DELETES a record: ` +
      dropRecordTemplate(recovery)
    : `This record's stack name or region does NOT render exactly — what any surrounding output ` +
      `shows is a sanitized form, and another record may render identically — so this message ` +
      `names no target and offers no command against one. List the records with ` +
      (listing.line === undefined
        ? `${withheldListingPointerProse()}. Inspect it with: ${inspectCommand(undefined, undefined)}`
        : `${listing.pointer}.` +
          destroyAccountClause(recovery) +
          `\n${listing.line}\nInspect it with: ${inspectCommand(undefined, undefined, recovery)}`);
  const cannotTell =
    resourceCount === undefined
      ? `— so cdkd can neither count what it would delete nor tell which region it is in`
      : `— so cdkd cannot tell which region those resources are in`;
  return (
    `${opening} ${cannotTell}. cdkd stamps the ` +
    `key's region into every record it writes, so this record was not written by cdkd. ` +
    `Destroying against the key's region would issue every delete there; if the record's own ` +
    `region is the honest half, each delete comes back not-found, which this command reads as ` +
    `ALREADY DELETED — it would report success, remove the record, and leave every resource ` +
    `standing in the other region with nothing naming it. ${remedy}`
  );
}

/** Call above destroy's `resourceCount` fast path, and after refuseMalformedResourcesForDestroy. */
export function refuseDivergentRecordRegionForDestroy(
  state: StackState,
  stackName: string,
  keyRegion: string,
  divergentBodyRegion: unknown,
  recovery?: LockRecoveryContext,
  provenOrphans = 0
): void {
  if (divergentBodyRegion === undefined) return;
  // Fail closed: an unreadable bag must not count as zero resources.
  const resourceCount = isReadableBag(state.resources)
    ? Object.keys(state.resources).length
    : undefined;
  if (resourceCount === 0 && provenOrphans === 0) return;
  throw markNonRetryable(
    new CdkdError(
      divergentRecordRegionRefusalMessage(
        stackName,
        keyRegion,
        divergentBodyRegion,
        resourceCount,
        recovery,
        provenOrphans
      ),
      STATE_REGION_DIVERGED
    )
  );
}
