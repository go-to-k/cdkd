import { describe, it, expect } from 'vite-plus/test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `tla-sync` markgate gate (.markgate.yml) must cover every file the TLA+
 * models in specs/tla/ cite, or a change to a cited file merges without the
 * sync review `.claude/hooks/tla-sync-gate.sh` exists to require.
 *
 * A model cites code two ways: a "Cited files" block of repo-relative paths in
 * its header, and short `file.ts:line` citations in its body. Checked here:
 * every listed path exists and is matched by an include glob; every short
 * citation resolves to a listed path of the same model; the models themselves
 * are in scope. Globs and files only -- no wording is read.
 */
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

/** Repo-relative paths a model lists (its "Cited files" block and any other full path). */
const LISTED = /(?<![\w./-])((?:src|docs|tests)\/[\w./-]+\.(?:ts|md))/g;
/** A short `path.ts:<line>` citation. */
const SHORT = /(?<![\w./-])([\w./-]+\.ts):\d/g;

describe('tla-sync gate scope covers every file the TLA+ models cite', () => {
  const models = tlaFiles(SPECS).filter((p) => !p.endsWith('Trace.tla') && !p.endsWith('MC.tla'));
  const globs = includeGlobs().map((g) => ({ glob: g, re: globToRegExp(g) }));
  const covered = (path: string): boolean => globs.some((g) => g.re.test(path));

  it('finds every model and its cited files', () => {
    expect(models.map((p) => relative(SPECS, p)).sort()).toEqual([
      'arming-identity/CdkdArmingIdentity.tla',
      'band-recreate/CdkdBandRecreate.tla',
      'capture-baseline/CdkdCaptureBaseline.tla',
      'cc-create-budget/CdkdCcCreateBudget.tla',
      'cc-delete-settle/CdkdCcDeleteSettle.tla',
      'cc-update-settle/CdkdCcUpdateSettle.tla',
      'cognito-removals/CdkdCognitoRemovals.tla',
      'create-settle/CdkdCreateSettle.tla',
      'dag/CdkdDag.tla',
      'deadline-retry/CdkdDeadlineRetry.tla',
      'delete-in-flight/CdkdDeleteInFlight.tla',
      'destroy-holdback/CdkdDestroyHoldback.tla',
      'esm-residue/CdkdEsmResidue.tla',
      'failed-create-recovery/CdkdFailedCreateRecovery.tla',
      'failed-update-revert/CdkdFailedUpdateRevert.tla',
      'global-table-capacity/CdkdGlobalTableCapacity.tla',
      'journal/CdkdJournal.tla',
      'kms-pending-deletion/CdkdKmsPendingDeletion.tla',
      'late-apply/CdkdLateApply.tla',
      'lock/CdkdLock.tla',
      'managed-stack-settle/CdkdManagedStackSettle.tla',
      'nat-clear/CdkdNatClear.tla',
      'observed-restore/CdkdObservedRestore.tla',
      'orphan-reader/CdkdOrphanReader.tla',
      'parent-slot/CdkdParentSlot.tla',
      'remnant-settle/CdkdRemnantSettle.tla',
      'replacement-holder/CdkdReplacementHolder.tla',
      'retained-reference/CdkdRetainedReference.tla',
      'rollback-order/CdkdRollbackOrder.tla',
      'rule-revert/CdkdRuleRevert.tla',
      'run-task-creds-teardown/CdkdRunTaskCredsTeardown.tla',
      'secret-attachment/CdkdSecretAttachment.tla',
      'secret-slot/CdkdSecretSlot.tla',
      'segments/CdkdSegments.tla',
      'sibling-recapture/CdkdSiblingRecapture.tla',
      'superseded-entries/CdkdSupersededEntries.tla',
      'table-tags/CdkdTableTags.tla',
      'topic-recreate/CdkdTopicRecreate.tla',
      'traits/CdkdTraits.tla',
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

    it(`${name}: every short citation resolves to a listed file`, () => {
      const unresolved = [...new Set([...text.matchAll(SHORT)].map((m) => m[1]!))].filter(
        (cite) => !listed.some((p) => p === cite || p.endsWith(`/${cite}`))
      );
      expect(unresolved, 'add the full path to the model header\'s "Cited files" block').toEqual(
        []
      );
    });
  }

  it('every include glob matches at least one file (no stale entry)', () => {
    const stale = globs
      .filter((g) => !g.glob.includes('*'))
      .filter((g) => !existsSync(join(repoRoot, g.glob)))
      .map((g) => g.glob);
    expect(stale).toEqual([]);
  });
});
