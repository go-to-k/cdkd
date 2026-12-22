import { collectSkippedOutputs } from '../../../analyzer/skipped-outputs.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { maskCreateOnlyCredentialOutputs } from '../../secret-redaction/create-only-credential-copies.js';
import type { ResourceState } from '../../../types/state.js';
import { DeployEngine, EMPTY_SECRETS } from '../../deploy-engine.js';
import { EXPORT_NAME_SCOPE, handleOutputResolutionFailure } from './failure.js';
import type { OutputsDeps, OutputsRunState } from './run-state.js';
import {
  carriedExportAliasExposure,
  collectPublishedOutputNames,
  exportAliasCollisionWarning,
  exportNameNoEchoParameters,
  exportNameSecretExposure,
  isExportAliasCollision,
  isNoEchoOnlyExposure,
  isOutputSuppressedByCondition,
  noEchoParameterExportNameWarning,
  noEchoParameterValueSeed,
  secretBearingExportNameWarning,
} from '../../outputs-export-alias.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { mirrorInheritedParameterReads } from '../../intrinsic-resolver/parameter-secrets.js';
import {
  carriesInheritedRedaction,
  inheritNestedStackParameterAssociations,
  markSameGenerationBag,
  openRecordingScope,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import { safeMsg } from '../../../utils/display-safe.js';

/** See `deploy-engine.ts`: an inline type-only alias, for the `vi.mock` reason stated there. */
type RedactedAttributeRead = import('../../intrinsic-function-resolver.js').RedactedAttributeRead;

/**
 * Resolve stack outputs from template and resource attributes.
 *
 * Uses `IntrinsicFunctionResolver` for full CloudFormation intrinsic function
 * support, and runs in THREE passes — every value, then every export name,
 * then every alias decision — so an alias decision sees the complete set of
 * secrets this pass resolved rather than whatever the declaration order
 * happened to have recorded by then (issue #1919; the name/decision split is
 * go-to-k/cdkd#4043).
 */
export async function resolveOutputs(
  run: OutputsRunState,
  deps: OutputsDeps,
  template: CloudFormationTemplate,
  resources: Record<string, ResourceState>,
  stackName: string,
  /**
   * The pre-resolution snapshot the skipped-outputs digests are taken from
   * (issue #2740) — `doDeploy` deep-copies it before parameter binding,
   * condition evaluation and every resolution, so that no resolution can be
   * visible to the digest however those steps are implemented (the
   * invariant, and why it does not rest on any one resolver's in-place
   * behaviour, is in `src/analyzer/skipped-outputs.ts`). Never `template`
   * itself: by the time this method runs that object is the one every step
   * above was free to rewrite.
   */
  digestSource: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>
): Promise<Record<string, unknown>> {
  // Reset per PASS, BEFORE the early return: a template with no Outputs
  // exports nothing, and that is a known `[]`, not a stale set from a prior
  // pass of the same deploy (the per-deploy `OutputsRunState` replacement
  // covers only the deploy's first pass). `skippedOutputs` is NOT reset here: `deploy()` clears it with the other
  // per-run bags, which covers this early return and every path that never
  // reaches this method. A second reset here would MASK that one — either
  // could then be deleted with no test going red — so there is exactly one.
  run.resolvedExportNames = [];
  run.carriedExportAliasRefusal = undefined;
  if (!template.Outputs) {
    // go-to-k/cdkd#4043 Phase C: a nested child's journal snapshot re-runs
    // the verdict over the PREVIOUS record's export names, which today's
    // template may no longer declare: the seed of every `NoEcho` value alone.
    run.carriedExportAliasRefusal = seedOnlyAliasRefusal(
      noEchoParameterValueSeed(
        template.Parameters,
        parameterValues,
        deps.options.inheritedSecrets,
        deps.options.parameters
      )
    );
    return {};
  }

  // `Object.create(null)`, not `{}` (the issue #1943 class, and the twin of
  // `resolveTemplateOutputs`' own bag): a template may declare an Output
  // named `__proto__`, and on a plain object the failure handler's
  // `outputs[outputKey] = undefined` would hit the prototype SETTER — the
  // key would be swallowed, so `collectSkippedOutputs` could never record
  // it while `canonicalJson` goes to real trouble for exactly that name.
  const outputs: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const context = deps.buildResolverContext(
    {
      template,
      resources,
      ...(parameterValues && { parameters: parameterValues }),
      ...(conditions && { conditions }),
    },
    stackName
  );
  // go-to-k/cdkd#3869: a read of a secret-named resource is recorded into a
  // print-only bag, so its `resolved to` line is masked while this pass's own
  // bag, whose log-only needles decide which export names are refused, stays
  // as it was. The resolved output itself is still published as it is.
  context.printingSecrets = new Map();
  // go-to-k/cdkd#7831 review: kept for the exports index, which marks an export
  // re-publishing a credential this pass read from another stack.
  run.outputsPrintingBags.push(context.printingSecrets);

  /**
   * Fail an output whose resolution served a value out of a MASKED state
   * record, instead of publishing what the fall-through produced (issue
   * [#2847](https://github.com/go-to-k/cdkd/issues/2847), independent
   * round-2 review — the BLOCKER).
   *
   * `refuseRedactedAttributeReads` is called at exactly TWO sites, both
   * per-resource CREATE / UPDATE. `resolveOutputs` builds its own context
   * and consulted nothing, so the note this pass records was written and
   * never read — and once `refStateLookupFromResource` learned to refuse a
   * masked leaf, "never read" stopped being harmless. A `{"Ref": <record
   * whose TableARN / SelectionId / RepositoryId / AppSync ARN is masked>}`
   * in `Outputs` publishes the RAW PHYSICAL ID: for an SDK-routed
   * `AWS::S3Tables::Table`, the `<tableBucketARN>|<namespace>|<name>`
   * composite where the TableARN belongs.
   *
   * THE ASYMMETRY IS WHY THIS IS A REFUSAL RATHER THAN A WARNING. Before the
   * refusal existed this published `'***'`, which the CONSUMER stack rejects
   * — `reresolveCrossStackValue` tests `carriesSecretMask` and refuses. An
   * ARN passes that test, so the consumer resolves its `Fn::ImportValue` to
   * a wrong value and sends it to AWS, with both deploys green. Publishing
   * nothing is the only outcome that keeps the consumer's guard meaningful.
   *
   * PER-OUTPUT BY ITS OWN BAG, and a length DELTA over the shared one is
   * what this replaced (issue #2847 round-3 review, and the reason it is a
   * bag rather than a `slice`). All three pushers are IDEMPOTENT — each
   * guards with `if (!reads.includes(read))` — and `resolveOutputs` shares
   * ONE context across every output, unlike the CREATE / UPDATE arms which
   * build a fresh context per resource. So a second output reading the SAME
   * masked record produced an EMPTY delta and was PUBLISHED:
   *
   *     Outputs:
   *       TableRef:  { Value: { Ref: Tbl } }   # refused
   *       TableRef2: { Value: { Ref: Tbl } }   # published the raw ARN
   *
   * `resolveRef` memoizes nothing, so the second resolution really does
   * re-enter `noteRefStateMask` and really is refused a push. Giving each
   * output its own array and MERGING the entries back afterwards keeps both
   * properties: the guard sees exactly this output's reads, and the shared
   * bag still accumulates for anything reading it later.
   *
   * SCOPED TO THE `ref-state-key` KIND, and that is a narrowing rather than
   * an oversight. The refusal exists because of the FALL-THROUGH: when the
   * lookup skips a masked leaf, `cfnRefValueFromPhysicalId` emits the raw
   * physical id, which no downstream reader recognises. Every OTHER pusher —
   * `noteAttributeSecrecy`'s `Fn::GetAtt`, `reresolveCrossStackValue`'s
   * `Fn::ImportValue` / `Fn::GetStackOutput` / nested-stack forms — serves
   * the MASK itself as the value, which `reresolveCrossStackValue` and the
   * export blocker DO recognise. Firing there would silently change the
   * pre-existing issue #2274 behaviour (an output that published `'***'`
   * would vanish) for no safety gain, and would render this message's
   * "would publish a value cdkd cannot confirm" over a read for which
   * there is no physical-id fall-through — the wrong-advice class this PR
   * has spent three rounds removing.
   *
   * **SELECTED BY THE `kind` FIELD, NEVER BY A PATTERN OVER `display`**
   * (round-4 review, BLOCKER). The previous revision filtered with the same
   * regex `maskedRecordRemedyFor` used, whose id class was `[A-Za-z0-9]+` —
   * so for `{"Ref": "My-Table"}` (an `overrideLogicalId`, or a migrated
   * template; cdkd validates no logical-id charset and never hands the
   * template to CloudFormation) the filter matched NOTHING, this function
   * returned, and the output published the raw physical id. That is an
   * earlier round's blocker reopened through a CHARSET. Falling out of the
   * pattern is the SAFE direction at the remedy — a vaguer message — and the
   * INVERTED one here, where it is the refusal itself; one rendering cannot
   * serve two consumers whose safe directions are opposite, so the structure
   * moved into the entry and both consumers now ask a field.
   *
   * It routes through {@link handleOutputResolutionFailure} rather than
   * throwing its own way out, so it inherits that method's whole contract:
   * warn-and-skip by default, promoted to a deploy error under
   * `--strict-getatt`, and masked against both secret bags on the way.
   */
  const refuseMaskedOutputReads = (
    outputKey: string,
    ownReads: readonly RedactedAttributeRead[]
  ): void => {
    const added = ownReads.filter((read) => read.kind === 'ref-state-key');
    if (added.length === 0) return;
    // `markNonRetryable` for the same reason the sibling refusals carry it:
    // under `--strict-getatt` this leaves the engine as a thrown error, and
    // on a nested-stack child it lands in the PARENT's `withRetry`, whose
    // classifier matches substrings of template-controlled identifiers. No
    // retry can clear a mask in state.
    throw markNonRetryable(
      new Error(
        safeMsg`Cannot resolve ${added.map((read) => read.display).join(', ')} for output ${outputKey}: cdkd's recorded state ` +
          `holds only the redaction mask there, so this output would publish a value cdkd ` +
          `cannot confirm (for most such types the resource's raw physical id) instead of the ` +
          `value CloudFormation's Ref returns — a possibly wrong value ` +
          `that a consuming stack's Fn::ImportValue would accept and send to AWS. The output ` +
          // LAST and untagged: the remedy ends in labelled command lines.
          `is not published. ${DeployEngine.maskedRecordRemedyFor(added, context.resources)}`
      )
    );
  };

  // NO PASS-WIDE BAG, and no merge back into one (issue #2847 round-4
  // review, found independently by two reviewers). A previous revision kept
  // `context.redactedAttributeReads` alongside the per-output bags and folded
  // each output's reads back into it from a `finally`. Nothing read it:
  // `context` is a local of this method, its only later uses are `.resources`
  // and `.recordedSecretValues`, and the one consumer of the shared bag —
  // `refuseRedactedAttributeReads` — runs on the per-RESOURCE contexts the
  // provisioning arms build. Making the merge a no-op was measured GREEN
  // across the suite, and its docstring named a reader that does not exist.
  // Both resolutions below supply their own bag by spread, so the guard is
  // unaffected; what is gone is an accumulator with no consumer.

  // The two bags the failure sites below mask against (issue #2728).
  // `buildResolverContext` always sets `recordedSecretValues`, so that `??`
  // is for the TYPE (which leaves it optional) and is never taken; the
  // inherited bag is set on a nested-stack child engine only, so that one
  // IS taken on every top-level stack.
  const outputsPassSecrets = context.recordedSecretValues ?? EMPTY_SECRETS;
  const outputsPassInherited = context.inheritedSecrets ?? EMPTY_SECRETS;
  // Kept for every later redaction of the outputs bag (issue #2814); see
  // `absorbOutputsPassSecrets`, which only reads it. The GUARD rather than
  // `outputsPassSecrets`: that `??` fallback is `EMPTY_SECRETS`, a
  // process-wide singleton, and a per-deploy needle list is no place for a
  // cross-deploy object — inert today (nothing writes it), wrong the moment
  // anything does.
  if (context.recordedSecretValues) {
    run.outputsPassSecretMaps.push(context.recordedSecretValues);
    // go-to-k/cdkd#4913: the fold copies entries, not the nested-stack
    // parameter reads keyed by this bag, which position an output leaf per
    // parameter; they are recorded on `outputSecrets` as they happen. Nor
    // the parent's per-parameter associations `buildResolverContext` copied
    // onto this bag, which the placeholder arm reads for an `Fn::Sub` /
    // `Fn::Join` part: copied onto `outputSecrets` the same way.
    mirrorInheritedParameterReads(context.recordedSecretValues, run.outputSecrets);
    if (deps.options.inheritedSecrets && carriesInheritedRedaction(deps.options.inheritedSecrets)) {
      inheritNestedStackParameterAssociations(run.outputSecrets, deps.options.inheritedSecrets);
    }
  }

  // The names this deploy PUBLISHES. Owns keys in both this bag and the
  // position-source bag below, and is the set an export alias must not land
  // on (issue #1919).
  const publishedOutputNames = collectPublishedOutputNames(template.Outputs, conditions);

  let outputsPassCompleted = false;
  try {
    // Values before aliases, and the split is the fix for an ORDER dependence rather
    // than tidiness (issue #1919 round-6 review). The alias decision consults
    // the secrets this pass has recorded so far; deciding inside the value
    // loop meant an output declared BEFORE the secret-bearing one was judged
    // against an empty map, so the SAME template published a plaintext state
    // KEY or refused it depending on declaration order — the very
    // order-dependence class this issue's addendum flagged for the original
    // defect. Values first, aliases second: every alias then sees the
    // complete map, and the split costs no extra AWS calls because the loop
    // already resolved every value.

    // PASS 1 — values.
    for (const [outputKey, output] of Object.entries(template.Outputs)) {
      // CFn semantics: an output whose `Condition` evaluates false is simply
      // not created — skip it silently instead of attempting resolution
      // (which would warn on a Ref to a condition-pruned resource and could
      // even publish an output/export CFn would omit). Mirrors the resource
      // side's `filterResourcesByCondition` (issue #1028; unknown condition
      // names are kept, matching that helper's semantics).
      if (isOutputSuppressedByCondition(output, conditions)) {
        deps.logger.debug(
          safeMsg`Skipping output ${outputKey} — condition ${output.Condition} is false`
        );
        continue;
      }
      // THIS OUTPUT'S OWN BAG, and the isolation is what makes the guard
      // fire at all: every pusher de-dupes, so with one bag shared across the
      // pass a SECOND output reading the same masked record would see nothing
      // added and be published. See `refuseMaskedOutputReads`.
      const ownReads: RedactedAttributeRead[] = [];
      // State schema v12: this output's OWN provenance sink, so two outputs
      // holding one token at two generations keep apart in state.
      const provenanceSink: RecordedSecretValues = new Map();
      run.outputProvenanceSinks.set(outputKey, provenanceSink);
      try {
        const resolved = await deps.resolver.resolve(output.Value, {
          ...context,
          redactedAttributeReads: ownReads,
          provenanceSink,
        });
        refuseMaskedOutputReads(outputKey, ownReads);
        if (ownReads.length > 0) run.maskReadOutputs.add(outputKey);
        // A resolution that RETURNS `undefined` is as unresolved as one that
        // throws, so under `--strict-getatt` it takes the same failure arm
        // (issue #3168). No `Fn::GetAtt` arm answers `undefined` any more —
        // each refuses instead (issue #4077) — so this is the backstop for a
        // malformed value such as a two-argument `Fn::If`. Marked
        // non-retryable: the error carries no AWS text, only the
        // template-controlled output key, which a substring classifier
        // can misread as transient — a key containing `AlreadyExists` in a
        // nested child being replaced would re-run the whole child deploy
        // (the #1874 hazard). `handleOutputResolutionFailure` threads this
        // as the `cause`, so the marker survives its re-wrap.
        if (resolved === undefined && deps.options.strictGetAtt) {
          throw markNonRetryable(new Error('the value resolved to nothing'));
        }
        outputs[outputKey] = resolved;
      } catch (error) {
        handleOutputResolutionFailure(
          deps,
          error,
          outputKey,
          outputs,
          outputsPassSecrets,
          outputsPassInherited
        );
      }
    }

    // Every `NoEcho` value the stack holds, whether or not an output reads
    // it (go-to-k/cdkd#4043, Phase B): a LITERAL name spelling a value only a
    // resource reads is refused too. `cdkd diff` builds its seed by the same
    // rule. On a nested child the two inherited corpora differ: the diff's
    // holds every parent `NoEcho` value, this one only those the parent's row
    // read by `Ref` or an `Fn::Sub` variable (a residual in
    // `outputs-export-alias.ts`).
    const noEchoSeed = noEchoParameterValueSeed(
      template.Parameters,
      parameterValues,
      context.inheritedSecrets,
      deps.options.parameters
    );
    // The `NoEcho` parameters an intrinsic name may read (go-to-k/cdkd#4657):
    // this template's, and on a nested child those its parent's row fills
    // from a `NoEcho` source, under this deploy's condition verdicts.
    const noEchoSources = deps.noEchoPositionSources(resources, template, conditions);
    // The no-change merge's verdict over an alias it would CARRY rather than
    // resolve (go-to-k/cdkd#4657): a literal name, so nothing is substituted
    // into it, decided by the pass-3 containment arms against this pass's
    // map, its shared log-only set and the seed, read when the merge runs.
    run.carriedExportAliasRefusal = (outputKey, exportName) => {
      const verdict = carriedExportAliasExposure(exportName, outputsPassSecrets, noEchoSeed);
      if (verdict === undefined) return undefined;
      return secretBearingExportNameWarning(
        outputKey,
        exportName,
        verdict.exposure,
        context.recordedSecretValues,
        verdict.noEchoOnly
      );
    };

    // PASS 2 — every export NAME, resolved before any alias is decided
    // (go-to-k/cdkd#4043, Phase B), for the reason values precede names: a
    // name's resolution records needles too (a `NoEcho` `Ref`, an
    // `Fn::Base64` encoding, a substituted secret), and deciding each name
    // as it resolved let an EARLIER name holding a value only a LATER name
    // read be published. PASS 3 below decides every alias against the
    // complete pass.
    const resolvedNames: Array<{
      outputKey: string;
      exportName: string;
      value: unknown;
      outputValue: unknown;
      nameSource: unknown;
      nameSecrets: RecordedSecretValues;
    }> = [];
    for (const [outputKey, output] of Object.entries(template.Outputs)) {
      if (isOutputSuppressedByCondition(output, conditions)) continue;
      if (!output.Export?.Name) continue;
      const value = outputs[outputKey];
      // An output whose value did not resolve publishes nothing, so it
      // publishes no alias either — matching the single-pass shape, where the
      // failure jumped past the alias block.
      if (value === undefined) continue;

      // Resolved with its OWN `recordedSecretValues` map, not the pass's:
      // `Fn::Sub` / `Fn::Join` substitute dynamic references, so the map
      // tells us EXACTLY whether a secret went into THIS name — no length
      // threshold, and no coincidental match against a sibling's secret.
      //
      // The isolation is for the DECISION only, and the RECORDING side
      // effect is written through to the pass map — do not re-isolate it.
      // Every plaintext
      // this resolution records must stay a needle of the PASS map: for the
      // exposure refusal masked right below, and for every later consumer
      // that never resolves the reference itself (a value re-using the
      // same token records its own entry; one that does not, does not). An
      // earlier version of this comment grounded the merge on the cache-hit
      // arm re-recording "only what it can still prove is secret" for an
      // unpinned `ssm` reference (issue #1901); since issue #1933 the cache
      // carries the verdict beside the value, so a hit re-records a cached
      // secret, and an unclassifiable-`Type` reference is never cached at
      // all (`cacheable = false`) — it re-asks AWS and records again.
      //
      // WRITTEN THROUGH, not copied back (issue #2814). Since issue #2563
      // the resolver DRAINS every part it started before a rejection
      // reaches a caller (`allSettledKeepingFirstRejection`), but the drain
      // is BOUNDED so a hung part cannot hold a deploy's state save, and
      // its budget is shared across this whole outputs pass -- so a part
      // can record after this block has ended, and that does not take a
      // part that outlived a full cap: an earlier failing output can leave
      // this drain with no wait at all. This map used to be a per-iteration
      // local copied into the pass map in a `finally`, so such a record was
      // DROPPED. A live recording scope (`EXPORT_NAME_SCOPE`) keeps its own
      // entries (the exact set `exportNameSecretExposure` reads) and writes
      // each through to the pass map when the resolver records it, late or
      // not -- including a
      // plaintext recorded just before this resolution throws, which the
      // failure's own message below masks against. `cdkd scrub`'s sibling
      // loop resolves the name through a VIEW of its pass map instead
      // (issue #2531); a view holds no entries of its own, which is why it
      // does not fit here.
      // The LOG-ONLY needles (go-to-k/cdkd#1998) are the scope's pass's too, so
      // a record at any time is visible to every print of this pass. With no
      // pass map (never taken: `buildResolverContext` always sets one), the
      // name records into a map of its own.
      const nameSecrets: RecordedSecretValues = context.recordedSecretValues
        ? openRecordingScope(context.recordedSecretValues, EXPORT_NAME_SCOPE).secrets
        : new Map<string, string>();
      // The alias NAME can carry the same masked `Ref` the value can — an
      // `Fn::Sub` over one is ordinary. Guarded for the same reason as the
      // value: an export whose NAME is built from a raw physical id binds
      // consumers to a name that is not the one the template describes.
      //
      // ITS OWN BAG, exactly like pass 1 and for exactly the same reason: the
      // pushers dedup, so a name sharing a bag with any earlier output's
      // reads could see nothing added and be published.
      const nameReads: RedactedAttributeRead[] = [];
      let exportName: unknown;
      try {
        exportName =
          typeof output.Export.Name === 'string'
            ? output.Export.Name
            : await deps.resolver.resolve(output.Export.Name, {
                ...context,
                recordedSecretValues: nameSecrets,
                redactedAttributeReads: nameReads,
              });
        refuseMaskedOutputReads(outputKey, nameReads);
      } catch (error) {
        // The pass map, which already holds every entry the failed name
        // resolution recorded (`nameSecrets` writes through) — the needle
        // for a plaintext that resolution itself recorded; its LOG-ONLY
        // needles are shared with it (above).
        handleOutputResolutionFailure(
          deps,
          error,
          outputKey,
          outputs,
          outputsPassSecrets,
          outputsPassInherited
        );
        continue;
      }
      if (typeof exportName !== 'string') continue;
      resolvedNames.push({
        outputKey,
        exportName,
        value,
        outputValue: output.Value,
        nameSource: output.Export.Name,
        nameSecrets,
      });
    }

    // PASS 3 — every alias, in declaration order, decided against the
    // COMPLETE pass: every value's and every name's needles.
    for (const {
      outputKey,
      exportName,
      value,
      outputValue,
      nameSource,
      nameSecrets,
    } of resolvedNames) {
      // TWO refusals guard this alias, and both are about the same thing:
      // this bag's KEYS (issue #1919).
      //
      // 1. SECRET-BEARING NAME. `Export.Name` may be an intrinsic, and
      //    `Fn::Sub` / `Fn::Join` substitute dynamic references — so the
      //    resolved name can contain secret PLAINTEXT. It would become a
      //    key in `state.json` and in the exports index, and every
      //    redaction pass walks VALUES only, so nothing downstream would
      //    ever scrub it. Refuse rather than publish. Detected from the
      //    name's OWN resolution map (above), so the answer is exact
      //    rather than a containment guess; the warning masks every
      //    occurrence and omits the name outright if it cannot, since
      //    stderr is a reader too.
      //
      // 2. COLLISION with a published output NAME. Two writers key this
      //    one bag: this alias, and the post-loop pass below that writes
      //    the redaction POSITION source for every published output NAME.
      //    On a collision they disagree — the alias puts THIS output's
      //    resolved value under key `A` while the post-loop pass puts
      //    output `A`'s UNRESOLVED value there — and `redactByPath`'s
      //    expression arm then returns the source leaf verbatim,
      //    persisting A's `{{resolve:...}}` expression as THIS output's
      //    value into state and the exports index. That is the
      //    wrong-reference class issue #1910 exists to remove, one layer
      //    up. It WAS order-dependent — the corruption needed the exporting
      //    output iterated AFTER the colliding-name output, or the latter's
      //    own write reclaimed the key and only the alias was lost — and the
      //    value/alias pass split has made it UNCONDITIONAL: every alias now
      //    runs after every value write, so without this guard the alias
      //    always wins the key while the post-loop pass always writes the
      //    owner's source. The test file still pins both declaration orders,
      //    which now assert the same thing rather than two different ones.
      //
      //    Of the issue's two directions this takes SKIP-AND-WARN rather
      //    than re-keying the source pass by the alias rule. Matching the
      //    source pass to the alias's write order would keep the two bags
      //    consistent, but it would leave `outputs[A]` holding a DIFFERENT
      //    output's value — order-dependently — which is corruption of the
      //    output named `A` even once its expression is right. Skipping
      //    instead partitions the key space by construction: published
      //    output NAMES belong to the post-loop pass, export aliases to
      //    this one, and no key is in both.
      //
      //    This IS a behavior change with a consumer-visible edge, stated
      //    plainly because the warning fires on the PRODUCER's deploy
      //    while the effect lands on the CONSUMER's: where the alias
      //    previously won the key, an `Fn::ImportValue` on that name now
      //    resolves to the colliding output's value instead. CFn would
      //    publish both (its export namespace is separate from its output
      //    names), so this is a deliberate parity divergence — cdkd's
      //    exports index is derived from the outputs bag and cannot hold
      //    two values under one key. Fail-closed and warned beats a
      //    silently wrong reference.
      //
      // The collision set is the PUBLISHED names, not the declared ones.
      // A condition-suppressed output writes neither a value nor a source
      // (see the post-loop pass), so its name is free — reserving it would
      // drop a working export because an unrelated condition went false.
      //
      // A name whose INTRINSIC reads a `NoEcho` parameter is refused first,
      // from the template (go-to-k/cdkd#4657): the containment arms below
      // need a value of MIN_SECRET_NEEDLE characters to see one embedded.
      const noEchoParameters = exportNameNoEchoParameters(nameSource, noEchoSources);
      const exposure =
        noEchoParameters.length > 0
          ? undefined
          : exportNameSecretExposure(
              exportName,
              nameSecrets,
              context.recordedSecretValues,
              noEchoSeed
            );
      if (noEchoParameters.length > 0) {
        deps.logger.warn(
          noEchoParameterExportNameWarning(outputKey, noEchoParameters, outputsPassSecrets)
        );
      } else if (exposure) {
        // `exposure` stays the authoritative force-mask set; the recorded
        // map is the containment corpus the printed text is tested against
        // (issue #2874) — the warning used to decide from `exportName` and
        // print a sanitised form of it.
        deps.logger.warn(
          secretBearingExportNameWarning(
            outputKey,
            exportName,
            exposure,
            context.recordedSecretValues,
            isNoEchoOnlyExposure(exposure, nameSecrets, context.recordedSecretValues)
          )
        );
      } else if (isExportAliasCollision(exportName, outputKey, publishedOutputNames)) {
        // The corpus is threaded so this message tests the name itself
        // rather than trusting the refusal above -- this arm is reached
        // exactly when that refusal did NOT fire (issue #2874).
        // `outputsPassSecrets` rather than a third spelling of the same
        // fallback: this method already computed it, and the note at its
        // declaration records that its `??` is never taken.
        deps.logger.warn(exportAliasCollisionWarning(outputKey, exportName, outputsPassSecrets));
      } else {
        outputs[exportName] = value;
        // State schema v12: the alias holds its output's value, so its
        // provenance too.
        const aliasedSink = run.outputProvenanceSinks.get(outputKey);
        if (aliasedSink !== undefined) run.outputProvenanceSinks.set(exportName, aliasedSink);
        if (run.maskReadOutputs.has(outputKey)) run.maskReadOutputs.add(exportName);
        // A SET: two outputs declaring one Export.Name (which CloudFormation
        // rejects) alias the same key twice, and the second write wins the
        // value; the name must not be persisted twice.
        if (!run.resolvedExportNames.includes(exportName)) {
          run.resolvedExportNames.push(exportName);
        }
        // The alias is a SECOND key holding the same value, so it needs the
        // same POSITION source or it falls to the value scan and collapses
        // onto a sibling's expression (issue #1910 review). This bag feeds
        // `updateForStack`, so a collapsed alias hands a downstream
        // `Fn::ImportValue` consumer the WRONG reference.
        run.outputsTemplateSource[exportName] = outputValue;
      }
    }
    outputsPassCompleted = true;
  } finally {
    // No copy of this pass's secrets into `outputSecrets` here any more
    // (issue #2814): `redactOutputs` folds the pass map in every time it
    // runs (`absorbOutputsPassSecrets`), because a part the drain cap
    // stopped waiting for can record after this pass has ended. That covers
    // the `--strict-getatt` throw path as well, which DOES reach
    // `redactOutputs` — through `persistStateAfterOutputFailure` ->
    // `withParentInfo` -> `redactStateForPersist`, redacting
    // `currentState.outputs`, the PREVIOUS deploy's bag — and the map was
    // registered before the loop began, so whatever it recorded before the
    // throw is folded in there.
    //
    // The POSITION source must GO on that path, because it reaches the
    // redaction. The post-loop pass below never ran, so this bag holds only the alias
    // keys written before the throw: a PARTIAL source, built from THIS
    // template, about to position the PREVIOUS deploy's bag. That is the
    // bag/source provenance mismatch `secret-redaction` calls unsound —
    // `redactByPath` returns a known-secret source leaf VERBATIM, so a
    // coinciding key persists an expression that need not name the value it
    // replaced. Dropping it degrades those keys to the value scan, which reads
    // what is actually stored. Same call the scrub twin makes through
    // `outputsSourceUntrusted`, for the same reason.
    if (!outputsPassCompleted) run.outputsSourceUsable = false;
  }
  // ...and the UNRESOLVED values beside them, as the POSITION source (#1910).
  // Keyed by output NAME so the walk lines up with the resolved `outputs` bag
  // this method returns.
  //
  // PUBLISHED names only. A condition-suppressed output contributed no value
  // above, so a source under its name can never position anything — it can
  // only CLOBBER an export alias that legitimately took the free name, which
  // is the #1919 corruption arriving from the other side. Restricting the
  // pass is what lets the alias guard key on the published set and keep such
  // an export working.
  //
  // An earlier revision of this comment claimed the writes had to accumulate
  // because `resolveOutputs` runs more than once per deploy. That is wrong,
  // and it was load-bearing for the wrong decision, so it is corrected rather
  // than deleted: there are exactly two call sites (the no-change branch and
  // the post-provisioning one) and they are MUTUALLY EXCLUSIVE — the
  // no-change branch returns before `executeDeployment` — while `deploy()`
  // resets this bag. So at most one call runs per deploy, and skipping a
  // suppressed output here cannot drop a source some other pass wrote.
  // `tests/unit/deployment/deploy-engine-outputs-export-name-collision.test.ts`
  // pins that single-call property, since this decision now rests on it.
  for (const [outputKey, output] of Object.entries(template.Outputs)) {
    if (!publishedOutputNames.has(outputKey)) continue;
    run.outputsTemplateSource[outputKey] = output.Value;
  }

  // What this pass skipped, for the saves that persist this bag (issue
  // #2740). Computed here rather than in the failure handler so the record
  // is derived from the same bag the saves write: a key is skipped exactly
  // when its value is `undefined`, on either pass.
  run.skippedOutputs = collectSkippedOutputs(digestSource, outputs);

  // Issue #2516: this bag is THIS pass's own resolution of today's
  // `Outputs`, so it is marked same-generation for `redactOutputs` — a
  // literal `CfnOutput` embedding a token whose value is 1-3 characters is
  // the same leaf shape as a resource property and takes the same arm.
  // Marked here, at the one producer, rather than at the two callers. The
  // THROWING failure path (`--strict-getatt`) never reaches this line and
  // walks `currentState.outputs`, the previous deploy's bag, which stays
  // unmarked. A per-output failure caught inside the loop above DOES reach
  // it: the partial bag it marks is still this pass's own resolution, and
  // the no-change caller then either copies its redacted values into a
  // fresh, unmarked merge (issue #2771) or keeps `persistedOutputs` — the
  // previous deploy's bag, unmarked — so nothing this pass did not produce
  // ever carries the mark. `cdkd scrub`'s outputs walk never calls this
  // method at all.
  // State schema v12: the persist writer takes this bag's provenance from the
  // per-output sinks (`redactOutputs` carries the mark to its redacted copy).
  run.outputsResolvedThisRun.add(outputs);
  run.resolvedOutputsBag = outputs;
  return markSameGenerationBag(outputs);
}

export function buildDisplayOutputs(
  template: CloudFormationTemplate,
  resolvedOutputs: Record<string, unknown>
): Record<string, unknown> {
  const display: Record<string, unknown> = {};
  if (!template.Outputs) return display;
  for (const key of Object.keys(template.Outputs)) {
    const v = resolvedOutputs[key];
    if (v !== undefined) display[key] = v;
  }
  // go-to-k/cdkd#8832: a bag carried from a legacy record can hold a
  // create-only credential the positional masks never saw; the deploy result
  // reaches stdout and `--outputs-file`.
  return maskCreateOnlyCredentialOutputs(display);
}

/**
 * The carried-alias verdict of a pass with no `Outputs` (go-to-k/cdkd#4043
 * Phase C): nothing was resolved, so only the seed of every `NoEcho` value
 * decides, by the pass-3 containment arms.
 */
function seedOnlyAliasRefusal(
  seed: RecordedSecretValues
): (outputKey: string, exportName: string) => string | undefined {
  return (outputKey, exportName) => {
    const verdict = carriedExportAliasExposure(exportName, new Map(), seed);
    if (verdict === undefined) return undefined;
    return secretBearingExportNameWarning(
      outputKey,
      exportName,
      verdict.exposure,
      EMPTY_SECRETS,
      verdict.noEchoOnly
    );
  };
}
