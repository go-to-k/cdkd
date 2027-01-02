import { describe, it, expect } from 'vite-plus/test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SPECS = join(repoRoot, 'specs', 'tla');

function tlaFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === '.tools' ? [] : tlaFiles(p);
    return name.endsWith('.tla') ? [p] : [];
  });
}

function includeGlobs(): string[] {
  const yml = readFileSync(join(repoRoot, '.markgate.yml'), 'utf8');
  const m = /^ {2}tla-sync:\n([\s\S]*?)(?=^ {2}[a-z][a-z-]*:$|(?![\s\S]))/m.exec(yml);
  expect(m, '.markgate.yml declares no `tla-sync` gate').not.toBeNull();
  return [...m![1].matchAll(/^\s+- "([^"]+)"$/gm)].map((e) => e[1]!);
}

function globToRegExp(glob: string): RegExp {
  const body = glob
    .split('**')
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
    .join('.*');
  return new RegExp(`^${body}$`);
}

const LISTED = /(?<![\w./-])((?:src|docs|tests)\/[\w./-]+\.(?:ts(?![\w#])|md(?!\w)))/g;
const CITATION = /(?<![\w./#-])([\w./-]+\.ts)?#([A-Za-z_$][\w$]*)/g;
const MALFORMED_CITATION = /\.ts#(?![A-Za-z_$])|(?<![\w])#[A-Za-z_$][\w$]*\.+\w+|\.ts#[\w$]+\.+\w+/g;
const LINE_CITATION = /\.(?:ts|md):\d|#\w+:\d|(?<=[\s(]):\d+|, (?!20\d\d-\d\d\b)\d{2,}-\d{2,}(?!\d| s\b)/g;

const identifiers = new Map<string, Set<string>>();
function identifiersOf(path: string): Set<string> {
  let found = identifiers.get(path);
  if (!found) {
    const names = (found = new Set<string>());
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) names.add(node.text);
      ts.forEachChild(node, visit);
    };
    const text = readFileSync(join(repoRoot, path), 'utf8');
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest));
    identifiers.set(path, found);
  }
  return found;
}

const matches = (path: string, cited: string): boolean =>
  path === cited || path.endsWith(`/${cited}`);

function badCitations(text: string, listed: readonly string[]): string[] {
  const unresolved = [...text.matchAll(CITATION)]
    .filter(([, file, symbol]) => {
      const files = listed.filter((p) => p.endsWith('.ts') && (!file || matches(p, file)));
      if (file && files.length !== 1) return true;
      return !files.some((p) => identifiersOf(p).has(symbol!));
    })
    .map((m) => m[0]);
  return [...(text.match(LINE_CITATION) ?? []), ...(text.match(MALFORMED_CITATION) ?? []), ...unresolved];
}

describe('tla-sync gate scope covers every file the TLA+ models cite', () => {
  const models = tlaFiles(SPECS).filter((p) => !p.endsWith('Trace.tla') && !p.endsWith('MC.tla'));
  const globs = includeGlobs().map((g) => ({ glob: g, re: globToRegExp(g) }));
  const covered = (path: string): boolean => globs.some((g) => g.re.test(path));

  it('finds every model and its cited files', () => {
    expect(models.map((p) => relative(SPECS, p)).sort()).toEqual([
      'arming-identity/CdkdArmingIdentity.tla',
      'band-recreate/CdkdBandRecreate.tla',
      'busy-call/CdkdBusyCall.tla',
      'capture-baseline/CdkdCaptureBaseline.tla',
      'cc-create-budget/CdkdCcCreateBudget.tla',
      'cc-delete-settle/CdkdCcDeleteSettle.tla',
      'cc-update-settle/CdkdCcUpdateSettle.tla',
      'chosen-revert/CdkdChosenRevert.tla',
      'cognito-removals/CdkdCognitoRemovals.tla',
      'create-intent/CdkdCreateIntent.tla',
      'create-interval/CdkdCreateInterval.tla',
      'create-over-leftover/CdkdCreateOverLeftover.tla',
      'create-settle/CdkdCreateSettle.tla',
      'create-slot/CdkdCreateSlot.tla',
      'created-replay/CdkdCreatedReplay.tla',
      'dag/CdkdDag.tla',
      'datasync-secret-move/CdkdDataSyncSecretMove.tla',
      'deadline-retry/CdkdDeadlineRetry.tla',
      'declared-destroy-order/CdkdDeclaredDestroyOrder.tla',
      'delete-in-flight/CdkdDeleteInFlight.tla',
      'dependent-release/CdkdDependentRelease.tla',
      'destroy-consumer-recheck/CdkdDestroyConsumerRecheck.tla',
      'destroy-holdback/CdkdDestroyHoldback.tla',
      'destroy-interrupt/CdkdDestroyInterrupt.tla',
      'drift-revert-order/CdkdDriftRevertOrder.tla',
      'ecs-cluster-tasks/CdkdEcsClusterTasks.tla',
      'ecs-drain/CdkdEcsDrain.tla',
      'ecs-protection/CdkdEcsProtection.tla',
      'ecs-rollout-wait/CdkdEcsRolloutWait.tla',
      'endpoint-change/CdkdEndpointChange.tla',
      'esm-residue/CdkdEsmResidue.tla',
      'events-index/CdkdEventsIndex.tla',
      'expiry-checkpoint/CdkdExpiryCheckpoint.tla',
      'export-index-region/CdkdExportIndexRegion.tla',
      'export-index-removal/CdkdExportIndexRemoval.tla',
      'failed-create-recovery/CdkdFailedCreateRecovery.tla',
      'failed-update-order/CdkdFailedUpdateOrder.tla',
      'failed-update-revert/CdkdFailedUpdateRevert.tla',
      'finish-segment/CdkdFinishSegment.tla',
      'force-quit-update/CdkdForceQuitUpdate.tla',
      'fsx-route-ownership/CdkdFsxRouteOwnership.tla',
      'gc-scan/CdkdGcScan.tla',
      'generated-name-order/CdkdGeneratedNameOrder.tla',
      'global-table-capacity/CdkdGlobalTableCapacity.tla',
      'held-copies/CdkdHeldCopies.tla',
      'held-interrupt/CdkdHeldInterrupt.tla',
      'import-destroy-race/CdkdImportDestroyRace.tla',
      'in-run-consumer-order/CdkdInRunConsumerOrder.tla',
      'in-update-replace/CdkdInUpdateReplace.tla',
      'inline-parent/CdkdInlineParent.tla',
      'interrupt-latch/CdkdInterruptLatch.tla',
      'journal/CdkdJournal.tla',
      'kept-creates/CdkdKeptCreates.tla',
      'kms-pending-deletion/CdkdKmsPendingDeletion.tla',
      'late-apply/CdkdLateApply.tla',
      'late-approval/CdkdLateApproval.tla',
      'late-default/CdkdLateDefault.tla',
      'late-fill/CdkdLateFill.tla',
      'late-role-refusal/CdkdLateRoleRefusal.tla',
      'late-supplier/CdkdLateSupplier.tla',
      'lattice-target-drain/CdkdLatticeDrain.tla',
      'ledger-entry/CdkdLedgerEntry.tla',
      'list-entry-removal/CdkdListEntryRemoval.tla',
      'live-identity/CdkdLiveIdentity.tla',
      'local-creds-guard/CdkdLocalCredsGuard.tla',
      'lock/CdkdLock.tla',
      'lost-child-readers/CdkdLostChildReaders.tla',
      'lost-create-answer/CdkdLostCreateAnswer.tla',
      'lost-resolvers/CdkdLostResolvers.tla',
      'managed-stack-settle/CdkdManagedStackSettle.tla',
      'migrate-nested-outputs/CdkdMigrateNestedOutputs.tla',
      'moved-id-cleanup/CdkdMovedIdCleanup.tla',
      'moved-id-revert/CdkdMovedIdRevert.tla',
      'nat-clear/CdkdNatClear.tla',
      'nested-cleanup-order/CdkdNestedCleanupOrder.tla',
      'nested-detach/CdkdNestedDetach.tla',
      'nested-tags-revert/CdkdNestedTagsRevert.tla',
      'observed-restore/CdkdObservedRestore.tla',
      'orphan-reader/CdkdOrphanReader.tla',
      'output-preview/CdkdOutputPreview.tla',
      'parent-slot/CdkdParentSlot.tla',
      'pending-id-add/CdkdPendingIdAdd.tla',
      'pool-default/CdkdPoolDefault.tla',
      'queued-reader-hold/CdkdQueuedReaderHold.tla',
      'reboot-busy/CdkdRebootBusy.tla',
      'recorded-cycle/CdkdRecordedCycle.tla',
      'regenerated-secret/CdkdRegeneratedSecret.tla',
      'remnant-settle/CdkdRemnantSettle.tla',
      'replacement-holder/CdkdReplacementHolder.tla',
      'replica-scaling/CdkdReplicaScaling.tla',
      'repoint-plan/CdkdRepointPlan.tla',
      'response-url/CdkdResponseUrl.tla',
      'retained-copies/CdkdRetainedCopies.tla',
      'retained-reference/CdkdRetainedReference.tla',
      'reverted-version/CdkdRevertedVersion.tla',
      'rollback-order/CdkdRollbackOrder.tla',
      'rule-revert/CdkdRuleRevert.tla',
      'run-task-creds-teardown/CdkdRunTaskCredsTeardown.tla',
      'secret-attachment/CdkdSecretAttachment.tla',
      'secret-slot/CdkdSecretSlot.tla',
      'segments/CdkdSegments.tla',
      'sg-default-egress/CdkdSgDefaultEgress.tla',
      'shared-create/CdkdSharedCreate.tla',
      'sibling-derived/CdkdSiblingDerived.tla',
      'sibling-recapture/CdkdSiblingRecapture.tla',
      'stale-update/CdkdStaleUpdate.tla',
      'state-destroy-order/CdkdStateDestroyOrder.tla',
      'superseded-entries/CdkdSupersededEntries.tla',
      'table-tags/CdkdTableTags.tla',
      'throttled-destroy/CdkdThrottledDestroy.tla',
      'topic-recreate/CdkdTopicRecreate.tla',
      'traits/CdkdTraits.tla',
      'unfinished-child/CdkdUnfinishedChild.tla',
      'unfinished-nested-create/CdkdUnfinishedNestedCreate.tla',
      'unread-removal/CdkdUnreadRemoval.tla',
      'unsent-update/CdkdUnsentUpdate.tla',
      'wiring-lifetime/CdkdWiringLifetime.tla',
    ]);
  });

  for (const model of tlaFiles(SPECS)) {
    const name = relative(repoRoot, model);
    const text = readFileSync(model, 'utf8');
    const listed = [...new Set([...text.matchAll(LISTED)].map((m) => m[1]!))];

    it(`${name}: every listed file exists and is in the gate's scope`, () => {
      expect(covered(name), `${name} itself is outside tla-sync.include`).toBe(true);
      const missing = listed.filter((p) => !existsSync(join(repoRoot, p)));
      expect(missing, 'listed files that do not exist').toEqual([]);
      const outside = listed.filter((p) => !covered(p));
      expect(outside, 'listed files no tla-sync.include glob matches').toEqual([]);
    });

    it(`${name}: every citation names a symbol of a listed file, never a line`, () => {
      expect(
        badCitations(text, listed),
        'cite `file.ts#symbol`: an identifier in the code of the one listed file it matches'
      ).toEqual([]);
    });
  }

  it('sees both citation forms', () => {
    const all = tlaFiles(SPECS).flatMap((p) => [...readFileSync(p, 'utf8').matchAll(CITATION)]);
    expect(all.filter((m) => m[1]).length).toBeGreaterThan(400);
    expect(all.filter((m) => !m[1]).length).toBeGreaterThan(20);
  });

  it.each([
    'dag-executor.ts:194',
    'dag-executor.ts#dispatch, 209-213',
    'dag-executor.ts#dispatch:209',
    'dag-executor.ts#dispatch and :7',
    'docs/provider-rules.md:412',
    'dag-executor.ts# dispatch',
    'dag-executor.ts#noSuchName',
    'dag-executor.ts#dispatch.push',
    'dag-executor.ts#dispatch..missing',
    '#dispatch.push',
    'executor.ts#dispatch',
    'dag-executor.ts#failed',
    '#noSuchName',
  ])('refuses %s', (cite) => {
    expect(badCitations(`(${cite})`, ['src/deployment/dag-executor.ts'])).not.toEqual([]);
  });

  it('refuses a file name two listed files share', () => {
    const files = ['kinesis', 'stepfunctions'].map((d) => `src/provisioning/providers/${d}/update.ts`);
    expect(badCitations('update.ts#update', files)).toEqual(['update.ts#update']);
    expect(badCitations('kinesis/update.ts#update', files)).toEqual([]);
  });

  it('accepts a symbol, a repeated file, a date, a version and a duration', () => {
    const text = '(dag-executor.ts#dispatch, #halted, 2026-12-18, #8750, `:2`, 13-43 s)';
    expect(badCitations(text, ['src/deployment/dag-executor.ts'])).toEqual([]);
  });

  it('every include glob matches at least one file (no stale entry)', () => {
    const stale = globs
      .filter((g) => !g.glob.includes('*'))
      .filter((g) => !existsSync(join(repoRoot, g.glob)))
      .map((g) => g.glob);
    expect(stale).toEqual([]);
  });
});
