import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { getLogger } from '../../../utils/logger.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ExportIndexStore, ExportIndexEntry } from '../../../state/export-index-store.js';
import { displayIdent, displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  ScrubNeededError,
  scrubStacksFailedError,
  droppedOutputReadersUnverifiedError,
  damagedProducerRecordsError,
  malformedRecordsAuditedError,
} from './errors.js';
import type { ScrubOptions } from './command.js';
import { exportIndexIncompleteError } from './export-index.js';
import {
  SCRUBBED_EXPORT_INDEX_OBJECT_DESCRIPTION,
  scrubbedExportIndexKey,
  SCRUB_CLEAN_SCOPE_NOTE,
} from './save-state.js';
import type { ScrubWorkItem } from './nested.js';

interface ScrubOutcomeInput {
  options: ScrubOptions;
  logger: ReturnType<typeof getLogger>;
  stateBackend: S3StateBackend;
  totalStacksScrubbed: number;
  rewrittenStacks: Set<string>;
  totalParentAttributesUnmatched: number;
  totalStacksWithUnscrubbableKeys: number;
  totalStacksWithUnverifiableReads: number;
  totalStacksWithUnverifiableLeaves: number;
  totalStacksWithUnrepairedReadNames: number;
  totalStacksWithUnverifiableNoEchoRecords?: number;
  totalOutputKeysDropped: number;
  totalStacksWithReadOutputKeys: number;
  droppedReadersUnverifiedStacks: string[];
  malformedRecords: string[];
  malformedOutputRecords: string[];
  malformedOrphanRecords: string[];
  damagedProducerStacks: string[];
  failures: Array<{ stackName: string }>;
  exportIndexStores: Map<string, ExportIndexStore>;
  examinedIndexNames: Map<string, Set<string>>;
  totalIndexEntriesConverged: number;
  historyPurgedStacks: Set<string>;
  totalIndexEntriesAbsent: number;
  totalIndexEntriesAbsentWithSecret: number;
  indexUnwritten: Array<{ region: string; shown: string }>;
  indexUnreadable: Array<{ region: string; reason: string }>;
  indexRegionsWritten: Set<string>;
  work: ScrubWorkItem[];
}

