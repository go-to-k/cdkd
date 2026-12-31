/**
 * `carry` entries write only records loaded from state, with no new bag value; nothing checks
 * this, so verify it when adding one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import {
  ROOT,
  SRC,
  parseOrThrow,
  scanSites,
  sitesIn,
  walkNodes,
  type Found,
  type Node,
} from '../_choke-point-sites.js';

/** Value: index of the argument that carries the written value. */
const TARGETS: ReadonlyMap<string, number> = new Map([
  ['saveState', 2],
  ['saveScrubbedState', 3],
  ['retryStateSaveOverOwnWrite', 3],
  ['appendRollbackJournalSegment', 2],
  ['setRollbackJournalFailedOperations', 2],
  ['rewriteRollbackJournalFailedOperations', 2],
  ['rewriteRollbackJournalOperations', 2],
  ['putRawObject', 1],
  ['updateForStack', 2],
  ['patchEntry', 1],
  ['writeIndex', 0],
  ['removeStack', 0],
]);

const GUARDS = new Set([
  'scrubResourceRecord',
  'redactForState',
  'redactAtProvenance',
  'redactRollbackRecord',
  'redactOperationsForJournal',
  // `cdkd orphan` resolves no secret, so it has nothing to scrub with and refuses secret-derived
  // values by provenance instead.
  'secretDerivedLiveAttribute',
  'secretPhysicalIdSegment',
]);

type Site = { count: number } & (
  | { kind: 'redacted'; by?: 'redactOutputs' }
  | { kind: 'scrubbed'; via: Array<{ at: string; calls: string }> }
  | { kind: 'carry'; why: string }
  | { kind: 'no-record'; why: string }
  | { kind: 'definition' }
);

const ENGINE = 'src/deployment/deploy-engine';
const JOURNAL = 'src/state/s3-state-backend/rollback-journal.ts';
const REPLAY_VIA = [
  { at: 'src/deployment/rollback-executor/replay-secrets.ts#redactRollbackRecord', calls: 'scrubResourceRecord' },
  { at: 'src/deployment/rollback-executor/replay-observed-refresh.ts#withRefreshedObservedBaseline', calls: 'scrubResourceRecord' },
];
const IMPORT_VIA = [
  { at: 'src/cli/commands/import/resolve-properties.ts#resolveImportedProperties', calls: 'redactForState' },
  { at: 'src/cli/commands/import/observed-capture.ts#captureObservedForImportedResources', calls: 'redactForState' },
];
const ORPHAN_VIA = [
  { at: 'src/analyzer/orphan-rewriter/attribute-fetcher.ts#getAtt', calls: 'secretDerivedLiveAttribute' },
  { at: 'src/analyzer/orphan-rewriter/attribute-fetcher.ts#ref', calls: 'secretPhysicalIdSegment' },
];
const JOURNAL_EDIT = 'removes or marks operations of segments that appendRollbackJournalSegment already wrote redacted';
const CC_SETTLE = 'rewrites an operation already journaled: drops its pending request, sets the recovered physical id and provider';

