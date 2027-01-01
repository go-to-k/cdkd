import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

/**
 * Separators are [ \t]*, not \s*: \s crosses lines and counts a wrapped ternary as a key. The
 * lookbehind must allow a leading dot.
 */
const OBSERVED_WRITE_SOURCE = String.raw`^(?![ \t]*(?:\*|\/\/)).*?(?<![\w$])observedProperties(?:[ \t]*(?:\?\?|\|\||&&)?=(?!=)|[ \t]*:)`;
const OBSERVED_WRITE_LINE = new RegExp(OBSERVED_WRITE_SOURCE);
const OBSERVED_WRITE_ALL = new RegExp(OBSERVED_WRITE_SOURCE, 'gm');

const OBSERVED_ASSIGNMENT = /(?<![\w$])observedProperties[ \t]*(?:\?\?|\|\||&&)?=(?!=)/;

const EXPECTED: Readonly<Record<string, { readonly sites: number; readonly why: string }>> = {
  'src/cli/commands/import/observed-capture.ts': {
    sites: 1,
    why:
      "`captureObservedForImportedResources` — the issue #2828 site. Serves BOTH " +
      'import call sites (the root walk and the recursive ' +
      '`--migrate-from-cloudformation` child walk). The read passes ' +
      '`baselineHoldingExpected` (go-to-k/cdkd#8654 / #8661) before the redaction at the site.',
  },
  'src/deployment/deploy-engine/observed-capture-unapplied.ts': {
    sites: 2,
    why:
      '`holdSentValues` (go-to-k/cdkd#9094) — the sent value at a key AWS has yet to apply — and ' +
      '`markUnappliedSentKeys`, which takes removed tags out of the bag. Both run only from `drainObservedCaptures`; see UNREDACTED_AT_SITE below.',
  },
  'src/deployment/deploy-engine/observed-capture-expected.ts': {
    sites: 1,
    why:
      '`installExpectedBaseline` (go-to-k/cdkd#8661) — the deploy-start refresh of a record ' +
      'with no baseline, split out of `drainObservedCaptures`; see UNREDACTED_AT_SITE below.',
  },
  'src/provisioning/unread-keys.ts': {
    sites: 3,
    why:
      'NOT a persisted read (go-to-k/cdkd#9150): a local alias in `settleUnreadKeysAtCapture`, ' +
      'the in-memory copy `withFailedTagCaptureUnread` hands the comparator, without its `Tags`, ' +
      'and the recorded template tags, in state form already, that `putDeclaredTagsWhereNeverRead` ' +
      'puts into the earlier baseline.',
  },
  'src/provisioning/exclusive-modes.ts': {
    sites: 1,
    why: "NOT an AWS read: a loaded record's own snapshot without the settings of a mode its template does not name, or with that mode's constant default",
  },
  'src/provisioning/cloud-control/versioned-read-members.ts': {
    sites: 2,
    why:
      'NOT an AWS read (go-to-k/cdkd#9269): a loaded record\'s own snapshot with one member taken ' +
      'from the version object it stores, or left at the reference or mask the record holds, and ' +
      'on a save the same snapshot without that object. No leaf arrives from outside the record.',
  },
  'src/cli/commands/state/refresh-observed-stack.ts': {
    sites: 2,
    why:
      '`cdkd state refresh-observed` — the issue #1926 site, the first of this class; and the ' +
      'in-memory earlier record `settleUnreadKeysAtCapture` compares with.',
  },
  'src/deployment/secret-redaction/off-template-echo.ts': {
    sites: 7,
    why:
      '`withOffTemplateEchoesMasked` (go-to-k/cdkd#7158) — writes back the bag it was handed, ' +
      'already redacted by its caller, with more leaves masked: it adds no leaf, only removes ' +
      'secrets echoed under keys the template lacks. `withSnapshotMasked` and `snapshotForDrift` mask places of ' +
      'the stored snapshot that hold a secret in clear, and add no text; the others read a ' +
      'snapshot or hand it over in memory.',
  },
  'src/deployment/secret-redaction/stored-reference-positions.ts': {
    sites: 1,
    why:
      '`withStoredReferencePositionsMasked` (go-to-k/cdkd#7167) — writes back an orphan or ' +
      'superseded record\'s own stored bag with each leaf at a position its `properties` hold a ' +
      'secret reference at put back on that reference text or masked: it adds no other value.',
  },
  'src/deployment/secret-redaction/redact-state/unheld-secrets.ts': {
    sites: 1,
    why:
      '`replaceUnheldBaselineSecrets` (go-to-k/cdkd#9626) — the last pass over a redacted bag: puts what ' +
      'the earlier record held, the reference text or a mask where the read lacks the secret.',
  },
  'src/deployment/secret-redaction/redact-state/scrub-record.ts': {
    sites: 1,
    why:
      '`scrubResourceRecord` — the redactor itself, shared by the deploy persist ' +
      'choke point and `cdkd scrub`. Redacts by construction.',
  },
  'src/deployment/deploy-engine/observed-capture.ts': {
    sites: 5,
    why:
      '`drainObservedCaptures`, a method of the engine\'s `ObservedCapture` collaborator ' +
      '— the one ASSIGNMENT site that legitimately does NOT redact at the call ' +
      'site; see UNREDACTED_AT_SITE below — plus a `:`-form WRITE in ' +
      '`pruneMembersSiblingsStoppedWriting` (go-to-k/cdkd#6343), which drops IAM list ' +
      'members from a bag already on the record and so adds no leaf, and its twin ' +
      'for security-group rules (go-to-k/cdkd#6420), which likewise only drops rules, ' +
      'and its table-driven twin (go-to-k/cdkd#6610), which drops or empties a member list, ' +
      'and its twin for event bus statements (go-to-k/cdkd#9082), which only drops statements; ' +
      "the record persists through the same engine choke point.",
  },
  'src/deployment/earlier-comparison.ts': {
    sites: 1,
    why:
      '`settle` rewrites one property of the stored baseline to what a save of it writes: the value ' +
      'redacted for state and masked at its NoEcho positions, or the comparison resolve, which ' +
      'leaves every secret reference as text.',
  },
  'src/deployment/stack-records-scope.ts': {
    sites: 2,
    why:
      '`observedDropper` (`StackRecordsView.recordObservedDropped`, go-to-k/cdkd#7538) — a `:`-form ' +
      "WRITE of the record's own bag minus one key, after a delete detached the value AWS held " +
      "there (a stage's kept client certificate) — and its twin `observedEntriesDropper` " +
      "(`recordObservedEntriesDropped`), the record's own bag with entries filtered out of one " +
      "list (an ECS service's kept target group): neither adds a leaf. The deploy view persists " +
      'through the engine choke point; the replay view of a standalone `cdkd rollback` saves ' +
      'without a scrub, and is safe because the result is a subset of a bag already redacted ' +
      'at load or per op. Drop-only is pinned in removed-referents-7538.test.ts and ' +
      'ecs-service-referent-detach-7538.test.ts.',
  },
  'src/deployment/sibling-redacted-baselines.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE in `recordWithoutRedactedSiblingMembers`: the record\'s own ' +
      '`observedProperties` with the members a redacted sibling may own taken OUT. ' +
      'Removal only, so it adds no leaf to redact.',
  },
  'src/provisioning/providers/elbv2/oidc-secret.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE in `withoutRecordedOidcSecrets` (go-to-k/cdkd#8399): the record\'s ' +
      'own `observedProperties` with one member (an OIDC `ClientSecret` an older capture ' +
      'kept) taken OUT of its actions. Removal only, so it adds no leaf to redact.',
  },
  'src/deployment/read-current-state-context.ts': {
    sites: 1,
    why:
      'A `:`-form COPY of a sibling record\'s own bag into the read context (go-to-k/cdkd#9645). ' +
      'The context is never saved, and the bag was redacted when it was stored.',
  },
  'src/deployment/cross-stack-writers.ts': {
    sites: 1,
    why:
      'The same `:`-form COPY for a record of another stack (go-to-k/cdkd#9645): never saved.',
  },
  'src/cli/commands/drift/accept.ts': {
    sites: 1,
    why:
      "A `:`-form WRITE — `--accept`'s new baseline (redacted into " +
      '`redactedBaseline` one statement earlier).',
  },
  'src/cli/commands/drift/revert-deploy-sent.ts': {
    sites: 1,
    why: 'A `:`-form COPY of the baseline without the members AWS chooses, only compared: never saved.',
  },
  'src/cli/commands/drift/revert-own-order.ts': {
    sites: 1,
    why:
      "A `:`-form WRITE of the record's own bag with its lists in the order AWS answers " +
      '(go-to-k/cdkd#9858): no value of the read is stored, and a masked list is left alone.',
  },
  'src/cli/commands/drift/revert.ts': {
    sites: 2,
    why:
      'A `:`-form WRITE — the issue #1644 revert narrowing (redacted into ' +
      '`delta` before it reaches `newBaseline`) — plus one `:`-form READ, the ' +
      'ternary picking the revert baseline, which the pattern cannot tell from a ' +
      'key and which is listed rather than excused by a cleverer regex.',
  },
  'src/cli/commands/scrub/noecho.ts': {
    sites: 1,
    why:
      '`applyScrubNoEcho` (go-to-k/cdkd#4043 Phase C) masks the `NoEcho` positions of ' +
      'a bag `scrubResourceRecord` already redacted, as the deploy\'s ' +
      '`applyNoEchoPersist` does.',
  },
  'src/cli/commands/scrub/unpositioned.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE that keeps no value at all: `--mask-unpositioned` ' +
      '(go-to-k/cdkd#7194) replaces EVERY string leaf of an orphan or superseded ' +
      "record's readback with the mask, over a record scrub cannot position.",
  },
  'src/cli/commands/scrub/twin-references.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE over the bag `scrubResourceRecord` just redacted: ' +
      '`withObservedTwinsPositioned` puts an observed leaf on its own expression only where ' +
      'this pass\'s resolution of that text is the stored leaf exactly (go-to-k/cdkd#7154).',
  },
  'src/cli/commands/scrub/stack-rewrite.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE over the bag `scrubResourceRecord` just redacted: ' +
      '`keepTemplateLiteralLeaves` puts back only a leaf equal to the TEMPLATE\'s own ' +
      'plain literal and to no recorded plaintext (go-to-k/cdkd#6303).',
  },
  'src/cli/commands/scrub/stack-resolve.ts': {
    sites: 1,
    why:
      'NOT a write: the READ that feeds a rollback-orphan record\'s third bag into ' +
      "the needle-learning resolve (issue go-to-k/cdkd#2943). `scrubResourceRecord` " +
      'scrubs `observedProperties` as well as `properties` and `attributes`, so a ' +
      'secret living only in the observed bag — service-echoed, redacted at write ' +
      "time by another resource's needle — would otherwise have no needle of its " +
      'own. The rewrite that follows goes through `scrubResourceRecord`, which is ' +
      'listed in its own entry.',
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts': {
    sites: 1,
    why:
      'NOT a write: the destructuring rename that STRIPS `observedProperties` off a ' +
      'previous-generation record before a reverse-replacement replay re-adopts it.',
  },
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts': {
    sites: 1,
    why:
      'NOT a write: the destructuring rename that STRIPS `observedProperties` off the ' +
      'journaled record before a failed delete-first replacement re-creates the old resource ' +
      '(go-to-k/cdkd#6958), as the reverse replacement does.',
  },
  'src/deployment/rollback-executor/prior-baseline.ts': {
    sites: 1,
    why:
      "`withPriorSnapshot` (go-to-k/cdkd#9067): an older journal segment's snapshot, in state " +
      'form and without the keys that may repeat a secret, on an in-memory copy. With a mask in ' +
      'it the copy is only compared, never stored.',
  },
  'src/deployment/rollback-executor/replay-masked-baseline.ts': {
    sites: 2,
    why:
      '`withRevertedPlainKeys` (go-to-k/cdkd#9184): the keys an in-place revert put back, for a ' +
      'record with a NoEcho value. Handed to `scrubResourceRecord`, and a key the redaction ' +
      'changes keeps its earlier value, as does every key a secret marks.',
  },
  'src/deployment/rollback-executor/replay-observed-refresh.ts': {
    sites: 5,
    why:
      '`withRefreshedObservedBaseline` (go-to-k/cdkd#6526), two `:`-form sites: the ' +
      "rollback revert's readback handed to `scrubResourceRecord` as its input, and " +
      'the record taking the bag that call returned. Nothing reaches the record ' +
      'unscrubbed; the redaction is `tests/unit/deployment/' +
      "rollback-revert-observed-refresh-6526.test.ts`'s to pin. The third is NOT a " +
      'write: `withoutReplacedBaseline` (go-to-k/cdkd#8255) STRIPS the old ' +
      "resource's bag off a record a replacing revert left unread. The fourth " +
      '(go-to-k/cdkd#8963) copies values the current record ' +
      'already holds in state form, none of them masked. The fifth, `withoutStaleTags` ' +
      '(go-to-k/cdkd#9634), is a copy to compare with, never stored: the stored bag with more masks.',
  },
  'src/deployment/rollback-executor/revision-readers.ts': {
    sites: 2,
    why:
      '`withRevisionReaderProperties` (go-to-k/cdkd#7292) and `readersToRepoint` ' +
      "(go-to-k/cdkd#7723): an in-memory copy of a journaled op's STORED " +
      '`previousState.observedProperties`, or of an unreached reader\'s CURRENT record ' +
      "bag (both state bags, redacted when they were written), with only a moved " +
      'revision ARN, public address or physical id leaf rewritten. No pair is built ' +
      'from a masked or `{{resolve:` value (an unmatchable id moves nothing), so no mask ' +
      'or reference is replaced, and the replay records both through `redactRollbackRecord`.',
  },
  'src/deployment/deploy-engine/noecho.ts': {
    sites: 1,
    why:
      '`applyNoEchoPersist` (go-to-k/cdkd#4043): masks the `NoEcho` coordinates of a ' +
      'bag `scrubResourceRecord` already redacted, on the same persist choke point.',
  },
  'src/deployment/rollback-executor/forward-removals.ts': {
    sites: 1,
    why:
      'NOT a write: `withForwardRemovals` (go-to-k/cdkd#8493) READS the restored ' +
      "record's `observedProperties` to name the keys a Cloud Control read returns.",
  },
  'src/deployment/unsent-members.ts': {
    sites: 1,
    why:
      'NOT a write: `withUnsentMembers` (go-to-k/cdkd#9714) hands the comparator an in-memory copy of ' +
      'the record with the baseline it is about to store, which is redacted when it is saved.',
  },
  'src/deployment/unsettled-convergence.ts': {
    sites: 1,
    why:
      '`withRestoredSnapshotOfKept` (go-to-k/cdkd#8464): a revert that kept a removed ' +
      'name unsettled puts back one member of the restored record\'s STORED ' +
      '`observedProperties` (already redacted at its persist); `usableRestoredValue` ' +
      'refuses a `***` or `{{resolve:` value, so nothing unredacted is introduced.',
  },
  'src/deployment/ssm-slashed-name-heal.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE that re-spells only the `Name` key of a stored, already ' +
      'redacted bag to the cdkd-generated parameter name (go-to-k/cdkd#6274); the ' +
      "record then persists through the deploy's redacting choke point.",
  },
  'src/deployment/expected-baseline.ts': {
    sites: 1,
    why:
      'NOT a write: `withOlderBaselineCompleted` (go-to-k/cdkd#9920) hands the comparator an ' +
      'in-memory copy of the record, its stored baseline completed from its stored properties.',
  },
  'src/deployment/unsent-baseline.ts': {
    sites: 1,
    why:
      'NOT a write: `keepUnsent` (go-to-k/cdkd#8969) hands the comparator an in-memory copy of ' +
      'the record with its earlier baseline, which was redacted when it was written.',
  },
  'src/provisioning/stateful-types.ts': {
    sites: 3,
    why:
      'NOT writes: three PARAMETER declarations on the stateful-recreate predicates, ' +
      'which read the bag and never build one. They match because a parameter is ' +
      'spelled `name: Type` like an object-literal key.',
  },
};

