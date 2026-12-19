import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

/**
 * Issue [#2828](https://github.com/go-to-k/cdkd/issues/2828) was the SECOND
 * instance of one class, after issue
 * [#1926](https://github.com/go-to-k/cdkd/issues/1926): a live-AWS readback
 * assigned onto `ResourceState.observedProperties` without passing through
 * `redactSecretsForState`, so a resource deployed from a
 * `{{resolve:secretsmanager:...}}` reference persisted its DECRYPTED value into
 * `state.json` (the GHSA-p5qg-v9gv-hc7w disclosure direction).
 *
 * WHY A SWEEP MISSED IT, which is what this file exists to make impossible a
 * third time. The #1926 sweep was framed as "every WRITER passes a position
 * source" and was executed by finding CALLERS of `secret-redaction.ts`.
 * `src/cli/commands/import.ts` already had one — `resolveImportedProperties`
 * redacts the sibling `properties` bag — so the file read as covered while its
 * SECOND writer, `captureObservedForImportedResources`, leaked. A
 * module-caller sweep cannot see a second writer inside a file that already
 * calls the module; only enumerating the WRITE SITES of the field can.
 *
 * So this file enumerates them. Two assertions, and they fail on different
 * regressions:
 *
 *  1. POPULATION — every site is listed below with a reason, in both
 *     directions, plus a literal total. A NEW write site anywhere in `src/`
 *     reds this with a diff naming the file, whatever its RHS.
 *  2. SHAPE — every ASSIGNMENT-form site (`<expr>.observedProperties = ...`)
 *     must have `redactForState(` (or the family-internal `redactAtProvenance(` /
 *     `redactSecretsForState(`) as its RHS, unless it is
 *     in {@link UNREDACTED_AT_SITE} with a reason. This is the one that would
 *     have caught #2828 on the day it was written.
 *
 * WHAT THIS DOES NOT PROVE: that a listed site redacts CORRECTLY — the right
 * secrets map, the right position source, the right `PathSourceRules`. Those
 * are per-site questions fenced by each site's own suite
 * (`tests/unit/cli/import.test.ts`'s `observedProperties redaction` block,
 * `tests/unit/cli/state-refresh-observed.test.ts`, the deploy engine's persist
 * tests). This file only fences the POPULATION and the call SHAPE — the same
 * split `tests/unit/cli/readline-prompt-population.test.ts` makes, which is
 * the fence this one is modelled on.
 *
 * CALIBRATION, measured 2026-09-09 against the PRE-FIX tree
 * (`git show origin/main:<path>` at `93592cf1`) with the regex below: **11
 * sites across 7 files**, identical to the post-fix count — the fix changed a
 * site's RHS, it did not add or remove one. Of the four ASSIGNMENT-form sites
 * there, exactly TWO had a bare RHS: `src/cli/commands/import.ts` (the defect)
 * and `src/deployment/deploy-engine.ts` (the legitimate allow-list entry). So
 * assertion 2 with the allow-list as written goes RED on the pre-fix tree
 * naming `src/cli/commands/import.ts` and nothing else, which is the
 * calibration a scanner fence owes before it is trusted.
 *
 * The pattern is a NEEDLE with a COMMENT-LINE exclusion rather than a comment
 * STRIPPER — a stripper being the fragile part of every scanner fence this
 * repo has written. It refuses a line whose first non-blank characters are `*`
 * or `//`, which is what keeps the ~120 prose mentions of the field across
 * `src/provisioning/providers/**` from counting as sites.
 *
 * KNOWN HOLES, stated rather than overstated, because a fence whose comment
 * overstates its coverage is worse than a narrower honest one:
 *
 *  - A write through a computed key (`record['observed' + 'Properties'] = x`),
 *    a spread that carries the field from another bag
 *    (`{ ...someBagHoldingIt }`), or the shorthand `{ ...rec, observedProperties }`
 *    puts no occurrence of the identifier in a value-carrying position at the
 *    write site and is invisible here. Closing that needs an AST fence that
 *    follows the binding, which this deliberately is not. The logical
 *    assignments (`??=` / `||=` / `&&=`) WERE in this list and are not any
 *    more — a review probe found them evading both regexes, and both now
 *    accept them.
 *  - `ResourceState.attributes` is OUT OF SCOPE, and the reason is a decision
 *    rather than an absence of risk. It is the other bag the import path
 *    persists from a live AWS read (`provider.import()`) and it passes through
 *    no redactor there. Across the `import()` implementations under
 *    `src/provisioning/providers/**` the returned keys are ARNs, ids, names,
 *    endpoints, timestamps and states — `IAMAccessKeyProvider.import` returns
 *    `{Id}` only, never the secret. TWO exceptions, both found by a reviewer
 *    re-deriving an earlier revision of this bullet that claimed the
 *    enumeration was clean, and both left in scope for the follow-up rather
 *    than waved at: `src/provisioning/cloud-control-provider.ts` — which this
 *    glob does not even cover — returns the WHOLE parsed Cloud Control
 *    `ResourceModel` as `attributes`, uncurated, and `cdkd import` reaches it
 *    for any Cloud-Control-routed type; and `AppSyncProvider.import` returns
 *    `{ApiKey, Arn}` for `AWS::AppSync::ApiKey`, which IS a credential, though
 *    a bounded one — it is split out of a physical id state persists anyway.
 *    Fencing this bag means calibrating a second population with its own
 *    allow-list over a wider glob, and neither mechanism `redactSecretsForState`
 *    offers applies directly (no secrets map and no template counterpart to
 *    position against on this path). Tracked as its own issue,
 *    [#2847](https://github.com/go-to-k/cdkd/issues/2847).
 *  - The SHAPE assertion reads one LINE. A site spelled
 *    `record.observedProperties =` with the call on the next line would read as
 *    bare — the safe direction (a false RED naming the file), and no such
 *    spelling exists today.
 *  - A `:`-form site is not shape-checked at all, only counted, because the
 *    object-literal writers in `drift.ts` build their bag in a named variable
 *    on an earlier line. Those two are covered by `drift.ts`'s own suite; what
 *    this file guarantees for them is that a THIRD one cannot appear unlisted.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

/**
 * An occurrence of `observedProperties` in a value-carrying position on a
 * non-comment line: either an ASSIGNMENT (`= `, never `==`) or an
 * object-literal / destructuring KEY (`: `).
 *
 * The optional-property declarations in `src/types/state.ts`
 * (`observedProperties?: Record<...>`) are excluded by `[ \t]*` alone, which
 * refuses the `?` between the name and the colon. An earlier revision also
 * carried a `(?<!\?)` lookbehind and this comment credited it with that
 * exclusion; a reviewer measured it inert — the lookbehind inspects the
 * character before the WHITESPACE RUN, which is always the `s` of
 * `observedProperties` — and removing it left the population at an identical
 * 11 across 7 files. Removed rather than kept, because a construct that
 * appears to do the excluding is what stops the next reader from checking
 * whether anything actually does.
 *
 * The lookbehind is `(?<![\w$])` rather than `(?<![\w.$])`: a member access
 * (`resource.observedProperties`) is exactly the shape being hunted, so the
 * dot must be ALLOWED, while `foo.myObservedProperties` stays blocked by the
 * word character before it.
 *
 * `m` (not `s`) so `.` cannot cross lines and `^` means line-start; at most
 * one match per line, which is the granularity the counts below assume.
 *
 * The separators are `[ \t]*`, NOT `\s*`, and that was a measured correction
 * rather than a style choice: `\s` matches a NEWLINE, so the first draft read
 * `drift.ts`'s wrapped ternary
 * (`? existing.observedProperties` / `: existing.properties` on two lines) as
 * a key. Re-measured on `93592cf1` and on HEAD after a reviewer refuted the
 * first number written here: the `\s*` draft yields **12** sites (`drift.ts`
 * 4), the corrected pattern **11**. The wrong figure sat in this paragraph for
 * one round, which is the argument for re-deriving a number rather than
 * recalling it.
 */
