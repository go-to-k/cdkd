/**
 * `cdkd drift`: what each UNCOMPARED reason may say about a resource, and
 * whether any of it was compared. Split out of `outcome.ts` (its 1000-line
 * cap, go-to-k/cdkd#7844 review), which re-exports the public names.
 */
import type { NotComparedCause } from './outcome.js';

/**
 * Every reason one resource can end a run UNCOMPARED, as a closed set.
 *
 * A superset of {@link NotComparedCause} by exactly the two variants that are
 * not compared for a reason unrelated to a dynamic reference: `unsupported`
 * (no provider implements `readCurrentState` for the type) and `skipped` (drift
 * is not conceptually applicable to the type -- `Custom::*`). The cause type has
 * no member for either because neither is a not-compared CAUSE in the report's
 * sense; they are their own outcome VARIANTS, rendered -- or not -- on their own
 * terms. `unsupported` gets its own `drift unknown` heading; `skipped` gets NO
 * per-resource line, deliberately (issue
 * [#323](https://github.com/go-to-k/cdkd/issues/323): `Custom::S3AutoDeleteObjects`
 * rides along in most CDK stacks, and a per-run line about it would be noise).
 * It surfaces only as a COUNT on the stack's summary line (go-to-k/cdkd#6696,
 * the #2154 `NOTHING was compared` parenthetical included) and in `--json`'s
 * `skipped[]`.
 *
 * WHY #323's SILENCE IS DELIBERATELY NOT HONOURED BY
 * {@link incompleteRemediationMessage}, since the next reader will otherwise
 * take that line for a regression of it: #323 is about the DETECTION report,
 * which is a per-resource listing, and there a `Custom::*` entry every run is
 * pure noise. The remediation line is not a listing -- it is a single sentence
 * saying why a command that was asked to CHANGE something changed nothing, and
 * a sentence of that kind has to account for the whole stack or it is back to
 * being quietly reassuring. So `skipped` is COUNTED there, and #323's substance
 * is preserved a different way: it is reported under a heading that makes no
 * uncertainty claim about it (see {@link UNCOMPARED_REASONS}), because "cdkd
 * never drift-checks this type" is a fact about cdkd, not a doubt about the
 * resource. Nothing about the detection report changes.
 */
export type UncomparedReason = NotComparedCause | 'unsupported' | 'skipped';

/**
 * Which of the two claims the line may make about a reason.
 *
 *   - `unknown` -- cdkd TRIED, or would have, and cannot say. Usually the user
 *     can act: grant the permission, respell the ARN, re-run past the throttle.
 *     `unsupported` is here too (go-to-k/cdkd#6696): the resource may well
 *     have drifted, and no provider could read it to say.
 *   - `byDesign` -- cdkd was never going to look. There is nothing to act on and
 *     nothing uncertain about it; the resource simply is not in the drift
 *     command's remit.
 */
export type UncomparedKind = 'unknown' | 'byDesign';

/**
 * What {@link incompleteRemediationMessage} says about each reason, and WHICH
 * CLAIM it is allowed to make about it.
 *
 * An exhaustive `Record`, for the same reason {@link notComparedReason} is one:
 * adding a cause must be a COMPILE ERROR here rather than falling into an
 * `else` that describes it as something it is not. The first cut of this
 * function had that `else`, and it was worse than a wrong default -- it
 * described any unknown cause as a dynamic-reference problem, while
 * {@link outcomeExitSignal} deliberately routes every NEW cause to the
 * incomplete side. The two together meant the next cause added would be
 * reported, at once, to the widest audience and under the wrong name. Carrying
 * `kind` in the SAME record rather than a second one beside it means a new
 * reason cannot be given a phrase while quietly inheriting a claim.
 *
 * `kind` exists because one blanket tail overclaimed. The line used to end
 * `..., so cdkd does not know whether they drifted`, which is true of a
 * throttled read and FALSE of a `Custom::*` resource -- for that one, issue
 * [#323](https://github.com/go-to-k/cdkd/issues/323)'s position is that drift is
 * not APPLICABLE, not that cdkd is uncertain. A stack with one throttle and five
 * `Custom::S3AutoDeleteObjects` would have claimed uncertainty about all six.
 *
 * The insertion ORDER is the order the phrases are emitted in, so the line is
 * deterministic without a second list to keep in sync: "not compared at all"
 * first (`unsupported` among them since go-to-k/cdkd#6696), then the partial
 * ones, then `skipped`, the one structural reason.
 *
 * The wording splits on "was ANY of it compared", which is the same split the
 * human report's `NOT fully compared` heading makes -- a `readFailed` resource
 * is not "partially" anything.
 */
export const UNCOMPARED_REASONS: Record<
  UncomparedReason,
  { kind: UncomparedKind; phrase: string }