const SITES: Record<string, Site> = {
  [`${ENGINE}/deploy-flow.ts#doDeployWithPrefetch#engine.withParentInfo(conditionVerdicts ? { ...newState, conditionVerdicts } : newState)`]:
    { kind: 'redacted', count: 1 },
  [`${ENGINE}/deploy-flow/no-change.ts#deployWithoutChanges#engine.withParentInfo(refreshedState)`]: { kind: 'redacted', count: 1 },
  [`${ENGINE}/deploy-flow/no-change.ts#stampJournal#engine.withParentInfo(stamped)`]: { kind: 'redacted', count: 2 },
  [`${ENGINE}/execute.ts#executeDeploymentBody#engine.withParentInfo(preRollbackState)`]: { kind: 'redacted', count: 1 },
  [`${ENGINE}/execute.ts#savePartialState#engine.withParentInfo(partialState)`]: { kind: 'redacted', count: 2 },
  [`${ENGINE}/execute.ts#persistStateAfterOutputFailure#engine.withParentInfo(buildState())`]: { kind: 'redacted', count: 2 },
  [`${ENGINE}/execute/rollback-after-failure.ts#rollbackFailedDeploy#engine.withParentInfo(postRollbackState())`]: { kind: 'redacted', count: 2 },
  [`${ENGINE}/execute/rollback-step-save.ts#save#engine.withParentInfo(stepState)`]: { kind: 'redacted', count: 2 },
  [`${ENGINE}/execute/pre-rollback-state.ts#savePendingHolds#engine.withParentInfo(held)`]: { kind: 'redacted', count: 2 },
  [`${ENGINE}/nested-cleanup.ts#persistDropped#engine.withParentInfo(next)`]: { kind: 'redacted', count: 1 },

  [`${ENGINE}/rollback/journal-write.ts#writeRollbackJournalSegment#segment`]: {
    kind: 'scrubbed',
    via: [{ at: `${ENGINE}/rollback/adopt-orphans.ts#redactOperationsForJournal`, calls: 'scrubResourceRecord' }],
    count: 1,
  },
  [`${ENGINE}/rollback/journal-write.ts#replaceForceQuitSegmentFailedOperations#redactOperationsForJournal(deps, failedOperations)`]: {
    kind: 'scrubbed',
    via: [{ at: `${ENGINE}/rollback/adopt-orphans.ts#redactOperationsForJournal`, calls: 'scrubResourceRecord' }],
    count: 1,
  },
  [`${ENGINE}/rollback/settle.ts#orphanUntakenResumes#<callback:41526ccfc9>`]: { kind: 'carry', why: CC_SETTLE, count: 1 },
  ['src/deployment/cc-pending-requests.ts#settlePending#<callback:c9c6248da5>']: { kind: 'carry', why: CC_SETTLE, count: 1 },
  [`${ENGINE}/execute/own-update-marks.ts#journalOwnUpdateMarks#<callback:f35cfcec19>`]: {
    kind: 'carry',
    why: 'rewrites an operation already journaled: sets or clears ownUpdateMarked, a boolean',
    count: 1,
  },
  ['src/deployment/rollback-executor/reversal-stamp.ts#journalReversalStamp#<callback:eaf02bf293>']: {
    kind: 'carry',
    why: "rewrites an operation already journaled: sets reversal to two closed words and the new copy's id the op's record named, and maskedValuesLeft to property names",
    count: 1,
  },
  ['src/deployment/rollback-executor/reversal-stamp.ts#journalCopyDeletedStamp#<callback:79e7f71279>']: {
    kind: 'carry',
    why: 'rewrites an operation already journaled: sets copyDeleted, a literal true',
    count: 1,
  },
  ['src/deployment/rollback-executor/recreate-stamp.ts#writeStamps#<callback:f0abb05987>']: {
    kind: 'carry',
    why: 'rewrites an operation already journaled: sets recreatedPhysicalId to the id the op already records',
    count: 1,
  },

  ['src/cli/commands/scrub/save-state.ts#saveScrubbedState#state']: {
    kind: 'scrubbed',
    via: [{ at: 'src/cli/commands/scrub/stack-rewrite.ts#scrubStackRewritePass', calls: 'scrubResourceRecord' }],
    count: 1,
  },
  ['src/state/state-save-conflict.ts#retryStateSaveOverOwnWrite#state']: {
    kind: 'carry',
    why: 'the failure paths\' own-write retry (go-to-k/cdkd#7523) writes the state its caller built, each caller classified here',
    count: 1,
  },
  ['src/cli/commands/scrub/stack-rewrite.ts#scrubStackRewritePass#nextState']: {
    kind: 'scrubbed',
    via: [{ at: 'src/cli/commands/scrub/stack-rewrite.ts#scrubStackRewritePass', calls: 'scrubResourceRecord' }],
    count: 1,
  },
  ['src/cli/commands/scrub/nested.ts#repairParentOutputAttributes#{ ...locked.state, ...stackInstanceIdCarriedFrom(locked.state), resources: { ...locked.state.resources, [parentRow.logicalId]: { ...row, attributes: locked.attributes }, }, lastModified: Date.now(), }']: {
    kind: 'carry',
    why: 'writes back the parent record read under its lock, changing only `Outputs.*` attributes it replaces with the child output expression that resolves to exactly the stored plaintext',
    count: 1,
  },
  ['src/cli/commands/state/refresh-observed-stack.ts#refreshObservedForStack#state']: {
    kind: 'scrubbed',
    via: [{ at: 'src/cli/commands/state/refresh-observed-stack.ts#refreshObservedForStack', calls: 'redactForState' }],
    count: 1,
  },
  ['src/cli/commands/drift/accept.ts#runAccept#newState']: {
    kind: 'scrubbed',
    via: [{ at: 'src/cli/commands/drift/accept.ts#runAccept', calls: 'redactForState' }],
    count: 1,
  },
  ['src/cli/commands/drift/revert.ts#runRevert#newState']: {
    kind: 'scrubbed',
    via: [
      { at: 'src/cli/commands/drift/revert-apply.ts#applyRevertUpdateInScope', calls: 'redactForState' },
      { at: 'src/cli/commands/drift/revert-apply.ts#recordReturnedIdentity', calls: 'redactForState' },
    ],
    count: 1,
  },
  ['src/cli/commands/nested-child-record-mark.ts#markRow#{ ...carried, ...stackInstanceIdCarriedFrom(carried), resources: marked, lastModified: Date.now(), }']: {
    kind: 'carry',
    why: 'writes back the parent record read under its lock, adding only a record-only mark (`true`) to one nested row',
    count: 1,
  },
  ['src/cli/commands/drift/revert-own-order.ts#saveAwsOrder#newState']: {
    kind: 'carry',
    why: 'writes back the record read under its lock, moving recorded baseline list elements only',
    count: 1,
  },
  ['src/cli/commands/drift/revert-attestation.ts#writeAheadRevertAttestations#state']: {
    kind: 'carry',
    why: 'strips the version attestation marker from loaded records',
    count: 1,
  },
  ['src/cli/commands/import/capture-with-other-stacks.ts#captureAfterChildren#state']: { kind: 'scrubbed', via: IMPORT_VIA, count: 1 },
  // The second save is the outputs pass after the children's records (#9198).
  ['src/cli/commands/import/locked-import.ts#runLockedImport#stackState']: { kind: 'scrubbed', via: IMPORT_VIA, count: 2 },
  ['src/cli/commands/import/deployed-only-cross-stack.ts#dropRecordsHeldElsewhere#rewritten']: {
    kind: 'carry',
    why: 'writes back the record read under the lock, minus the dropped rows and the dependencies naming them',
    count: 1,
  },
  // The second save is the outputs pass after the grandchildren's records (#9198).
  ['src/cli/commands/import/nested.ts#importNestedStackChildrenRecursive#childStackState']: {
    kind: 'scrubbed',
    via: IMPORT_VIA,
    count: 2,
  },
  ['src/cli/commands/rollback/replay.ts#saveState#next()']: { kind: 'scrubbed', via: REPLAY_VIA, count: 2 },
  ['src/cli/commands/rollback/replay.ts#runRollbackReplayScoped#<ref>']: {
    kind: 'carry',
    why: 'hands the local `saveState` closure above (classified) to the replay as its afterOp, and calls it before the first and after the last step (the failed-op passes share one option set with the completed replay, go-to-k/cdkd#7725)',
    count: 4,
  },
  ['src/cli/commands/rollback/replay.ts#saveLanded#<ref>']: {
    kind: 'carry',
    why: 'calls the local `saveState` closure above (classified) for the marker save, the revert gate and the settle before a pop',
    count: 1,
  },
  ['src/cli/commands/rollback/deferred-readers.ts#failedOpsSetter#ops']: { kind: 'carry', why: JOURNAL_EDIT, count: 2 },
  ['src/deployment/nested-child-state-saver.ts#save#built()']: { kind: 'scrubbed', via: REPLAY_VIA, count: 2 },
  ['src/deployment/nested-child-journal.ts#recordChildTemplateDependencies#{ ...state, ...stackInstanceIdCarriedFrom(state), resources, lastModified: Date.now(), }']:
    { kind: 'carry', why: "rewrites only the loaded records' dependency lists", count: 1 },
  ['src/cli/commands/orphan.ts#orphanCommand#rewriteResult.state']: { kind: 'scrubbed', via: ORPHAN_VIA, count: 1 },
  ['src/cli/commands/state/orphan.ts#stateOrphanResources#rewriteResult.state']: { kind: 'scrubbed', via: ORPHAN_VIA, count: 1 },
  ['src/deployment/retained-nested-child.ts#detachKeptNestedChild#copyOf(entry, region)']: {
    kind: 'carry',
    why: 'copies a loaded record to its kept-stack name, only its parent fields rewritten',
    count: 1,
  },
  ['src/deployment/retained-nested-child.ts#detachKeptNestedChild#{ ...entry.state, detachingTo: entry.target } as DetachedRecord']: {
    kind: 'carry',
    why: 'writes back the source record it read under If-Match, only marked with the copy it moves to',
    count: 1,
  },
  ['src/deployment/retained-nested-child.ts#markRemoving#{ ...read.state, detachedFrom: { ...from, removing: true } } as DetachedRecord']: {
    kind: 'carry',
    why: 'writes back the copy it read under If-Match, only its detachedFrom marked removing',
    count: 1,
  },
  ['src/deployment/retained-nested-child.ts#markComplete#{ ...read.state, detachedFrom: { ...from, complete: true } } as DetachedRecord']: {
    kind: 'carry',
    why: 'writes back the copy it read under If-Match, only its detachedFrom marked complete',
    count: 1,
  },
  ['src/cli/commands/refactor/apply.ts#applyStackRefactor#renamed']: {
    kind: 'carry',
    why: 'renames loaded records and rewrites references to the new logical ids',
    count: 1,
  },
  ['src/cli/commands/refactor-move.ts#save#state']: {
    kind: 'carry',
    why: 'renames loaded records and adds their construct path, template metadata',
    count: 1,
  },
  ['src/cli/commands/refactor-move.ts#finishPendingMoves#insertMovedRecords(dest.state, list, { Resources: {} })']: {
    kind: 'carry',
    why: 'moves loaded records into the destination stack',
    count: 1,
  },
  ['src/cli/commands/refactor-move.ts#finishPendingMoves#withoutMarks( leaving.length > 0 ? removeMovedRecords(source.state, leaving) : source.state, done )']:
    { kind: 'carry', why: 'removes moved records and their marks from the source stack', count: 1 },
  ['src/cli/commands/destroy-runner/under-lock.ts#destroyStackUnderLock#buildDestroySnapshot()']: {
    kind: 'carry',
    why:
      'the loaded records minus the deleted ones, with outputs and exports emptied: the final ' +
      'preserve save and the force-quit save once a delete landed',
    count: 2,
  },
  ['src/cli/commands/destroy-runner/under-lock.ts#destroyStackUnderLock#markedRecord()']: {
    kind: 'carry',
    why:
      'the record as loaded with only destroyUnsettled changed (go-to-k/cdkd#9194): the save before ' +
      'the first delete, and the force-quit save while nothing was deleted',
    count: 2,
  },
  ['src/cli/commands/destroy-runner/under-lock.ts#persistStateAfterDelete#buildDestroySnapshot()']: {
    kind: 'carry',
    why: 'the loaded records minus the deleted ones, with outputs and exports emptied',
    count: 1,
  },

  [`${JOURNAL}#appendRollbackJournalSegment#JSON.stringify(journal, null, 2)`]: {
    kind: 'carry',
    why: 'appends the segment its caller built (classified above) to the loaded journal',
    count: 1,
  },
  [`${JOURNAL}#setRollbackJournalFailedOperations#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#dropRollbackJournalFailedOperations#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#rewriteRollbackJournalFailedOperations#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#rewriteRollbackJournalOperations#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#reduceRollbackJournalToFailedOperations#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#popRollbackJournalSegment#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#markRollbackJournalSuperseded#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#addRollbackJournalEvidence#JSON.stringify(journal, null, 2)`]: {
    kind: 'carry',
    why: 'adds physical ids of re-created and held copies to a segment appendRollbackJournalSegment already wrote redacted',
    count: 1,
  },
  [`${JOURNAL}#markRollbackJournalImported#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  [`${JOURNAL}#dropRollbackJournalSegments#JSON.stringify(journal, null, 2)`]: { kind: 'carry', why: JOURNAL_EDIT, count: 1 },
  ['src/state/s3-state-backend/sidecars.ts#saveCreateTokenLedger#JSON.stringify(ledger, null, 2)']: {
    kind: 'no-record',
    why: 'the create-token ledger: logical ids, client tokens and a nonce',
    count: 1,
  },
  ['src/state/s3-state-backend/sidecars.ts#stackInstanceIdForFirstWrite#body']: {
    kind: 'no-record',
    why: "the stack instance id sibling: one minted id",
    count: 1,
  },
  ['src/state/deployment-events-store.ts#doFlush#body + \'\\n\'']: {
    kind: 'no-record',
    why: 'deployment events: errors and metadata, no resource properties (the store\'s own contract)',
    count: 1,
  },
  ['src/state/deployment-events-store.ts#writeIndexAndPrune#JSON.stringify(file, null, 2)']: {
    kind: 'no-record',
    why: 'the deployment events index: run ids and times',
    count: 1,
  },
  ['src/state/deployment-events-store.ts#rewriteIndexAfterPrune#JSON.stringify(file, null, 2)']: {
    kind: 'no-record',
    why: 'the deployment events index: run ids and times',
    count: 1,
  },
  ['src/assets/asset-storage/ensure.ts#ensureAssetStorage#JSON.stringify(marker, null, 2)']: {
    kind: 'no-record',
    why: 'the asset storage marker: a version and a time',
    count: 1,
  },

  // The one exports-index writer the success save, the no-change save and `cdkd import` share.
  [`${ENGINE}/outputs/publish-index.ts#publishStackExports#importableOutputs( maskCreateOnlyCredentialCopies(state.resources, { ...state, outputs: redactOutputs(deps.maskingDeps, state.outputs), }) )`]:
    { kind: 'redacted', by: 'redactOutputs', count: 1 },
  ['src/deployment/nested-child-journal.ts#revertNestedChildScoped#importableOutputs(nextState())']: {
    kind: 'carry',
    why: "publishes the child's outputs the revert restored from its journal, copied from state at rest",
    count: 1,
  },
  ['src/cli/commands/scrub/export-index.ts#repairExportIndexForStack#converged']: {
    kind: 'carry',
    why: "re-publishes the value the producer's state record holds",
    count: 1,
  },
  ['src/deployment/intrinsic-resolver/cross-stack/import-value.ts#resolveImportValue#scanned']:
    { kind: 'carry', why: "indexes the value the scan read from the producer's state record", count: 1 },

  ['src/state/export-index-store.ts#rebuild#next']: {
    kind: 'carry',
    why: "rebuilds every entry from the producers' state records at rest",
    count: 1,
  },
  ['src/state/export-index-store.ts#persist#file']: {
    kind: 'carry',
    why: 'writes the entries updateForStack / patchEntry / removeStack produced (each classified at its caller)',
    count: 1,
  },
  ['src/cli/commands/destroy-runner/under-lock.ts#persistStateAfterDelete#stackName']: { kind: 'carry', why: "removes a stack's entries", count: 1 },
  ['src/cli/commands/destroy-runner/under-lock.ts#destroyStackUnderLock#stackName']: {
    kind: 'carry',
    why: "removes a stack's entries when a force-quit saves a record a delete emptied",
    count: 1,
  },
  ['src/state/stack-record-removal.ts#dropExportsOfClearedRecord#stack.stackName']: { kind: 'carry', why: "removes a stack's entries", count: 1 },
  ['src/state/stack-record-removal.ts#removeStackRecord#stackName']: { kind: 'carry', why: "removes a stack's entries", count: 1 },
  ['src/state/stack-record-removal.ts#settle#stackName']: { kind: 'carry', why: "removes a stack's entries", count: 1 },
  ['src/cli/commands/state/orphan.ts#clearExportsWithoutRecord#stackName']: { kind: 'carry', why: "removes a stack's entries", count: 1 },

  ['src/state/s3-state-backend.ts#saveState#<ref>']: { kind: 'definition', count: 1 },
  ['src/state/s3-state-backend.ts#putRawObject#<ref>']: { kind: 'definition', count: 1 },
  ['src/state/s3-state-backend.ts#appendRollbackJournalSegment#<ref>']: { kind: 'definition', count: 1 },
  ['src/state/s3-state-backend.ts#setRollbackJournalFailedOperations#<ref>']: { kind: 'definition', count: 1 },
  ['src/state/s3-state-backend.ts#rewriteRollbackJournalFailedOperations#<ref>']: { kind: 'definition', count: 1 },
  ['src/state/s3-state-backend.ts#rewriteRollbackJournalOperations#<ref>']: { kind: 'definition', count: 1 },
};

function scan(extra: Record<string, string> = {}): { sites: Found[]; texts: Map<string, string> } {
  const abs: Record<string, string> = {};
  for (const [rel, text] of Object.entries(extra)) abs[join(ROOT, rel)] = text;
  return scanSites(TARGETS, SRC, abs);
}

function callsIn(at: string, callee: string, extra: Record<string, string>): boolean {
  const [file, fn] = at.split('#') as [string, string];
  const text = extra[file] ?? readFileSync(join(ROOT, file), 'utf8');
  return sitesIn(new Map([[callee, 0]]), join(ROOT, file), text).some(
    (s) => s.fn === fn && s.saved !== '<ref>'
  );
}

function violations(extra: Record<string, string> = {}): string[] {
  const { sites } = scan(extra);
  const problems: string[] = [];
  const counts = new Map<string, number>();
  for (const s of sites) counts.set(s.key, (counts.get(s.key) ?? 0) + 1);
  for (const [key, n] of counts) {
    const site = SITES[key];
    if (site === undefined) problems.push(`unclassified writer: ${key}`);
    else if (site.count !== n) problems.push(`${key}: ${n} sites, classified ${site.count}`);
  }
  for (const [key, site] of Object.entries(SITES)) {
    if (!counts.has(key)) problems.push(`classified writer gone: ${key}`);
    if (site.kind === 'redacted') {
      const saved = key.split('#').slice(2).join('#');
      const ok =
        site.by === undefined
          ? /^engine\.(?:withParentInfo|redactStateForPersist)\(/.test(saved)
          :
            new RegExp(`\\boutputs: ${site.by}\\(`).test(saved);
      if (!ok) problems.push(`${key}: a redacted writer must write the choke point's result`);
    }
    if (site.kind === 'scrubbed') {
      for (const { at, calls } of site.via) {
        if (!GUARDS.has(calls)) problems.push(`${key}: ${calls} is no redactor`);
        else if (!callsIn(at, calls, extra)) problems.push(`${key}: ${at} does not call ${calls}`);
      }
    }
  }
  return problems;
}

describe('every state writer goes through the redaction choke point (go-to-k/cdkd#7061)', () => {
  it('every writer is classified, and each redacted or scrubbed one reaches its redactor', () => {
    const { sites } = scan();
    // A floor, not an exact count: too few sites means a broken scan.
    expect(sites.length).toBeGreaterThanOrEqual(55);
    expect(violations()).toEqual([]);
  });

  it('each `via` is a real redactor call, not a reference', () => {
    expect(callsIn(`${ENGINE}/rollback/adopt-orphans.ts#redactOperationsForJournal`, 'scrubResourceRecord', {})).toBe(true);
    expect(callsIn(`${ENGINE}/rollback/adopt-orphans.ts#noSuchFunction`, 'scrubResourceRecord', {})).toBe(false);
  });

  const real = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

  it('probe: a new writer in a CLI command fails until classified', () => {
    const rel = 'src/cli/commands/drift/accept.ts';
    const text =
      real(rel) +
      `\nexport async function acceptAgain(b: { saveState: Function }, s: unknown): Promise<void> {\n` +
      `  await b.saveState('s', 'r', { resources: { A: { properties: s } } });\n}\n`;
    expect(violations({ [rel]: text })).toEqual([
      `unclassified writer: ${rel}#acceptAgain#{ resources: { A: { properties: s } } }`,
    ]);
  });

  it('probe: an engine save that drops withParentInfo fails', () => {
    const rel = `${ENGINE}/deploy-flow/no-change.ts`;
    const text = real(rel).replace('engine.withParentInfo(refreshedState)', 'refreshedState');
    expect(text).not.toBe(real(rel));
    expect(violations({ [rel]: text })).toEqual([
      `unclassified writer: ${rel}#deployWithoutChanges#refreshedState`,
      `classified writer gone: ${rel}#deployWithoutChanges#engine.withParentInfo(refreshedState)`,
    ]);
  });

  it('probe: a scrubbed writer whose redactor call is removed fails', () => {
    const rel = 'src/deployment/rollback-executor/replay-secrets.ts';
    const text = real(rel).replace(/scrubResourceRecord\(/g, 'Object.assign(');
    expect(text).not.toBe(real(rel));
    const problems = violations({ [rel]: text });
    expect(problems).toContain(
      `src/cli/commands/rollback/replay.ts#saveState#next(): ${rel}#redactRollbackRecord does not call scrubResourceRecord`
    );
    expect(problems).toContain(
      `src/deployment/nested-child-state-saver.ts#save#built(): ${rel}#redactRollbackRecord does not call scrubResourceRecord`
    );
  });

  it('probe: an exports index write that drops redactOutputs fails', () => {
    const rel = `${ENGINE}/outputs/publish-index.ts`;
    const text = real(rel).replace(
      'outputs: redactOutputs(deps.maskingDeps, state.outputs),',
      'outputs: state.outputs,'
    );
    expect(text).not.toBe(real(rel));
    expect(violations({ [rel]: text })).toEqual([
      `unclassified writer: ${rel}#publishStackExports#importableOutputs( maskCreateOnlyCredentialCopies(state.resources, { ...state, outputs: state.outputs, }) )`,
      `classified writer gone: ${rel}#publishStackExports#importableOutputs( maskCreateOnlyCredentialCopies(state.resources, { ...state, outputs: redactOutputs(deps.maskingDeps, state.outputs), }) )`,
    ]);
  });

  it("probe: the orphan fetcher's provenance refusal removed fails", () => {
    const rel = 'src/analyzer/orphan-rewriter/attribute-fetcher.ts';
    const text = real(rel).replace(
      'const secretDerived = secretDerivedLiveAttribute(orphan, attribute);',
      'const secretDerived = undefined as string | undefined;'
    );
    expect(text).not.toBe(real(rel));
    expect(violations({ [rel]: text })).toEqual([
      `src/cli/commands/orphan.ts#orphanCommand#rewriteResult.state: ${rel}#getAtt does not call secretDerivedLiveAttribute`,
      `src/cli/commands/state/orphan.ts#stateOrphanResources#rewriteResult.state: ${rel}#getAtt does not call secretDerivedLiveAttribute`,
    ]);
  });

  it("probe: the orphan fetcher's Ref refusal removed fails", () => {
    const rel = 'src/analyzer/orphan-rewriter/attribute-fetcher.ts';
    const text = real(rel).replace('if (secretPhysicalIdSegment(o.resourceType, o.physicalId) !== undefined) {', 'if (false) {');
    expect(text).not.toBe(real(rel));
    expect(violations({ [rel]: text })).toEqual([
      `src/cli/commands/orphan.ts#orphanCommand#rewriteResult.state: ${rel}#ref does not call secretPhysicalIdSegment`,
      `src/cli/commands/state/orphan.ts#stateOrphanResources#rewriteResult.state: ${rel}#ref does not call secretPhysicalIdSegment`,
    ]);
  });

  it('probe: an edit to a classified callback body is classified again', () => {
    const rel = 'src/deployment/cc-pending-requests.ts';
    const text = real(rel).replace("provisionedBy: 'cc-api',", "provisionedBy: 'cc-api', properties: {},");
    expect(text).not.toBe(real(rel));
    const problems = violations({ [rel]: text });
    expect(problems.some((p) => p.startsWith(`unclassified writer: ${rel}#settlePending#<callback:`))).toBe(true);
    expect(problems.some((p) => p.startsWith(`classified writer gone: ${rel}#settlePending#<callback:`))).toBe(true);
  });

  it('probe: a raw put of a new store fails until classified', () => {
    const rel = 'src/state/s3-state-backend/sidecars.ts';
    const text = real(rel) + `\nexport async function putBag(this: { putRawObject: Function }, b: object) {\n  await this.putRawObject('k', JSON.stringify(b));\n}\n`;
    expect(violations({ [rel]: text })).toEqual([
      `unclassified writer: ${rel}#putBag#JSON.stringify(b)`,
    ]);
  });

  it('probe: a comment, a string or a type naming a writer is no site', () => {
    const rel = 'src/state/zz-probe.ts';
    const text =
      `// b.saveState('s', 'r', x)\nconst S = "b.saveState('s', 'r', y)";\n` +
      `type T = Pick<{ saveState(): void }, 'saveState'>;\n`;
    expect(violations({ [rel]: text })).toEqual([]);
  });

  it('the parser reads every file it is handed', () => {
    expect(() => parseOrThrow('x.ts', 'const = ;')).toThrow(/cannot parse/);
    let n = 0;
    walkNodes(parseOrThrow('x.ts', 'f(1)') as Node, () => n++);
    expect(n).toBeGreaterThan(1);
  });
});