export async function reportScrubOutcome({
  options,
  logger,
  stateBackend,
  totalStacksScrubbed,
  rewrittenStacks,
  totalParentAttributesUnmatched,
  totalStacksWithUnscrubbableKeys,
  totalStacksWithUnverifiableReads,
  totalStacksWithUnverifiableLeaves,
  totalStacksWithUnrepairedReadNames,
  totalStacksWithUnverifiableNoEchoRecords = 0,
  totalOutputKeysDropped,
  totalStacksWithReadOutputKeys,
  droppedReadersUnverifiedStacks,
  malformedRecords,
  malformedOutputRecords,
  malformedOrphanRecords,
  damagedProducerStacks,
  failures,
  exportIndexStores,
  examinedIndexNames,
  totalIndexEntriesConverged,
  historyPurgedStacks,
  totalIndexEntriesAbsent,
  totalIndexEntriesAbsentWithSecret,
  indexUnwritten,
  indexUnreadable,
  indexRegionsWritten,
  work,
}: ScrubOutcomeInput): Promise<void> {
  let totalIndexEntriesUnexamined = 0;

  // Purging the shared index's history is safe: it is a derived view, rebuildable from state
  // records.
  for (const indexRegion of indexRegionsWritten) {
    await stateBackend.purgeNoncurrentVersions(
      [scrubbedExportIndexKey(stateBackend, indexRegion)],
      {
        objectDescription: SCRUBBED_EXPORT_INDEX_OBJECT_DESCRIPTION,
      }
    );
  }

  const historyNote = (): string => {
    const purgedOnly = [...historyPurgedStacks].filter((n) => !rewrittenStacks.has(n)).length;
    return purgedOnly > 0
      ? ` --purge-history: on a VERSIONED state bucket, the earlier state.json versions of ` +
          `${purgedOnly} examined record(s) scrub did not rewrite were purged too, unless a ` +
          `warning above says otherwise.`
      : '';
  };

  for (const [indexRegion, store] of exportIndexStores) {
    if (indexUnreadable.some((u) => u.region === indexRegion)) continue;
    // May issue a second GET (a missing index is not cached), so a failure here must be recorded,
    // not thrown.
    let entries: ReadonlyMap<string, ExportIndexEntry> | undefined;
    try {
      entries = await store.readPersistedEntries();
    } catch (err) {
      const reason = displaySafe(describeAwsFailure(err).detail);
      indexUnreadable.push({ region: indexRegion, reason });
      logger.error(
        `Exports index for ${displayIdent(indexRegion)} could not be read for the coverage report: ${reason}`
      );
      continue;
    }
    if (!entries) continue;
    const examined = examinedIndexNames.get(indexRegion) ?? new Set<string>();
    const unexamined = [...entries.keys()].filter((name) => !examined.has(name));
    if (unexamined.length === 0) continue;
    totalIndexEntriesUnexamined += unexamined.length;
    logger.info(
      `Exports index (${displayIdent(indexRegion)}): ${unexamined.length} entr${unexamined.length === 1 ? 'y is' : 'ies are'} ` +
        `published by a producer this run did not scrub, so nothing here read ${unexamined.length === 1 ? 'its' : 'their'} ` +
        `value. Coverage composes across the apps sharing this bucket and region — run each app's ` +
        `own cdkd scrub to reach its entries.`
    );
  }

  const failingFindingsAbsent =
    totalStacksScrubbed === 0 &&
    totalStacksWithUnscrubbableKeys === 0 &&
    totalStacksWithUnverifiableReads === 0 &&
    totalStacksWithUnverifiableLeaves === 0 &&
    totalStacksWithUnrepairedReadNames === 0 &&
    totalStacksWithUnverifiableNoEchoRecords === 0 &&
    totalStacksWithReadOutputKeys === 0 &&
    totalIndexEntriesAbsentWithSecret === 0 &&
    droppedReadersUnverifiedStacks.length === 0 &&
    totalParentAttributesUnmatched === 0 &&
    totalIndexEntriesConverged === 0 &&
    indexUnwritten.length === 0 &&
    indexUnreadable.length === 0 &&
    malformedRecords.length === 0 &&
    malformedOutputRecords.length === 0 &&
    malformedOrphanRecords.length === 0;
  if (failingFindingsAbsent) {
    // Absent/unexamined index entries must stay out of `failingFindingsAbsent`: no run can clear
    // them, so they must not fail `--dry-run --fail`.
    if (failures.length === 0) {
      logger.info(
        safeMsg`\nNo plaintext secrets found in any target stack state${SCRUB_CLEAN_SCOPE_NOTE}. Nothing to scrub.${historyNote()}`
      );
      return;
    }
    logger.info(
      `\nNo plaintext secrets found in the ${work.length - failures.length} stack(s) this ` +
        `run could examine${SCRUB_CLEAN_SCOPE_NOTE}. ${failures.length} stack(s) could NOT be scrubbed — see the errors above.${historyNote()}`
    );
    throw scrubStacksFailedError(failures);
  }

  const failureNote =
    failures.length > 0
      ? ` ${failures.length} stack(s) could NOT be scrubbed at all and are NOT covered by this ` +
        `summary — see the errors above.`
      : '';
  const keyNote =
    totalStacksWithUnscrubbableKeys > 0
      ? ` ${totalStacksWithUnscrubbableKeys} stack(s) hold plaintext in an output KEY, which cdkd scrub ` +
        `cannot rewrite — rename that output's Export.Name and redeploy.`
      : '';
  const leafNote =
    totalStacksWithUnverifiableLeaves > 0
      ? ` ${totalStacksWithUnverifiableLeaves} stack(s) had a {{resolve:...}} scan ABANDONED ` +
        `mid-value, so part of their state was never examined (see the warnings above).`
      : '';
  const unverifiableNote =
    totalStacksWithUnverifiableReads > 0
      ? ` ${totalStacksWithUnverifiableReads} stack(s) carry a cross-stack read that could NOT ` +
        `be verified, so their imported values were not checked — see the warnings above for ` +
        `which read, why, and what to do about it.`
      : '';
  const outputKeyNote =
    (totalOutputKeysDropped > 0
      ? ` ${totalOutputKeysDropped} output key(s) the template no longer declares ` +
        `${options.dryRun ? 'would be' : 'were'} dropped: their values could not be identified, ` +
        `and they are not necessarily secrets (see the lines above).`
      : '') +
    (totalStacksWithReadOutputKeys > 0
      ? ` ${totalStacksWithReadOutputKeys} stack(s) keep an undeclared output key another ` +
        `stack still reads, or one that may be a live export alias — its value can still be ` +
        `printed by cdkd diff; see the warnings above.`
      : '');
  const readNameNote =
    totalStacksWithUnrepairedReadNames > 0
      ? ` ${totalStacksWithUnrepairedReadNames} stack(s) hold a cross-stack read name in ` +
        `plaintext that scrub could NOT repair, most likely a secret's value from before a ` +
        `rotation — see the warnings above.`
      : '';
  const storedNoEchoNote =
    totalStacksWithUnverifiableNoEchoRecords > 0
      ? ` ${totalStacksWithUnverifiableNoEchoRecords} stack(s) hold an orphan or superseded ` +
        `record whose NoEcho positions scrub could NOT verify — see the warnings above.`
      : '';
  const parentAttributeNote =
    totalParentAttributesUnmatched > 0
      ? ` ${totalParentAttributesUnmatched} nested-stack output attribute(s) in a parent record ` +
        `hold a plaintext scrub could NOT match to its child's output — see the warnings above.`
      : '';
  const indexNote = ((): string => {
    const parts: string[] = [];
    if (totalIndexEntriesConverged > 0) {
      parts.push(
        options.dryRun
          ? ` ${totalIndexEntriesConverged} exports index entr${totalIndexEntriesConverged === 1 ? 'y' : 'ies'} ` +
              `differ from the producer's scrubbed state.outputs and would be converged to it ` +
              `(--dry-run, nothing written).`
          : ` ${totalIndexEntriesConverged} exports index entr${totalIndexEntriesConverged === 1 ? 'y' : 'ies'} ` +
              `converged to the producer's state.outputs value, and on a VERSIONED bucket the ` +
              `index's earlier versions were purged, unless a warning above says otherwise.`
      );
    }
    if (totalIndexEntriesAbsent > 0) {
      parts.push(
        ` ${totalIndexEntriesAbsent} exports index entr${totalIndexEntriesAbsent === 1 ? 'y is' : 'ies are'} ` +
          `published by a scrubbed stack under a name its state.outputs does not carry; nothing ` +
          `was written for ${totalIndexEntriesAbsent === 1 ? 'it' : 'them'} — redeploy that producer.`
      );
    }
    if (totalIndexEntriesAbsentWithSecret > 0) {
      parts.push(
        ` ${totalIndexEntriesAbsentWithSecret === 1 ? 'One such entry still holds' : `${totalIndexEntriesAbsentWithSecret} such entries still hold`} ` +
          `a secret this run recorded — see the warnings above.`
      );
    }
    if (totalIndexEntriesUnexamined > 0) {
      parts.push(
        ` ${totalIndexEntriesUnexamined} exports index entr${totalIndexEntriesUnexamined === 1 ? 'y' : 'ies'} ` +
          `belong to producers outside this run and were NOT examined.`
      );
    }
    return parts.join('');
  })();

  if (options.dryRun) {
    if (totalStacksScrubbed > 0) {
      logger.info(
        `\nPlan: ${totalStacksScrubbed} stack(s) hold plaintext secrets and would be scrubbed ` +
          `(--dry-run, no state written).${keyNote}${unverifiableNote}${readNameNote}${storedNoEchoNote}${outputKeyNote}${parentAttributeNote}${leafNote}${indexNote}${failureNote} ROTATE any exposed secret in Secrets Manager.`
      );
    } else {
      logger.info(
        `\nPlan: no state record can be rewritten.${keyNote}${unverifiableNote}${readNameNote}${storedNoEchoNote}${outputKeyNote}${parentAttributeNote}${leafNote}${indexNote}${failureNote} ROTATE any exposed secret.`
      );
    }
    // Refusals (exit 2) must be thrown before the `--fail` gate (exit 1).
    if (failures.length > 0) throw scrubStacksFailedError(failures);
    if (indexUnwritten.length > 0 || indexUnreadable.length > 0) {
      throw exportIndexIncompleteError(indexUnwritten, indexUnreadable, true);
    }
    if (
      malformedRecords.length > 0 ||
      malformedOutputRecords.length > 0 ||
      malformedOrphanRecords.length > 0
    ) {
      throw malformedRecordsAuditedError(
        malformedRecords,
        malformedOutputRecords,
        malformedOrphanRecords
      );
    }
    // Not gated on `--fail`: a damaged producer record means the run could not finish (exit 2).
    if (damagedProducerStacks.length > 0) {
      throw damagedProducerRecordsError(damagedProducerStacks);
    }
    if (droppedReadersUnverifiedStacks.length > 0) {
      throw droppedOutputReadersUnverifiedError(droppedReadersUnverifiedStacks);
    }
    if (options.fail && !failingFindingsAbsent) throw new ScrubNeededError();
    return;
  }

  if (totalStacksScrubbed > 0) {
    logger.info(
      `\nDone: scrubbed ${totalStacksScrubbed} stack(s). ` +
        `The rewritten state.json no longer holds the plaintext, and on a VERSIONED state ` +
        `bucket its earlier versions were purged, unless a warning above says otherwise. ` +
        `A value that was ` +
        `ever persisted must still be treated as compromised — ROTATE it in Secrets ` +
        `Manager (scrub matches the current value, so scrub BEFORE rotating); rotation is ` +
        `what makes any copy cdkd cannot reach harmless.${historyNote()}${keyNote}${unverifiableNote}${readNameNote}${storedNoEchoNote}${outputKeyNote}${parentAttributeNote}${leafNote}${indexNote}${failureNote}`
    );
  } else {
    logger.info(
      `\nNo state record was rewritten.${historyNote()}${keyNote}${unverifiableNote}${readNameNote}${storedNoEchoNote}${outputKeyNote}${parentAttributeNote}${leafNote}${indexNote}${failureNote} ROTATE any exposed secret.`
    );
  }
  if (failures.length > 0) throw scrubStacksFailedError(failures);
  if (indexUnwritten.length > 0 || indexUnreadable.length > 0) {
    throw exportIndexIncompleteError(indexUnwritten, indexUnreadable, false);
  }
  if (
    malformedRecords.length > 0 ||
    malformedOutputRecords.length > 0 ||
    malformedOrphanRecords.length > 0
  ) {
    throw malformedRecordsAuditedError(
      malformedRecords,
      malformedOutputRecords,
      malformedOrphanRecords
    );
  }
  if (damagedProducerStacks.length > 0) {
    throw damagedProducerRecordsError(damagedProducerStacks);
  }
  if (droppedReadersUnverifiedStacks.length > 0) {
    throw droppedOutputReadersUnverifiedError(droppedReadersUnverifiedStacks);
  }
  if (
    options.fail &&
    (totalStacksWithUnscrubbableKeys > 0 ||
      totalStacksWithUnverifiableReads > 0 ||
      totalStacksWithUnrepairedReadNames > 0 ||
      totalStacksWithReadOutputKeys > 0 ||
      totalIndexEntriesAbsentWithSecret > 0 ||
      totalParentAttributesUnmatched > 0 ||
      totalStacksWithUnverifiableLeaves > 0 ||
      totalStacksWithUnverifiableNoEchoRecords > 0)
  ) {
    throw new ScrubNeededError();
  }
}
