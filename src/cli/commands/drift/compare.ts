/**
 * `cdkd drift`: one resource's comparison after a successful readback.
 * Split out of `../drift.ts`, which re-exports the public names.
 */
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { Logger } from '../../../types/config.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { PrincipalUniqueIdResolver } from '../../../analyzer/drift-principal-normalize.js';
import { computeDriftChanges } from './compare-changes.js';
import { withUnsettledRecordChanges } from './unsettled-changes.js';
import { captureMissedOf } from '../../../deployment/observed-capture-missed.js';
import type { ProducerRegionEvidence } from '../../../deployment/producer-regions-scope.js';
import {
  type RecordedSecretValues,
  maskSecretsInText,
  recordLogOnlyValue,
  unionOfSecretBags,
} from '../../../deployment/secret-redaction.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import {
  type DriftOutcome,
  type NotComparedCause,
  PRE_V10_BASELINE_WARNING_FLOOR,
  matchOutcome,
} from './outcome.js';
import {
  DriftSecretResolvers,
  type SecretPathSet,
  collectDynamicReferencePaths,
  collectSecretMaskPaths,
  resolveStateSecretExpressions,
  isDriftSecretRefusal,
} from './secret-resolution.js';
import {
  partitionNoEchoParameterChanges,
  partitionMaskedEchoChanges,
  partitionDerivedSecretChanges,
  partitionUncertifiedBaselineChanges,
  redactDriftChanges,
} from './redaction.js';
/** What {@link compareDriftReadback} reads from `runDriftForStack`'s scope. */
interface CompareDriftReadbackArgs {
  region: string;
  resolvePrincipalUniqueId: PrincipalUniqueIdResolver;
  outcomes: DriftOutcome[];
  logger: ConsoleLogger;
  secretResolvers: DriftSecretResolvers;
  producerRegions: ProducerRegionEvidence;
  stackSecretNames: RecordedSecretValues;
  resource: ResourceState;
  logicalId: string;
  provider: ResourceProvider;
  secrets: RecordedSecretValues;
  printing: RecordedSecretValues;
  aws: Record<string, unknown>;
  /** The sibling context the readback was given (`buildReadCurrentStateContext`). */
  readContext?: ReadCurrentStateContext;
  /**
   * The type's schema read-only paths, started beside a Cloud Control read
   * (go-to-k/cdkd#6485); absent for a provider's own read.
   */
  readOnlyPathsLookup?: Promise<readonly string[] | undefined>;
  /**
   * The type's schema write-only paths (`writeOnlyDriftPaths`), started
   * beside a Cloud Control read of a record with no observed baseline
   * (go-to-k/cdkd#6854, list paths too since go-to-k/cdkd#8428); absent
   * otherwise, an SDK read's being its provider's unknown paths.
   */
  writeOnlyPathsLookup?: Promise<ReadonlyArray<readonly string[]> | undefined>;
  /**
   * The ARNs of the stack's managed policies this run did not compare
   * (`not-compared-policies.ts`, go-to-k/cdkd#6697); absent when none was
   * looked up (a managed policy's own comparison).
   */
  notComparedPolicyArns?: ReadonlySet<string>;
}

/**
 * The comparison half of {@link runDriftForStack}'s per-resource read: every
 * step after the readback returned a live property bag, up to the outcome it
 * pushes. Runs inside that read's `try`, so a throw here reaches the same
 * `catch`.
 */