> = {
  readFailed: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: the read or comparison failed',
  },
  // Beside `readFailed`, for the reason that one is `unknown`: nothing was read.
  readAborted: {
    kind: 'unknown',
    phrase:
      'not compared AT ALL: never read, because the reads before them in the same stack ' +
      'kept failing',
  },
  // Rendered in two places. The detection report's `NOT fully compared`
  // heading reads it (minus its `not compared AT ALL: ` lead) for every cause
  // that compared nothing. `incompleteRemediationMessage` would too, but under
  // `--accept` / `--revert` a record holding an unreadable entry is REFUSED
  // before any outcome exists (go-to-k/cdkd#3018), so that path never tallies
  // this cause.
  unreadableRecord: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: their state record is not readable as a resource',
  },
  // Beside `unreadableRecord`, for the same reason that one says nothing here.
  unreadableMap: {
    kind: 'unknown',
    phrase: "not compared AT ALL: the record's whole 'resources' map is not readable",
  },
  // `unknown`, beside `readFailed`, because NONE of the resource's properties
  // were compared — it is not "partially" anything (issue #2952).
  baselineRefused: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: a `cdkd import` run refused to capture their observed baseline',
  },
  // `unknown` since go-to-k/cdkd#6696: drift unknown IS uncertainty, and it
  // exits 2 like the other `unknown` reasons. Beside the other
  // "not compared AT ALL" reasons, so emit order keeps that group first.
  unsupported: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: their provider does not support drift detection yet',
  },
  refused: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: cdkd refused to resolve a dynamic reference their state records',
  },
  uncertifiedBaseline: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their recorded baseline holds the redaction mask where cdkd ' +
      'could not tell which live value a secret reference became',
  },
  captureMissed: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: the read right after cdkd wrote them failed, or the deploy ' +
      'failed before recording them, so they have no observed baseline and only their template properties were compared',
  },
  unresolvedToken: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state records a `{{resolve:...}}` spelling cdkd resolves ' +
      'for nobody, which no re-run can clear',
  },
  noEchoParameter: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state holds a NoEcho parameter value, or a custom ' +
      "resource's NoEcho attribute value, only as the redaction mask, which no re-run can clear",
  },
  maskedEcho: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: AWS echoes a secret into a property the template does not ' +
      'set, which their state holds only as the redaction mask, so no re-run can clear it',
  },
  derivedSecret: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state holds a value derived from a secret (an ' +
      'Fn::Split piece, an Fn::Base64 encoding) only as the redaction mask, which no re-run can clear',
  },
  skipped: {
    kind: 'byDesign',
    phrase: 'not compared AT ALL: cdkd does not drift-check the type',
  },
};

/**
 * Was ANY of the resource's properties compared?
 *
 * A THIRD exhaustive record beside {@link notComparedReason}'s and
 * {@link UNCOMPARED_REASONS}, and it exists because this question was answered
 * THREE times by a hand-written `readFailed` / `baselineRefused` cause list —
 * the summary parenthetical and the block heading, and `--json`'s
 * `referencesUnresolved`. Hand lists of one growing union are how a new cause
 * comes to be described as something it is not, which is exactly what those
 * sites' own comments say happened when `baselineRefused` was added.
 * go-to-k/cdkd#3018 added a further cause and every list was silently wrong
 * again, reporting an unreadable record as "only PARTIALLY compared" and as
 * `referencesUnresolved: true` — understating it in the reassuring direction,
 * the one failure mode the comments name. All three readers take this record.
 *
 * `false` means none of it was compared. It is a SEPARATE axis from
 * {@link UncomparedKind}, which asks whether cdkd is uncertain or simply does
 * not cover the type; a `skipped` resource is `byDesign` and also had nothing
 * compared, and collapsing the two would make one of the answers wrong.
 */
export const ANY_OF_IT_COMPARED: Record<NotComparedCause, boolean> = {
  refused: true,
  unresolvedToken: true,
  uncertifiedBaseline: true,
  noEchoParameter: true,
  maskedEcho: true,
  derivedSecret: true,
  captureMissed: true,
  readFailed: false,
  readAborted: false,
  baselineRefused: false,
  unreadableRecord: false,
  unreadableMap: false,
};

/**
 * The sentence lead each {@link UncomparedKind} group is reported under.
 *
 * Exhaustive for the same reason `UNCOMPARED_REASONS` is, and SEPARATE from it
 * because the lead is per GROUP while the phrase is per reason: writing the
 * claim into each phrase would put five copies of two sentences in the file,
 * and five copies is how two of them come to disagree.
 *
 * Insertion order is emit order, and `unknown` comes first deliberately: it is
 * the half the user can do something about.
 */
export const UNCOMPARED_KIND_LEADS: Record<UncomparedKind, string> = {
  unknown: 'cdkd does not know whether these drifted',
  byDesign: 'Not drift-checked by cdkd at all, which is a coverage limit rather than uncertainty',
};
