import { describe, it, expectTypeOf } from 'vite-plus/test';
import { matchOutcome, type DriftOutcome } from '../../../src/cli/commands/drift.js';

/**
 * Issue [#2135](https://github.com/go-to-k/cdkd/issues/2135): the EXHAUSTIVENESS
 * fence, and the one guarantee in that change a runtime test cannot hold.
 *
 * The headline claim is not that today's consumers are correct -- the runtime
 * suite covers that -- but that the NEXT consumer cannot report a resource cdkd
 * never compared as a clean one, because omitting the case does not compile.
 * That claim rests on two things no behaviour depends on, so both are invisible
 * to every runtime probe:
 *
 *   1. `matchOutcome`'s handler record is a TOTAL mapped type over
 *      `DriftOutcome['kind']`. Relaxing it to a `Partial` would un-fence all
 *      eight call sites in `drift.ts` while changing nothing a test can execute.
 *   2. The `clean` variant carries NO completeness marker. Adding one back --
 *      the pre-#2135 `referencesUnresolved` rider -- would let a consumer spell
 *      an uncompared resource as `clean` again, which is exactly the shape the
 *      issue exists to remove.
 *
 * The `kind` union is pinned as well, so a sixth variant lands here first: this
 * file is where the note lives that says every `matchOutcome` call site in
 * `drift.ts` must then name it.
 */
describe('DriftOutcome exhaustiveness (issue #2135)', () => {
  it('pins the variants, so a new one is a deliberate edit rather than a default', () => {
    expectTypeOf<DriftOutcome['kind']>().toEqualTypeOf<
      'drifted' | 'clean' | 'notCompared' | 'unsupported' | 'skipped' | 'deleted'
    >();
  });

  it('refuses a handler record that omits a variant', () => {
    // @ts-expect-error — `notCompared` is missing. THE fence: this is what a
    // consumer written without thinking about an uncompared resource looks
    // like, and under the pre-#2135 `clean` + boolean shape it compiled and
    // reported that resource as clean.
    const partial: Parameters<typeof matchOutcome<string>>[1] = {
      drifted: () => 'drifted',
      clean: () => 'clean',
      unsupported: () => 'unsupported',
      skipped: () => 'skipped',
      deleted: () => 'deleted',
    };
    void partial;
  });

  it('accepts a handler record that names every variant', () => {
    const total: Parameters<typeof matchOutcome<string>>[1] = {
      drifted: () => 'drifted',
      clean: () => 'clean',
      notCompared: () => 'notCompared',
      unsupported: () => 'unsupported',
      skipped: () => 'skipped',
      deleted: () => 'deleted',
    };
    void total;
  });

  it('hands each handler its OWN variant, not the bare union', () => {
    // The half that makes the fence useful rather than merely noisy: the
    // `notCompared` handler can read `notComparedCause` without narrowing, and
    // the `clean` one cannot read it at all (asserted below).
    matchOutcome<void>({ kind: 'clean', logicalId: 'X', resourceType: 'AWS::SQS::Queue' }, {
      drifted: (d) => expectTypeOf(d.changes).toExtend<unknown[]>(),
      clean: (c) => expectTypeOf(c.logicalId).toEqualTypeOf<string>(),
      // Issues #2151 / #1945 added `readFailed`; issue #2952 added
      // `baselineRefused`; go-to-k/cdkd#3018 added `unreadableRecord`;
      // go-to-k/cdkd#3595 added `uncertifiedBaseline` (exit 2);
      // go-to-k/cdkd#4043 added `noEchoParameter` (no exit);
      // go-to-k/cdkd#7158 added `maskedEcho` (no exit); go-to-k/cdkd#7844
      // added `derivedSecret` (no exit); go-to-k/cdkd#8569 added
      // `captureMissed` (exit 2). Kept as
      // an EXACT union rather than widened to `string`: this line failing on a
      // cause addition is the fence working -- `outcomeExitSignal`,
      // `notComparedReason`, `UNCOMPARED_REASONS` and `ANY_OF_IT_COMPARED` all
      // have to be revisited when one arrives, and a `string` here would let a
      // new cause reach the exit code without anyone reading any of them. It
      // did its job twice: for `baselineRefused`, whose exit class became a
      // decision rather than a default, and for `unreadableRecord`, which
      // arrived while TWO hand-written `cause === 'readFailed' || cause ===
      // 'baselineRefused'` lists still decided the human report's wording --
      // `ANY_OF_IT_COMPARED` replaced them for that reason.
      notCompared: (n) =>
        expectTypeOf(n.notComparedCause).toEqualTypeOf<
          | 'refused'
          | 'unresolvedToken'
          | 'readFailed'
          | 'readAborted'
          | 'baselineRefused'
          | 'unreadableRecord'
          | 'unreadableMap'
          | 'uncertifiedBaseline'
          | 'noEchoParameter'
          | 'maskedEcho'
          | 'derivedSecret'
          | 'captureMissed'
        >(),
      unsupported: () => {},
      skipped: () => {},
      deleted: (del) => expectTypeOf(del.logicalId).toEqualTypeOf<string>(),
    });
  });

  it('rejects a `clean` outcome carrying a completeness marker', () => {
    // The pre-#2135 rider. A `clean` that can say "actually I was not compared"
    // is the ambiguity this refactor removed; re-adding it must be a compile
    // error, not a review catch. (The directive sits on the PROPERTY because
    // that is where an excess-property error is reported.)
    const flaggedClean: DriftOutcome = {
      kind: 'clean',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      // @ts-expect-error — `clean` carries no completeness marker.
      notComparedCause: 'refused',
    };
    void flaggedClean;
  });

  it('requires a cause on `notCompared` — the reason IS the exit code', () => {
    // @ts-expect-error — without it the exit decision cannot tell a refusal
    // (exit 2) from a surviving `{{resolve:ssm-secure:...}}` token (exit 0),
    // and the narrowing #2108 fought for collapses.
    const causeless: DriftOutcome = {
      kind: 'notCompared',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
    };
    void causeless;
  });

  it('requires `drifted` to STATE its completeness, even when complete', () => {
    // @ts-expect-error — required rather than optional: a drifted resource
    // whose secret-bearing properties were skipped reports real changes that
    // are not the whole comparison, so the construction site must say which.
    const silentDrift: DriftOutcome = {
      kind: 'drifted',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      changes: [],
      awsProperties: {},
      secrets: new Map(),
      maskedPaths: new Set(),
      // Present, so `notComparedCause` is the ONLY missing member and the
      // directive above fails for the reason it names (issue #3595).
      uncertifiedPaths: [],
      secretsIncomplete: false,
    };
    void silentDrift;
  });

  it('requires `drifted` to STATE whether its secrets map is complete', () => {
    // Issue #3595: the revert plan withholds live-derived key lists on this
    // fact, so a construction site that forgot it must not compile.
    // @ts-expect-error — `secretsIncomplete` is required.
    const unstated: DriftOutcome = {
      kind: 'drifted',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      changes: [],
      awsProperties: {},
      secrets: new Map(),
      maskedPaths: new Set(),
      uncertifiedPaths: [],
      notComparedCause: undefined,
    };
    void unstated;
  });
});