export async function compareDriftReadback(args: CompareDriftReadbackArgs): Promise<void> {
  const {
    region,
    resolvePrincipalUniqueId,
    outcomes,
    logger,
    secretResolvers,
    producerRegions,
    stackSecretNames,
    resource,
    logicalId,
    provider,
    secrets,
    printing,
    aws,
    readContext,
    readOnlyPathsLookup,
    writeOnlyPathsLookup,
    notComparedPolicyArns,
  } = args;
  // Prefer the observedProperties baseline (deploy-time AWS snapshot)
  // when present — this is what makes "console-side change to a key
  // the user did not template" surface as drift, instead of being
  // silently ignored because the key is absent from `properties`.
  // Resources written by an older binary (or by a provider without
  // readCurrentState) lack observedProperties; falling back to
  // `properties` preserves the pre-v3 behavior for those.
  // The observed baseline is "what AWS actually had at deploy time"
  // (already includes AWS-managed defaults), so it is safe — and
  // strictly more powerful — to walk the union of baseline+aws keys
  // when descending into nested objects. This is what lets a
  // console-side **key add** to a map-shaped property (Lambda
  // `Environment.Variables.EXTRA`, etc.) surface as drift. The
  // properties fallback (`observedProperties` undefined) keeps the
  // state-keys-only walk so AWS-side defaults the user did not
  // template don't fire false positives on every run.
  const useObserved = resource.observedProperties !== undefined;
  const baseline = useObserved ? resource.observedProperties! : (resource.properties ?? {});
  // The map that resolution fills is declared ABOVE the guard (see the
  // `secrets` declaration and issue #1914's note there); the two path sets
  // below stay here, where they are used.
  // PROVEN secret paths — filled by resolution, so a `{{resolve:ssm:...}}`
  // naming a plain `String` parameter correctly stays out of it.
  const secretPaths: SecretPathSet = new Set<string>();
  // ...and the OFFLINE fallback, computed with no AWS call from where the
  // `{{resolve:` strings simply ARE. Only used when resolution fails, where
  // the alternative is no positional masking at all — and that is not a
  // theoretical gap: the likeliest failure is a least-privilege role, and
  // the comparator's `{{resolve:` skip only re-arms for a LEAF whose state
  // side is a string. A resource whose `observedProperties` lack the secret
  // key while `properties` have it drifts at the ANCESTOR, with the whole
  // AWS subtree — plaintext included — as `awsValue`. Coarser than the
  // proven set (it cannot tell a public ssm reference from a secret one),
  // so it over-masks; that is the direction to err in when the choice is
  // against printing a secret.
  const seededSecretPaths: SecretPathSet = new Set<string>();
  collectDynamicReferencePaths(baseline, seededSecretPaths);
  if (useObserved) collectDynamicReferencePaths(resource.properties ?? {}, seededSecretPaths);
  // Issue #2274: a REDACTION MASK in the record is a secret-bearing
  // position too, and it is the one the dynamic-reference seeds above
  // structurally cannot see — a `NoEcho` custom-resource value has no
  // `{{resolve:` behind it.
  //
  // ITS OWN SET, deliberately, rather than seeded into the two above.
  // `redactDriftChanges` uses `secretPaths` for TWO different decisions:
  // an ANCESTOR match that decides masking, and an EXACT-leaf match that
  // licenses DROPPING a change whose AWS side is absent. The second rule
  // means "AWS cannot read this position back", which is true of a
  // write-only credential and false of a mask — so folding the masks in
  // would silently drop a masked leaf AWS did not report, retiring both
  // the drift signal and the `--revert` refusal that keeps `***` off the
  // live resource. This set feeds the masking decision only.
  //
  // Computed once and used on BOTH the resolution-succeeded and the
  // resolution-failed path, because a mask is read off the record with no
  // AWS call: it is known either way.
  const maskSecretPaths: SecretPathSet = new Set<string>();
  collectSecretMaskPaths(baseline, maskSecretPaths);
  if (useObserved) collectSecretMaskPaths(resource.properties ?? {}, maskSecretPaths);
  const unresolvedTokens = new Set<string>();
  const noteUnresolved = (tokens: string[]): void => {
    for (const token of tokens) unresolvedTokens.add(token);
  };
  let comparisonBaseline = baseline;
  let secretResolutionFailed = false;
  try {
    comparisonBaseline = await resolveStateSecretExpressions(baseline, secretResolvers, secrets, {
      secretPaths,
      onUnresolved: noteUnresolved,
      logicalId,
      consumerRegion: region,
      record: resource,
      producerRegions,
    });
    // The record's `properties` are resolved into the SAME map and path set
    // (the resolved bag is thrown away — only those two are wanted) so a
    // leaf the observed baseline never captured is still redactable.
    // Without it, a resource whose readback omitted a secret-bearing key at
    // deploy time has no map entry for that secret, and the live value AWS
    // returns for it now would reach both the report and `--accept`'s state
    // write in plaintext. Issue #1900's shape, arriving here through the
    // observed capture instead of an UNCHANGED resource. Free unless the
    // template side names a reference the baseline does not, since resolved
    // values are cached.
    if (useObserved) {
      await resolveStateSecretExpressions(resource.properties ?? {}, secretResolvers, secrets, {
        secretPaths,
        onUnresolved: noteUnresolved,
        logicalId,
        consumerRegion: region,
        record: resource,
        producerRegions,
      });
    }
  } catch (err) {
    // Before this issue `cdkd drift` made no secret lookups at all, so
    // every way one can fail is a failure mode this change INTRODUCED: a
    // deleted secret, a version rotated out from under a pinned reference,
    // or — the likeliest — a least-privilege role that was never granted
    // `secretsmanager:GetSecretValue` / `ssm:GetParameter` because drift
    // never needed them. Letting it propagate would abort the whole
    // command: every remaining resource, and under `--all` every remaining
    // STACK, over one unreadable reference on one resource.
    //
    // Degrade to the pre-issue behaviour for THIS resource instead. The
    // unresolved baseline still carries its `{{resolve:...}}` strings, so
    // `calculateResourceDrift`'s skip suppresses the phantom drift exactly
    // as it did before — the resource's secret-bearing paths are simply not
    // compared, which is what the command already did and is strictly
    // better than not running at all.
    //
    // The VALUE map is cleared: a partial one would redact some leaves and
    // not others, unevenly and for a reason no reader could see. The PATH
    // answer is not lost with it — `seededSecretPaths` was computed offline
    // and takes over below, because the skip does not cover a drift
    // reported ABOVE a secret leaf.
    //
    // ACCEPTED COST ON THE #2108 REFUSAL PATH, stated so it is a recorded
    // trade rather than a side effect. The refusal is per LEAF, not per
    // resource: `resolveDriftLeafByRegion` classifies one leaf at a time and
    // the pass walks them sequentially, so the map is NOT necessarily empty
    // here. An ARN-form reference (verdict `named-region`) resolves and
    // records its plaintext, and a name-form reference on a LATER leaf of
    // the same resource can then refuse — and this clear discards the
    // correctly-resolved needle along with everything else. An earlier
    // wording claimed the map is always empty at this point because the
    // refusal precedes any fetch; that is true only of the FIRST refusing
    // leaf, and it made the clear look free when it is not.
    //
    // The blast radius is still bounded to this resource (the map is
    // per-resource) and to paths whose state side carries no `{{resolve:`
    // for `seededSecretPaths` to have seeded. Where it does bite
    // is the KNOWN OVER-REFUSAL (a purely local name-form reference in a
    // stack with any foreign producer region on record): pre-#2108 that
    // resource resolved fine and the map held the CORRECT plaintext, which
    // value-based redaction used to mask that value wherever it appeared —
    // including at paths whose state side has no `{{resolve:` for the
    // offline `seededSecretPaths` seed to find. Post-#2108 only the
    // positional seed is left there. Kept anyway: the alternative is
    // resolving the reference to build the needle, which is the wrong-region
    // fetch this whole change exists to refuse.
    secretResolutionFailed = true;
    comparisonBaseline = baseline;
    // A REFUSAL is not a failure to read, and saying "could not resolve"
    // about a deliberate decision sends the reader hunting for an IAM
    // problem that does not exist. Branch on the code and say which one it
    // was. Both spellings keep the phrase `NOT compared`, which is the part
    // that describes the CONSEQUENCE, and both stay to one line: this warns
    // once per RESOURCE, and the over-refusal above makes the common
    // `secretValueFromJson` shape hit it on every resource in the stack.
    const refused = isDriftSecretRefusal(err);
    logger.warn(
      `${logicalId} (${resource.resourceType}): ` +
        (refused
          ? `refused to resolve a dynamic reference this resource's state records, so its ` +
            `secret-bearing properties are NOT compared — `
          : `could not resolve the dynamic reference(s) this resource's state records, so ` +
            `its secret-bearing properties are NOT compared — `) +
        // Masked BEFORE the map is cleared, and that ordering is the whole
        // reason the clear is below rather than above. The message comes
        // from an external system whose wording cdkd does not control, and
        // a partially completed pass can already hold a plaintext.
        `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
    );
    // Every needle the clear discards stays a LOG-ONLY one of this bag
    // (issue #2102): the side set is keyed by the map INSTANCE, so it
    // survives `clear()`, and only the PRINTING maskers read it. The
    // report's VALUE redaction and `--accept`'s write still see an empty
    // map, which is the evenness the clear exists for; `redactDriftChanges`'
    // PATH mask is a printing masker, so a key carrying one is masked and
    // refused (see the note there). Without it the `readFailed` warning
    // and its debug stack below, which mask through this same bag, would
    // print a plaintext the pass had already resolved.
    for (const plaintext of secrets.keys()) recordLogOnlyValue(secrets, plaintext);
    secrets.clear();
  }
  if (unresolvedTokens.size > 0) {
    // Not a failure: `cdkd deploy` resolves through this same code, so AWS
    // already holds these literals and state records them. Worth saying
    // once per resource, and safe to say — a token names a reference, not a
    // value.
    //
    // The revert clause is deliberately conditional. A token EMBEDDED in a
    // larger string (`"jdbc:...password={{resolve:...}}"`) is preserved
    // only when the rest of the string matches AWS exactly (issue #2102),
    // and this is the message the user reads immediately before the
    // confirmation prompt — promising an untouched live value
    // unconditionally would misinform someone about to authorise a
    // destructive write.
    logger.warn(
      `${logicalId} (${resource.resourceType}): cdkd cannot resolve ` +
        `${maskSecretsInText([...unresolvedTokens].join(', '), secrets)} — those properties ` +
        `are NOT compared. A revert leaves a property whose WHOLE value is one of these ` +
        `tokens untouched where its position can be matched against AWS's report (a list ` +
        `element pairs by an identity field, or by the list's own unchanged literal ` +
        `values). A token EMBEDDED in a longer string is left untouched the same way when ` +
        `the rest of that string is exactly what AWS holds. Where it cannot be matched, ` +
        `the revert writes the token literal, exactly as 'cdkd deploy' does — so a ` +
        `resolved value AWS holds there WOULD be overwritten. cdkd resolves ` +
        `'secretsmanager', 'ssm' and 'ssm-secure' references; anything else is left as ` +
        `written.`
    );
  }
  const compared = await computeDriftChanges({
    resource,
    logicalId,
    provider,
    logger,
    comparisonBaseline,
    aws,
    resolvePrincipalUniqueId,
    ...(readContext && { readContext }),
    ...(readOnlyPathsLookup && { readOnlyPathsLookup }),
    ...(writeOnlyPathsLookup && { writeOnlyPathsLookup }),
    ...(notComparedPolicyArns && { notComparedPolicyArns }),
  });
  // go-to-k/cdkd#8610: an unsettled key is decided against the record, which
  // the observed baseline (AWS's own read) cannot show it disagrees with.
  const changes = await withUnsettledRecordChanges({ resource, provider, aws, changes: compared });
  // Issue #1914: redacted BEFORE the outcome exists, so no reader can be
  // added later that sees the plaintext. Every consumer of a drifted
  // outcome — the human report, the `--json` payload, both plans, and the
  // value `--accept` writes into state — reads `changes`.
  //
  // The PROVEN path set when resolution succeeded, the offline seed when it
  // did not — never a half-populated mixture of the two.
  //
  // Run BEFORE the clean/drifted decision, not inside the drifted arm: this
  // pass can DROP a change (an absent AWS value at a secret-bearing path is
  // unknown, not drift), and deciding on the raw list first produced a
  // `drifted` outcome with an empty change list — a report that says drift
  // was detected and then shows nothing.
  // Issue #3595: a change that exists only because the baseline holds an
  // uncertified-position mask is UNKNOWN, not drift. Split off before
  // redaction, which would turn the AWS side into the mask too.
  // go-to-k/cdkd#4043: a `NoEcho` parameter's marked position first; what
  // remains goes to the uncertified-baseline partition.
  const noEchoPartitioned = partitionNoEchoParameterChanges(changes, resource, baseline);
  // go-to-k/cdkd#7158 / #7152: a secret the readback echoed under a key the
  // template lacks, held as the mask at an `observedMaskedLeaves` coordinate.
  // The observed baseline only: no such coordinate is in `properties`.
  const echoPartitioned = useObserved
    ? partitionMaskedEchoChanges(noEchoPartitioned.kept, resource, baseline)
    : { kept: noEchoPartitioned.kept, maskedEchoPaths: [] };
  // go-to-k/cdkd#7844: a mask the deploy wrote for a value DERIVED from a
  // secret (its property fingerprinted) is unknown, never drift.
  const derivedPartitioned = partitionDerivedSecretChanges(
    echoPartitioned.kept,
    resource,
    baseline
  );
  const partitioned = partitionUncertifiedBaselineChanges(
    derivedPartitioned.kept,
    resource.properties ?? {},
    baseline
  );
  // go-to-k/cdkd#5332: a provider that compares a secret-bearing value at
  // ANOTHER position (Step Functions folds `DefinitionSubstitutions` into
  // `Definition`) names where it landed, so the position mask follows it
  // and a value shorter than the value scan's needle floor is still
  // masked. Into `maskSecretPaths`, the masking-only set: these positions
  // are readable back, so they must not license the exact-leaf drop that
  // `secretPaths` also drives.
  if (provider.getDriftSecretPathAliases) {
    for (const alias of provider.getDriftSecretPathAliases(
      resource.resourceType,
      resource.properties ?? {},
      // The `***` positions too: a NoEcho value substituted into a
      // folded leaf is as secret as a dynamic reference.
      new Set([...(secretResolutionFailed ? seededSecretPaths : secretPaths), ...maskSecretPaths])
    )) {
      maskSecretPaths.add(alias);
    }
  }
  const reported = redactDriftChanges(
    partitioned.kept,
    secrets,
    secretResolutionFailed ? seededSecretPaths : secretPaths,
    maskSecretPaths,
    resource.properties ?? {}
  );
  // ONE field where issues #1914 / #2108 carried two booleans, and the
  // ordering is what the old `comparisonRefused = secretResolutionFailed`
  // said: a resource that BOTH threw and kept a surviving token is
  // `refused`, the wider of the two signals. See `NotComparedCause`.
  // `uncertifiedBaseline` (issue #3595) ranks ABOVE `unresolvedToken`:
  // the outcome carries one cause, and that one is excluded from the exit
  // code, so ranking it first would let a permanent token hide a
  // position cdkd did not compare.
  // go-to-k/cdkd#8569: `captureMissed` ranks above the exit-0 causes for
  // the same reason: a template-only comparison of a record whose
  // post-write read missed must not exit 0 behind a permanent mask.
  const notComparedCause: NotComparedCause | undefined = secretResolutionFailed
    ? 'refused'
    : partitioned.uncertifiedPaths.length > 0
      ? 'uncertifiedBaseline'
      : captureMissedOf(resource)
        ? 'captureMissed'
        : unresolvedTokens.size > 0
          ? 'unresolvedToken'
          : noEchoPartitioned.noEchoParameterPaths.length > 0
            ? 'noEchoParameter'
            : echoPartitioned.maskedEchoPaths.length > 0
              ? 'maskedEcho'
              : derivedPartitioned.derivedSecretPaths.length > 0
                ? 'derivedSecret'
                : undefined;
  if (reported.changes.length === 0) {
    if (notComparedCause !== undefined) {
      // Issue #2135: its OWN variant rather than a `clean` carrying a flag.
      // An empty change list here can mean "compared and equal" or "not
      // compared at all", and a consumer that has to remember to ask which
      // reports the second as the first by default.
      outcomes.push({
        kind: 'notCompared',
        logicalId,
        resourceType: resource.resourceType,
        notComparedCause,
      });
    } else {
      outcomes.push({
        kind: 'clean',
        logicalId,
        resourceType: resource.resourceType,
      });
    }
  } else {
    outcomes.push({
      kind: 'drifted',
      logicalId,
      resourceType: resource.resourceType,
      ...reported,
      awsProperties: aws,
      secrets,
      printingNeedles: unionOfSecretBags([printing, stackSecretNames]),
      uncertifiedPaths: partitioned.uncertifiedPaths,
      noEchoParameterPaths: noEchoPartitioned.noEchoParameterPaths,
      maskedEchoPaths: echoPartitioned.maskedEchoPaths,
      derivedSecretPaths: derivedPartitioned.derivedSecretPaths,
      secretsIncomplete: secretResolutionFailed || unresolvedTokens.size > 0,
      notComparedCause,
    });
  }
}