const OBSERVED_WRITE_SOURCE = String.raw`^(?![ \t]*(?:\*|\/\/)).*?(?<![\w$])observedProperties(?:[ \t]*(?:\?\?|\|\||&&)?=(?!=)|[ \t]*:)`;
const OBSERVED_WRITE_LINE = new RegExp(OBSERVED_WRITE_SOURCE);
const OBSERVED_WRITE_ALL = new RegExp(OBSERVED_WRITE_SOURCE, 'gm');

/**
 * The ASSIGNMENT half of the population — the subset assertion 2 shape-checks.
 * The logical-assignment alternatives (`??=` / `||=` / `&&=`) are here for the
 * same reason they are in the pattern above: a review probe showed
 * `resource.observedProperties ??= observed;` matched NEITHER regex, so it was
 * invisible to both assertions — a new writer in the spelling a future
 * contributor is most likely to reach for.
 */
const OBSERVED_ASSIGNMENT = /(?<![\w$])observedProperties[ \t]*(?:\?\?|\|\||&&)?=(?!=)/;

/** `path -> { sites, why }`. The COUNT is part of the contract, not just the file. */
const EXPECTED: Readonly<Record<string, { readonly sites: number; readonly why: string }>> = {
  'src/cli/commands/import/observed-capture.ts': {
    sites: 1,
    why:
      "`captureObservedForImportedResources` — the issue #2828 site. Serves BOTH " +
      'import call sites (the root walk and the recursive ' +
      '`--migrate-from-cloudformation` child walk). The read passes ' +
      '`baselineHoldingExpected` (go-to-k/cdkd#8654 / #8661) before the redaction at the site.',
  },
  'src/deployment/deploy-engine/observed-capture-expected.ts': {
    sites: 1,
    why:
      '`installExpectedBaseline` (go-to-k/cdkd#8661) — the deploy-start refresh of a record ' +
      'with no baseline, split out of `drainObservedCaptures`; see UNREDACTED_AT_SITE below.',
  },
  'src/cli/commands/state/refresh-observed-stack.ts': {
    sites: 1,
    why: '`cdkd state refresh-observed` — the issue #1926 site, the first of this class.',
  },
  'src/deployment/secret-redaction/off-template-echo.ts': {
    sites: 1,
    why:
      '`withOffTemplateEchoesMasked` (go-to-k/cdkd#7158) — writes back the bag it was handed, ' +
      'already redacted by its caller, with more leaves masked: it adds no leaf, only removes ' +
      'secrets echoed under keys the template lacks.',
  },
  'src/deployment/secret-redaction/stored-reference-positions.ts': {
    sites: 1,
    why:
      '`withStoredReferencePositionsMasked` (go-to-k/cdkd#7167) — writes back an orphan or ' +
      'superseded record\'s own stored bag with each leaf at a position its `properties` hold a ' +
      'secret reference at put back on that reference text or masked: it adds no other value.',
  },
  'src/deployment/secret-redaction/redact-state/scrub-record.ts': {
    sites: 1,
    why:
      '`scrubResourceRecord` — the redactor itself, shared by the deploy persist ' +
      'choke point and `cdkd scrub`. Redacts by construction.',
  },
  'src/deployment/deploy-engine/observed-capture.ts': {
    sites: 4,
    why:
      '`drainObservedCaptures`, a method of the engine\'s `ObservedCapture` collaborator ' +
      '— the one ASSIGNMENT site that legitimately does NOT redact at the call ' +
      'site; see UNREDACTED_AT_SITE below — plus a `:`-form WRITE in ' +
      '`pruneMembersSiblingsStoppedWriting` (go-to-k/cdkd#6343), which drops IAM list ' +
      'members from a bag already on the record and so adds no leaf, and its twin ' +
      'for security-group rules (go-to-k/cdkd#6420), which likewise only drops rules, ' +
      'and its table-driven twin (go-to-k/cdkd#6610), which drops or empties a member list; ' +
      "the record persists through the same engine choke point.",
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
  'src/provisioning/providers/elbv2/oidc-secret.ts': {
    sites: 1,
    why:
      'A `:`-form WRITE in `withoutRecordedOidcSecrets` (go-to-k/cdkd#8399): the record\'s ' +
      'own `observedProperties` with one member (an OIDC `ClientSecret` an older capture ' +
      'kept) taken OUT of its actions. Removal only, so it adds no leaf to redact.',
  },
  'src/cli/commands/drift/accept.ts': {
    sites: 1,
    why:
      "A `:`-form WRITE — `--accept`'s new baseline (redacted into " +
      '`redactedBaseline` one statement earlier).',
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
  'src/deployment/rollback-executor/replay-observed-refresh.ts': {
    sites: 3,
    why:
      '`withRefreshedObservedBaseline` (go-to-k/cdkd#6526), two `:`-form sites: the ' +
      "rollback revert's readback handed to `scrubResourceRecord` as its input, and " +
      'the record taking the bag that call returned. Nothing reaches the record ' +
      'unscrubbed; the redaction is `tests/unit/deployment/' +
      "rollback-revert-observed-refresh-6526.test.ts`'s to pin. The third is NOT a " +
      'write: `withoutReplacedBaseline` (go-to-k/cdkd#8255) STRIPS the old ' +
      "resource's bag off a record a replacing revert left unread.",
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
  'src/provisioning/stateful-types.ts': {
    sites: 3,
    why:
      'NOT writes: three PARAMETER declarations on the stateful-recreate predicates, ' +
      'which read the bag and never build one. They match because a parameter is ' +
      'spelled `name: Type` like an object-literal key.',
  },
};

/**
 * The ASSIGNMENT-form sites permitted to have a bare RHS, each with the reason
 * the redaction happens elsewhere. Keeping this to ONE entry is the point: an
 * addition here is the exact edit that would reopen #2828, and it should be
 * hard to make without noticing.
 */
const UNREDACTED_AT_SITE: Readonly<Record<string, string>> = {
  // A method of `ObservedCapture`, the engine's observed-capture collaborator;
  // the choke point it relies on is the engine's, asserted below.
  'src/deployment/deploy-engine/observed-capture.ts':
    'The deploy path redacts at its single persist CHOKE POINT — every ' +
    '`stateBackend.saveState` in the engine goes through `withParentInfo` -> ' +
    '`redactStateForPersist` -> `scrubResourceRecord`, which covers `properties` / ' +
    '`attributes` / `observedProperties` uniformly across create / update / ' +
    'replacement / rollback / observed-capture. Redacting again here would be ' +
    'redundant, and — unlike import, which has no such choke point — the engine ' +
    'cannot persist an unredacted record at all.',
  // go-to-k/cdkd#8661: the drain's refresh install, under the same choke point.
  'src/deployment/deploy-engine/observed-capture-expected.ts':
    'Called only from `drainObservedCaptures`, so the same engine persist choke point ' +
    'redacts it.',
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

/** Every assignment-form site as `path:line -> the line's text`. */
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

    // `toEqual` in BOTH directions on purpose: an unlisted site is a writer
    // nobody has audited, and a listed site that vanished means this table
    // documents something that no longer exists.
    expect(actual).toEqual(expectedCounts);
  });

  it('holds LITERAL totals, so the table shrinking is visible on its own', () => {
    // Literals rather than sums over `EXPECTED`: a floor computed from the pool
    // it guards moves with the pool, so deleting rows would keep a derived
    // comparison green. 11 across 7 files was the 2026-09-09 measurement in the
    // header; go-to-k/cdkd#2943 added one READ in `scrub.ts` — the orphan
    // record's `observedProperties` reaching the needle-learning resolve — for
    // 12 across 8; go-to-k/cdkd#4043 added the NoEcho mask over the scrubbed
    // record, for 13 across 9; its Phase C added scrub's twin of it, for 14.
    // Splitting `drift.ts` into `drift/*.ts` moved its 3 into two files: 14
    // across 10. Splitting `scrub.ts` into `scrub/*.ts` moved its 2 into two
    // files: 14 across 11. go-to-k/cdkd#6274's SSM name heal added one: 15
    // across 12. go-to-k/cdkd#6303 added scrub's template-literal
    // keep over the redacted observed bag: 16 across 13. go-to-k/cdkd#6343's
    // sibling-member prune in `observed-capture.ts` added one: 17 across 13.
    // go-to-k/cdkd#6420's security-group twin of it added one: 18 across 13.
    // go-to-k/cdkd#6526's rollback baseline refresh added two: 20 across 14.
    // go-to-k/cdkd#6610's table-driven sibling prune added one: 21 across 14.
    // go-to-k/cdkd#6958's failed-op re-create strip added one: 22 across 15.
    // go-to-k/cdkd#7158's off-template echo mask added one: 23 across 16.
    // go-to-k/cdkd#7154's observed twin positioning added one: 24 across 17.
    // go-to-k/cdkd#7167's stored reference put-back added one: 25 across 18.
    // go-to-k/cdkd#7292's revision-reader copy of a stored bag added one: 27 across 20.
    // go-to-k/cdkd#7538's observed-key drop after a detach added one: 28 across 21.
    // go-to-k/cdkd#8399's recorded OIDC secret strip added one: 32 across 22.
    // go-to-k/cdkd#8464's kept-removal snapshot put-back added one: 33 across 23.
    // go-to-k/cdkd#8493's read-model key read (not a write) added one: 34 across 24.
    // go-to-k/cdkd#8654's migrated-row baseline with deployed leaves added one: 35 across 24.
    // go-to-k/cdkd#8661 folded it back into the import's one site and moved the
    // deploy-start refresh install into its own module: 35 across 25.
    const actual = scanPopulation();
    expect(Object.values(actual).reduce((a, b) => a + b, 0)).toBe(35);
    expect(Object.keys(EXPECTED)).toHaveLength(25);
  });

  it('every ASSIGNMENT-form site redacts at the call site, or is allow-listed', () => {
    const assignments = scanAssignments();

    // INERTNESS floor first, then the per-site loop, then the exact count.
    // The order is deliberate and was a review finding: with the exact `toBe(4)`
    // ahead of the loop, a contributor adding a new BARE writer — the very
    // class this fence exists to catch — got `expected 5 to be 4` instead of
    // the message naming their file and telling them what to do. A bare
    // non-zero floor still catches a scan that stopped matching, which is all
    // the pre-loop position needs to do.
    expect(assignments.length, 'the assignment scan found nothing — it is inert').toBeGreaterThan(
      0
    );

    for (const { path, line, text } of assignments) {
      if (path in UNREDACTED_AT_SITE) continue;
      expect(
        /observedProperties[ \t]*(?:\?\?|\|\||&&)?=[ \t]*(?:redactSecretsForState|redactForState|redactAtProvenance)\(/.test(text),
        `${path}:${line} assigns observedProperties without redactForState — ` +
          'this is the issue #2828 / #1926 class. Redact at the site, or add an ' +
          'UNREDACTED_AT_SITE entry naming where the redaction actually happens.'
      ).toBe(true);
    }

    // The exact count LAST, as a literal: it still pins the population, but a
    // new bare writer now reports itself through the loop above rather than
    // through an arithmetic mismatch here.
    expect(assignments.length).toBe(5);
  });

  it('the allow-list stays at exactly its entries, and names files that still exist', () => {
    // The allow-list is the fence's own escape hatch, so it gets a cap. Growing
    // it is the edit that reopens the class, and a cap makes that edit red here
    // rather than silent. go-to-k/cdkd#8661's entry is the drain's own install,
    // moved to a module of its own: called only from `drainObservedCaptures`.
    expect(Object.keys(UNREDACTED_AT_SITE)).toEqual([
      'src/deployment/deploy-engine/observed-capture.ts',
      'src/deployment/deploy-engine/observed-capture-expected.ts',
    ]);
    const callers = readFileSync(
      join(REPO_ROOT, 'src/deployment/deploy-engine/observed-capture.ts'),
      'utf-8'
    );
    expect(callers).toContain('await installExpectedBaseline(');
    // ...and nothing else calls it, so the choke point covers every install.
    const importers = walkTsFiles(join(REPO_ROOT, 'src')).filter((f) =>
      readFileSync(f, 'utf-8').includes('installExpectedBaseline')
    );
    expect(importers.map((f) => f.slice(REPO_ROOT.length + 1)).sort()).toEqual([
      'src/deployment/deploy-engine/observed-capture-expected.ts',
      'src/deployment/deploy-engine/observed-capture.ts',
    ]);
    // ...and the reason it gives must still be TRUE: the engine's persist choke
    // point is what makes the bare assignment safe, so assert the choke point
    // is still wired rather than trusting the paragraph.
    // The host's `withParentInfo` / `redactStateForPersist` delegate to their
    // bodies in `deploy-engine/state-persist.ts` (go-to-k/cdkd#5835): each hop
    // of the choke point is asserted in the file that holds it.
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
