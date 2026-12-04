import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import ts from 'typescript-v6';
import { ENGINE_FAMILY, familyLocation, readEngineFamily } from '../_engine-family.js';

/**
 * Every writer of `imports` / `outputReads` in the engine must route
 * through `crossStackReadsForPartialSave`, unless it is the ONE success-path
 * save (issue [#2057](https://github.com/go-to-k/cdkd/issues/2057), fix-delta
 * review).
 *
 * WHY A SOURCE SCAN RATHER THAN A BEHAVIOURAL TEST. The rule is "only the
 * success path replaces; every other save unions", and the failure mode is not
 * a wrong value at one site — it is a site NOBODY LOOKED AT. That already
 * happened once: the helper's own doc claimed the union was "applied at ALL
 * FIVE non-success saves" while `persistStateAfterOutputFailure` wrote
 * `imports: [...this.recordedImports]` wholesale, having copied the success
 * path's shape onto a path that writes a rollback journal segment and
 * rethrows. A per-site behavioural test can only cover sites someone
 * enumerated, which is precisely the step that failed; and a prose count is
 * worse than none, because it is the sentence a reader uses to conclude the
 * rule is fully applied.
 *
 * So the enumeration is DERIVED here instead of asserted there. A new save
 * site — or an old one edited back to a wholesale write — fails this test
 * rather than escaping silently.
 *
 * The key names are the whole scan surface: a save site cannot persist these
 * records without spelling one of them as an object key.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// The whole engine (#4200, #4350): the class file and every `deploy-engine/*.ts`
// module, joined in file order. The save sites live in the split modules.
const SOURCE = 'the engine family';

/**
 * Comments carry example spellings (this rule's own doc does), so drop them.
 *
 * LINE comments are blanked BEFORE block comments are stripped, and the order
 * is load-bearing rather than incidental. A `//` comment naming a glob — and
 * this repo's comments name them constantly — contains the two characters that
 * OPEN a block comment: `src/provisioning/**` is `…/` followed by `**`. With
 * the block pass first, that glob swallowed everything up to the next `*\/`,
 * which for one instance in `deploy-engine.ts` was 235 lines including BOTH
 * success-path writes and two of the helper calls. The scan then reported ZERO
 * writers and a lower helper count — i.e. it failed CLOSED into "nothing to
 * see", which is exactly the silence this whole test exists to prevent.
 *
 * Blanking whole-line comments first removes the glob before it can be read as
 * a delimiter. A TRAILING `// …/**` after code is still a live hazard, and is
 * deliberately not handled: stripping to end-of-line needs string awareness
 * (`'https://…'` in real code) and regex-literal awareness (this file's own
 * `/\/\*[\s\S]*?\*\//`), and getting that wrong fails OPEN in a way the fence
 * below would not catch. The fence is what makes the residual visible.
 */
function stripComments(source: string): string {
  return source
    .split('\n')
    .map((line) => (line.trim().startsWith('//') ? '' : line))
    .join('\n')
    // Each block comment becomes as many newlines as it spanned, so a
    // reported line maps back to the real file.
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''));
}

/**
 * The success-path save, and ONLY it, replaces the records wholesale: every
 * resource op AND output resolution succeeded, so this run's records are the
 * complete truth and a stale snapshot entry should be dropped. Matched on the
 * exact spelling so an edit to it re-opens this test rather than sliding under
 * the allow-list.
 */
const SUCCESS_PATH_WRITES: readonly string[] = [
  // Order is not load-bearing: the assertion below compares sorted lists (see
  // ENTITLED_WRITES).
  //
  // `exportNames` (issue #2193) has THREE writers that are not a carry: the
  // in-memory placeholder for a stack with no record yet (first in the file
  // — it exports nothing, and that is KNOWN, so a first deploy that fails
  // before its outputs resolve persists `[]` rather than "not known"), and
  // the two RE-RESOLVING saves, because the no-change path re-resolves
  // outputs too: the no-change refresh and the success-path save. The
  // no-change refresh writes the set of the bag it persists, which since
  // issue #2771 is this pass's or the partial merge's (`exportNamesToPersist`),
  // and carries the previous set only when the whole previous bag is kept.
  // Every other save carries the previous set forward via
  // `exportNamesCarriedFrom` (fenced separately below).
  //
  // The family lists a directory's own files before its subdirectories'
  // (`_engine-family.ts`), so the no-change refresh, in
  // `deploy-flow/no-change.ts` (go-to-k/cdkd#5835), comes after `execute.ts`.
  'exportNames: [],',
  'exportNames: [...engine.outputsRun.resolvedExportNames],',
  '...(engine.recordedImports.length > 0 && { imports: [...engine.recordedImports] }),',
  'outputReads: [...engine.recordedOutputReads],',
  ': { exportNames: [...exportNamesToPersist] }),',
];