/**
 * Warn once for a stack whose state PREDATES the refused-baseline marker
 * (`ResourceState.observedBaselineRefused`, state schema v10) and still has a
 * resource without a drift baseline (issue
 * [#3011](https://github.com/go-to-k/cdkd/issues/3011)).
 *
 * Both conjuncts are load-bearing, and neither is a heuristic:
 *
 *  - `version < 10` is not "probably imported" — it is the exact statement that
 *    this record could not carry a refusal even if one was made. A v10 record
 *    that omits the field is a record nothing refused, and warning there would
 *    be false.
 *  - the missing baseline is what makes the warning ACTIONABLE. A pre-v10 stack
 *    where every resource has a baseline has nothing for drift to fall back to
 *    `properties` for, so it cannot hit the disclosure.
 *
 * Exported for unit testing -- internal to the drift flow otherwise.
 */
export function warnIfPreV10BaselineGap(
  state: StackState,
  outcomes: readonly DriftOutcome[],
  logger: Logger
): string[] {
  // `undefined` is a legacy record too, and reads as older than 10 rather than
  // as "no opinion" -- a record with no version predates every field.
  if ((state.version ?? 1) >= PRE_V10_BASELINE_WARNING_FLOOR) return [];

  // Only resources drift actually COMPARED can carry the disclosure this warns
  // about, so the count is taken from the OUTCOMES rather than from the record
  // (review of issue #3011). `observedProperties === undefined` is also true of
  // a Custom Resource (`skipped`, issue #323) and of a type no provider reads
  // back (`unsupported`) -- neither is ever compared, so neither can surface a
  // live value, and counting them would make this line fire forever on stacks
  // it has nothing to say about.
  const compared = new Set(
    outcomes.flatMap((o) =>
      matchOutcome<string[]>(o, {
        drifted: (d) => [d.logicalId],
        clean: (c) => [c.logicalId],
        notCompared: (n) => [n.logicalId],
        unsupported: () => [],
        skipped: () => [],
        // Nothing was read back, so no live value can surface.
        deleted: () => [],
      })
    )
  );
  const affected = Object.entries(state.resources ?? {})
    .filter(([id, r]) => r.observedProperties === undefined && compared.has(id))
    .map(([id]) => id);
  if (affected.length === 0) return [];

  // NAMED, capped: "deploy a change to those resources" naming none is not a
  // remedy the user can act on, and under `--all` the region is what tells two
  // same-named stacks apart.
  const shown = affected.slice(0, 10).join(', ');
  const rest = affected.length > 10 ? `, and ${affected.length - 10} more` : '';
  const finding =
    `${state.stackName} (${state.region ?? 'unknown region'}): this stack's state predates ` +
    `cdkd's refused-baseline marker (schema v${state.version ?? 1}; the marker arrived in ` +
    `v${PRE_V10_BASELINE_WARNING_FLOOR}), and ${affected.length} of its compared ` +
    `resource(s) have no drift baseline: ${shown}${rest}. If any were adopted by ` +
    `'cdkd import' and that import REFUSED to capture a baseline, cdkd cannot tell — so it ` +
    `compares them against their recorded properties, which can hold a placeholder the ` +
    `deployed stack never used and can surface a live secret in this report. ` +
    `Re-run ${proseQuoted(cdkdRemedy('cdkd import'))} for this stack to put the record right.`;
  // SEPARATE line, and it is the half a review round had to add. The first
  // wording said this warning "stops after the stack's next deploy", which is
  // FALSE and dangerous: `saveState` stamps the CURRENT schema version
  // unconditionally, so any write — `cdkd drift --accept` / `--revert` in this
  // very invocation, a NO_CHANGE deploy, a partial save — silences this line
  // while the untrustworthy properties survive. Worse on the deploy path: the
  // baseline auto-refresh then refills those resources FROM those same
  // properties, with no marker to stop it, so the thing that silences the
  // warning is the disclosure itself.
  const note =
    `  Note: ANY write to this stack's state — including this run's --accept / --revert, ` +
    `or a deploy that changes nothing about the resources above — re-stamps it at the ` +
    `current schema version and SILENCES this warning without fixing those records. ` +
    `Only a re-import, or a deploy that actually CHANGES a listed resource, repairs one — ` +
    `and the deploy only when that resource reads no template parameter, since a deploy ` +
    `binds the same parameter Default the import did.`;
  logger.warn(finding);
  logger.warn(note);
  return [finding, note];
}

// go-to-k/cdkd#6526: moved to the deployment layer, which the rollback
// replay's baseline refresh reads too; re-exported for this command's callers.
export { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';

// Moved beside the comparison it serves; re-exported for this command's callers.
export { canonicalizeDerivedPatternBName } from './compare-changes.js';