const UNREDACTED_AT_SITE: Readonly<Record<string, string>> = {
  'src/provisioning/unread-keys.ts':
    'No AWS read: `putDeclaredTagsWhereNeverRead` copies tags of the stored `properties`, which hold references and masks, never a resolved value (go-to-k/cdkd#9665).',
  'src/deployment/deploy-engine/observed-capture.ts':
    'The deploy path redacts at its single persist CHOKE POINT — every ' +
    '`stateBackend.saveState` in the engine goes through `withParentInfo` -> ' +
    '`redactStateForPersist` -> `scrubResourceRecord`, which covers `properties` / ' +
    '`attributes` / `observedProperties` uniformly across create / update / ' +
    'replacement / rollback / observed-capture. Redacting again here would be ' +
    'redundant, and — unlike import, which has no such choke point — the engine ' +
    'cannot persist an unredacted record at all.',
  'src/deployment/deploy-engine/observed-capture-expected.ts':
    'Called only from `drainObservedCaptures`, so the same engine persist choke point ' +
    'redacts it.',
  'src/deployment/deploy-engine/observed-capture-unapplied.ts':
    'Called only from `drainObservedCaptures` too, so the same choke point redacts it: the seeded ' +
    'value is the one at the same key of `properties`.',
};

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function posixPath(file: string): string {
  return relative(REPO_ROOT, file).split(sep).join('/');
}