/**
 * The REDACTION writer (issue
 * [#3289](https://github.com/go-to-k/cdkd/issues/3289)). A second kind of
 * entitled site, and named here rather than hidden: `redactCrossStackReads`
 * rewrites the TEMPLATE-DERIVED names inside entries that already exist, so it
 * cannot erase a producer region the way a wholesale write can — it maps over
 * whatever list it was handed and changes `exportName` / `outputName` /
 * `outputReads[].sourceStack` only.
 *
 * It would have been ONE line to make these shorthand (`return { imports }`)
 * and disappear from this scan the way the partial-save helper does. That was
 * deliberately not done: the helper's invisibility is a blind spot this file
 * documents, and a second resident of it is a second thing nobody is watching.
 * Listing the spellings keeps an edit to the redaction re-opening this test.
 */
const REDACTION_WRITES: readonly string[] = [
  // Order is not load-bearing: the assertion below compares sorted lists (see
  // ENTITLED_WRITES).
  //
  // TWO, not four. A first cut also listed an empty-bag early return spelling
  // both fields verbatim; review measured that branch BEHAVIOURALLY DEAD (the
  // caller spreads `...state` first, so an absent key leaves the original in
  // place either way) and it was removed rather than allow-listed. A branch no
  // probe can red is worse than none: a case naming it passes through the
  // spread and reads as coverage.
  'imports: state.imports.map((entry) => ({',
  'outputReads: state.outputReads.map((entry) => ({',
];

/**
 * The partial-save helper's own returns use SHORTHAND (`{ imports }`), which
 * carries no `key:` and so is invisible to this scan by construction — the scan
 * is looking for a site that writes a VALUE into these fields, and the helper is
 * one of the two places entitled to produce that value (the other is the
 * redaction above).
 */

interface Writer {
  line: number;
  text: string;
}

/**
 * An object KEY named exactly `imports` / `outputReads` with a VALUE. The
 * leading class keeps `recordedImports:` / `recordedOutputReads:` (the resolver
 * context's own fields) out, and their capital letters would anyway.
 */
const WRITES_A_VALUE = /(^|[\s{(])(imports|outputReads|exportNames)\s*:/;

function scanWriters(source: string): Writer[] {
  const writers: Writer[] = [];
  stripComments(source)
    .split('\n')
    .forEach((raw, i) => {
      if (WRITES_A_VALUE.test(raw)) writers.push({ line: i + 1, text: raw.trim() });
    });
  return writers;
}

function collectWriters(): Writer[] {
  return scanWriters(readEngineFamily());
}

/**
 * Compared as a SORTED multiset, not positionally (#5835): the family is the
 * class file plus its split modules in NAME order, so the order the scan
 * reports writers in is an artifact of file names. The redaction moved to
 * `deploy-engine/state-persist.ts`, which sorts after the modules holding the
 * success-path writes; a positional compare would red on a file name rather
 * than on a writer. Sorting keeps every count: a missing, extra or edited
 * writer still fails.
 */
const ENTITLED_WRITES: readonly string[] = [...REDACTION_WRITES, ...SUCCESS_PATH_WRITES];

describe('every cross-stack-read writer in the engine is accounted for (#2057)', () => {
  it('finds ONLY the entitled writes — every other save spreads the helper', () => {
    const writers = collectWriters();
    const byText = (a: string, b: string): number =>
      a.slice(a.indexOf('  ')).localeCompare(b.slice(b.indexOf('  ')));
    expect(
      writers.map((w) => `${familyLocation(w.line)}  ${w.text}`).sort(byText),
      'these write imports/outputReads directly. Every save EXCEPT the success ' +
        'path must spread `crossStackReadsForPartialSave(currentState, ' +
        'engine.recordedImports, engine.recordedOutputReads)` instead — see that ' +
        "helper's doc for why a wholesale write erases a producer region the " +
        'previous record carried. The only other entitled writer is ' +
        '`redactCrossStackReads` (#3289), which rewrites names INSIDE existing ' +
        'entries and is listed in REDACTION_WRITES'
    ).toEqual(
      ENTITLED_WRITES.map(
        (text) => {
          const line = writers.find((w) => w.text === text)?.line;
          return `${line === undefined ? 'MISSING' : familyLocation(line)}  ${text}`;
        }
      ).sort(byText)
    );
  });

  it('every engine save goes through the persist choke point (#4200, #4350)', () => {
    // `withParentInfo` -> `redactStateForPersist` is the choke point
    // `observed-properties-redaction-population` relies on. The save sites
    // moved into the split modules, so the family is read, with a floor so an
    // emptied scan cannot pass.
    // Parsed, so a save reached through an alias (`const b = this.stateBackend;
    // b.saveState(...)`) is counted, and the STATE argument itself is checked
    // rather than any text inside the call.
    const calls: { where: string; stateArg: string | undefined }[] = [];
    for (const rel of ENGINE_FAMILY) {
      const sf = ts.createSourceFile(rel, readFileSync(`${REPO_ROOT}${rel}`, 'utf8'), ts.ScriptTarget.Latest, true);
      const walk = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'saveState'
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          calls.push({ where: `${rel}:${line}`, stateArg: node.arguments[2]?.getText(sf) });
        }
        // go-to-k/cdkd#7523: the failure paths' own-write retry saves its 4th argument.
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'retryStateSaveOverOwnWrite'
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          calls.push({ where: `${rel}:${line}`, stateArg: node.arguments[3]?.getText(sf) });
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }
    expect(calls.length, 'the engine save sites moved or vanished — re-derive').toBe(10);
    // `this.` in the class file, `engine.` in the split modules that take the
    // engine as their first parameter.
    for (const { where, stateArg } of calls) {
      expect(
        /^(this|engine)\.withParentInfo\(/.test(stateArg ?? ''),
        `${where} saves without withParentInfo`
      ).toBe(true);
    }
  });

  it('the scan actually SEES a wholesale write (positive control)', () => {
    // Without this the test above passes just as happily against a regex that
    // matches nothing, which is the same "nobody looked" failure it exists to
    // catch. Both real spellings the file has used are fed in.
    const flagged = scanWriters(
      [
        'const partialState: StackState = {',
        '  resources: newResources,',
        '  ...(currentState.imports && currentState.imports.length > 0 && {',
        '    imports: currentState.imports,',
        '  }),',
        '  ...(this.recordedOutputReads.length > 0 && {',
        '    outputReads: [...this.recordedOutputReads],',
        '  }),',
        '  // imports: this-is-a-comment-and-must-not-count,',
        '  recordedImports: this.recordedImports,',
        '  exportNames: currentState.exportNames,',
        '  resolvedExportNames: [],',
        '};',
      ].join('\n')
    ).map((w) => w.text);
    expect(flagged).toEqual([
      'imports: currentState.imports,',
      'outputReads: [...this.recordedOutputReads],',
      'exportNames: currentState.exportNames,',
    ]);
  });

  it('a GLOB in a line comment does not eat the rest of the file', () => {
    // The residual this scan nearly died of. `src/provisioning/**` inside a
    // `//` comment contains `/` + `*`, which OPENS a block comment — so with
    // the block pass running first it swallowed everything up to the next
    // `*` + `/`. In `deploy-engine.ts` that was 235 lines carrying BOTH
    // success-path writes and two helper calls, and the scan reported zero
    // writers: a FAIL-CLOSED silence, indistinguishable from a clean file to
    // every assertion except this one.
    //
    // Fed as a fixture rather than trusted to the real source, so the property
    // survives whoever next edits that comment out.
    const flagged = scanWriters(
      [
        '// every `withRetry` under `src/provisioning/**` threads the watch',
        'const partialState: StackState = {',
        '  imports: currentState.imports,',
        '};',
        // The CLOSING delimiter is what completes the swallow, and a fixture
        // without one proves nothing: the block regex needs a `*` + `/` to
        // match at all, so a glob with nothing after it is inert and the
        // fixture passes under BOTH strip orders. Every real file has a later
        // doc comment; this stands in for it.
        '/** a later doc comment, as every real file has */',
      ].join('\n')
    ).map((w) => w.text);
    expect(
      flagged,
      'a glob in a line comment swallowed the code after it — strip line ' +
        'comments BEFORE block comments'
    ).toEqual(['imports: currentState.imports,']);
  });

  it('finds the success-path write exactly once, so the allow-list cannot cover a second one', () => {
    const writers = collectWriters();
    for (const allowed of SUCCESS_PATH_WRITES) {
      expect(
        writers.filter((w) => w.text === allowed).length,
        `${allowed} appears more than once — a second wholesale writer would be waved through by the allow-list`
      ).toBe(1);
    }
  });

  it('every save that carries `outputs: currentState.outputs` forward carries its export set with it (#2193)', () => {
    // The bag and its set travel together, or a partial save turns a
    // known-exports record back into a "not known" one (or, worse, a hand
    // written `exportNames: []` denies every consumer of a pre-v9 producer).
    // Derived the same way as the writers above: every carried bag in the
    // file must be followed, on the very next line, by the carry helper.
    const lines = stripComments(readEngineFamily()).split('\n');
    const carriedBags = lines
      .map((raw, i) => ({ line: i + 1, text: raw.trim(), next: (lines[i + 1] ?? '').trim() }))
      // go-to-k/cdkd#7292: the post-rollback saves carry the same bag with a
      // rollback's moved revisions substituted (`rollbackOutputs`).
      .filter((l) =>
        ['outputs: currentState.outputs,', 'outputs: rollbackOutputs(currentState),'].includes(l.text)
      );
    expect(carriedBags.length, 'the carried-bag save sites moved — re-derive').toBe(5);
    for (const bag of carriedBags) {
      expect(
        bag.next,
        `${familyLocation(bag.line)} carries the bag without its export set`
      ).toBe('...exportNamesCarriedFrom(currentState),');
    }
  });

  it('counts the union call sites, so a deleted spread reds this test', () => {
    const source = stripComments(readEngineFamily());
    const calls = source.match(/crossStackReadsForPartialSave\(/g) ?? [];
    // 1 declaration + 6 non-success saves + 1 rollback-executor context.
    expect(
      calls.length,
      'the helper call count changed — if a save site was added or removed, update this number AND the count in the helper doc'
    ).toBe(8);
  });
});