function scanPopulation(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of walkTsFiles(SRC_ROOT)) {
    const matches = readFileSync(file, 'utf-8').match(OBSERVED_WRITE_ALL);
    if (matches && matches.length > 0) {
      found[posixPath(file)] = matches.length;
    }
  }
  return found;
}

function scanAssignments(): Array<{ path: string; line: number; text: string }> {
  const out: Array<{ path: string; line: number; text: string }> = [];
  for (const file of walkTsFiles(SRC_ROOT)) {
    const lines = readFileSync(file, 'utf-8').split('\n');
    lines.forEach((text, i) => {
      if (OBSERVED_WRITE_LINE.test(text) && OBSERVED_ASSIGNMENT.test(text)) {
        out.push({ path: posixPath(file), line: i + 1, text: text.trim() });
      }
    });
  }
  return out;
}

describe('observedProperties write population (issue #2828)', () => {
  it('every write site in src/ is listed here with a reason', () => {
    const actual = scanPopulation();
    const expectedCounts = Object.fromEntries(
      Object.entries(EXPECTED).map(([path, entry]) => [path, entry.sites])
    );

    expect(actual).toEqual(expectedCounts);
  });

  it('holds LITERAL totals, so the table shrinking is visible on its own', () => {
    // Literal totals on purpose: sums derived from EXPECTED would still pass after rows are
    // deleted.
    const actual = scanPopulation();
    expect(Object.values(actual).reduce((a, b) => a + b, 0)).toBe(66);
    expect(Object.keys(EXPECTED)).toHaveLength(41);
  });

  it('every ASSIGNMENT-form site redacts at the call site, or is allow-listed', () => {
    const assignments = scanAssignments();

    // Keep the exact count after the loop, so a new bare writer is reported by file rather than as
    // a count mismatch.
    expect(assignments.length, 'the assignment scan found nothing — it is inert').toBeGreaterThan(
      0
    );

    for (const { path, line, text } of assignments) {
      if (path in UNREDACTED_AT_SITE) continue;
      expect(
        /observedProperties[ \t]*(?:\?\?|\|\||&&)?=[ \t]*(?:redactSecretsForState|redactForState|redactAtProvenance|withUnheldSecretsReplaced)\(/.test(text),
        `${path}:${line} assigns observedProperties without redactForState — ` +
          'this is the issue #2828 / #1926 class. Redact at the site, or add an ' +
          'UNREDACTED_AT_SITE entry naming where the redaction actually happens.'
      ).toBe(true);
    }

    expect(assignments.length).toBe(9);
  });

  it('the allow-list stays at exactly its entries, and names files that still exist', () => {
    expect(Object.keys(UNREDACTED_AT_SITE)).toEqual([
      'src/provisioning/unread-keys.ts',
      'src/deployment/deploy-engine/observed-capture.ts',
      'src/deployment/deploy-engine/observed-capture-expected.ts',
      'src/deployment/deploy-engine/observed-capture-unapplied.ts',
    ]);
    const callers = readFileSync(
      join(REPO_ROOT, 'src/deployment/deploy-engine/observed-capture.ts'),
      'utf-8'
    );
    expect(callers).toContain('await installExpectedBaseline(');
    const importers = walkTsFiles(join(REPO_ROOT, 'src')).filter((f) =>
      readFileSync(f, 'utf-8').includes('installExpectedBaseline')
    );
    expect(importers.map((f) => f.slice(REPO_ROOT.length + 1)).sort()).toEqual([
      'src/deployment/deploy-engine/observed-capture-expected.ts',
      'src/deployment/deploy-engine/observed-capture.ts',
    ]);
    const engine = readFileSync(join(REPO_ROOT, 'src/deployment/deploy-engine.ts'), 'utf-8');
    expect(engine).toContain('return withParentInfo.call(this, state);');
    expect(engine).toContain('return redactStateForPersist.call(this, state);');
    const persist = readFileSync(
      join(REPO_ROOT, 'src/deployment/deploy-engine/state-persist.ts'),
      'utf-8'
    );
    expect(persist).toContain('this.redactStateForPersist(state)');
    expect(persist).toContain('scrubResourceRecord');
  });
});
