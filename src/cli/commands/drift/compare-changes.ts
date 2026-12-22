/**
 * `cdkd drift`'s comparison of one resource's baseline against its live
 * readback: every normalization and ignore rule drift applies, then the
 * comparator. Split out of `compare.ts` so `cdkd import` compares a freshly
 * adopted record's template properties against AWS through the SAME rules
 * (go-to-k/cdkd#8212), rather than a re-derived subset that would report
 * phantom differences drift itself suppresses.
 *
 * The baseline is the record's observed baseline when it has one, else its
 * `properties`; `againstTemplate` compares `properties` whatever the record
 * holds, as drift does for a record with no observed baseline.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ConsoleLogger } from '../../../utils/logger.js';
import {
  undeclaredEmptyObservedKeys,
  calculateResourceDrift,
  type PropertyDrift,
} from '../../../analyzer/drift-calculator.js';
import {
  type PrincipalUniqueIdResolver,
  canonicalizePrincipalUniqueIds,
} from '../../../analyzer/drift-principal-normalize.js';
import { canonicalizeIpProtocols } from '../../../analyzer/drift-protocol-normalize.js';
import { verbatimEchoDriftKeys } from '../../../analyzer/drift-verbatim-paths.js';
import {
  undeclaredGrantDriftKeys,
  undeclaredGrantIgnorePaths,
  withUndeclaredGrantBaseline,
} from '../../../analyzer/drift-undeclared-grants.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import {
  undeclaredUncomparedDriftKeys,
  undeclaredEmptyComparedDriftKeys,
  preFixBaselineUncomparedDriftKeys,
  readOnlyUncomparedDriftPaths,
  stripDerivedEchoMembers,
} from './baseline-keys.js';
import { customResourceWrittenDriftKeys } from './custom-resource-written-keys.js';
import { withAbsentDefaultKeys, driftAbsentMeansDefaultKeys } from './revert-payload.js';
import { alignDeclaredElbv2Attributes } from '../../../provisioning/elbv2-attributes-patch.js';
import { isCapturedEmpty, unsetKeysForRead } from '../../../provisioning/cc-unset-at-capture.js';
import { withLateReadPathsHealed } from '../../../provisioning/late-read-paths.js';
import { scalarTypeTreeFor } from '../../../provisioning/schema-scalar-coerce.js';
import { undeclaredWrittenDriftKeys } from '../../../provisioning/undeclared-unset-recapture.js';
import {
  formatOwnedPath,
  scalingOwnedDifferences,
  scalingOwnedPaths,
  undeclaredGrantSiblingMembers,
  stripSiblingOwnedParentMembers,
  withoutLostUndeclaredMembers,
} from '../../../provisioning/sibling-owned-members.js';
import { writerLabel } from './cross-stack-writers.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { hasOwnKey, ownValue, nullPrototypeRecord } from '../../../utils/own-keys.js';
import { unknownListPaths, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import {
  PATTERN_B_NAME_PROPERTIES,
  derivesPatternBName,
} from '../../../provisioning/resource-name.js';

/** What {@link computeDriftChanges} compares. */
export interface ComputeDriftChangesArgs {
  resource: ResourceState;
  logicalId: string;
  provider: ResourceProvider;
  /**
   * Where drift names a property its scaler moved (go-to-k/cdkd#7510); absent
   * for a caller with no drift report to explain.
   */
  logger?: Pick<ConsoleLogger, 'info'>;
  /** The baseline to compare, its secret references already resolved by the caller. */
  comparisonBaseline: Record<string, unknown>;
  aws: Record<string, unknown>;
  resolvePrincipalUniqueId: PrincipalUniqueIdResolver;
  readContext?: ReadCurrentStateContext;
  readOnlyPathsLookup?: Promise<readonly string[] | undefined>;
  writeOnlyPathsLookup?: Promise<ReadonlyArray<readonly string[]> | undefined>;
  notComparedPolicyArns?: ReadonlySet<string>;
  /** Compare the record's `properties` even where it holds an observed baseline. */
  againstTemplate?: boolean;
}

/** The property-level differences between the baseline and `aws`, drift's rules applied. */
export async function computeDriftChanges(args: ComputeDriftChangesArgs): Promise<PropertyDrift[]> {
  const {
    resource,
    logicalId,
    provider,
    logger,
    comparisonBaseline,
    aws,
    resolvePrincipalUniqueId,
    readContext,
    readOnlyPathsLookup,
    writeOnlyPathsLookup,
    notComparedPolicyArns,
  } = args;
  const observedBaseline = args.againstTemplate ? undefined : resource.observedProperties;
  const useObserved = observedBaseline !== undefined;
  // Providers can declare state property paths they cannot read back
  // from AWS (e.g. Lambda `Code`, Secrets Manager `SecretString`). The
  // CC-API fallback declares only the members a read handler returns
  // masked (go-to-k/cdkd#8506, `read-masked-members.ts`). The recorded
  // properties are passed so a provider can scope a path to the subset
  // of resources it is actually unreadable for (API Gateway V2
  // `TlsConfig` on a non-private integration, issue #1602).
  const ignorePaths = provider.getDriftUnknownPaths
    ? provider.getDriftUnknownPaths(resource.resourceType, resource.properties ?? {}, {
        noEchoLeaves: resource.noEchoLeaves,
        maskedPropertyFingerprints: resource.maskedPropertyFingerprints,
      })
    : [];
  // Providers can also declare plain-string array paths that are
  // semantically UNORDERED sets (FSx `WindowsConfiguration.Aliases`, ...).
  // The comparator sorts those on BOTH sides, so an AWS-side reorder is
  // not phantom drift. Same CC-API-fallback caveat as ignorePaths above.
  const unorderedPaths = provider.getDriftUnorderedPaths
    ? provider.getDriftUnorderedPaths(resource.resourceType)
    : [];
  // Observed-baseline blind spot (issue #1498): the snapshot is captured
  // per-resource BEFORE dependent sibling resources run, so a parent key
  // that a sibling resource type materializes later (ECS
  // ClusterCapacityProviderAssociations -> Cluster.CapacityProviders,
  // AutoScaling::LifecycleHook -> the ASG's hook list, standalone SG
  // ingress/egress rules) is captured empty and later populated —
  // permanent phantom drift that `--revert` would then destructively
  // strip from AWS. Skip top-level keys the template never declared
  // whose captured value was empty; CFn drift only compares
  // template-declared properties, so this restores parity for exactly
  // that class while keeping detection on undeclared keys captured with
  // a real value (AWS-side defaults a console edit could change). A later
  // update of the parent re-reads such a key with whatever another writer set
  // there; it stays uncompared (go-to-k/cdkd#8255, below). A DECLARED key's
  // sibling-written members are stripped below for every pair in
  // `provisioning/sibling-owned-members.ts` (go-to-k/cdkd#6610).
  // go-to-k/cdkd#8568: the skip is the default only; a key no sibling type
  // writes that AWS now holds a value for is compared (`unsetKeys` below),
  // so an out-of-band tag on an untagged resource is drift.
  // go-to-k/cdkd#6627: an IAM principal's undeclared grant keys are compared
  // on both baselines, so neither skip below applies to them.
  const grantKeys = undeclaredGrantDriftKeys(resource.resourceType, resource.properties);
  // go-to-k/cdkd#6651: keys no other writer fills (an AgentCore runtime's
  // `ResourceConfigurations`, ...) are compared even when captured empty.
  // go-to-k/cdkd#8255: and keys a later in-place re-capture found set by
  // another writer since (`provisioning/undeclared-unset-recapture.ts`).
  const comparedEmpty = undeclaredEmptyComparedDriftKeys(resource.resourceType);
  const observedIgnorePaths = useObserved
    ? [
        ...undeclaredEmptyObservedKeys(observedBaseline!, resource.properties ?? {}, comparedEmpty),
        ...undeclaredWrittenDriftKeys(resource).filter((key) => !comparedEmpty.includes(key)),
      ].filter((key) => !grantKeys.includes(key))
    : [];
  // Issue #1515: AWS renders an IAM principal inside a resource policy as
  // either its ARN or its `AROA…` / `AIDA…` unique id, choosing on its own
  // schedule — so the deploy-time capture and this read can hold two
  // spellings of ONE principal, which is permanent phantom drift `--revert`
  // cannot clear (it writes the recorded form back and AWS re-canonicalizes
  // on write). Canonicalized on BOTH sides, and only for a pair PROVEN
  // equal by an `iam:GetRole` / `GetUser` lookup; anything unresolvable is
  // left alone and still reported. No AWS call unless a unique id is
  // actually present.
  const normalized = await canonicalizePrincipalUniqueIds(
    // go-to-k/cdkd#8456: a baseline captured before the read returned a
    // block compares that block with the live one (`late-read-paths.ts`).
    useObserved
      ? withLateReadPathsHealed(resource, provider, comparisonBaseline, aws)
      : comparisonBaseline,
    aws,
    resolvePrincipalUniqueId
  );
  // Issue #1643: EC2 owns the spelling of a security-group rule's
  // `IpProtocol` — it renames the four protocol NUMBERS it has a name for
  // (`1` -> `icmp`, `6` -> `tcp`, `17` -> `udp`, `58` -> `icmpv6`; measured
  // us-east-1 2026-08-12, ingress AND egress) and lower-cases a name it is
  // given. cdkd records what it SENT, so the baseline and this read are two
  // spellings of ONE protocol — permanent phantom drift `--revert` cannot
  // clear, since it revokes and re-authorizes into the same state. Pure and
  // path-scoped to the security-group types (a blanket rewrite would turn an
  // unrelated `'6'` into `'tcp'`), and applied to BOTH sides so the
  // `properties`-fallback baseline (the user's raw template) normalizes too.
  const protocolNormalized = canonicalizeIpProtocols(
    normalized.baseline,
    normalized.aws,
    resource.resourceType
  );
  // go-to-k/cdkd#6324 / #6328 / #6418 / #6610: a member a SIBLING record of
  // the stack writes onto this resource (a managed policy a sibling
  // `AWS::IAM::ManagedPolicy` attaches, a security-group rule a standalone
  // `SecurityGroupIngress` authorizes, a topic's standalone subscription, a
  // cluster's capacity provider association, ...) is that resource's. It
  // leaves BOTH sides, so a baseline captured after the sibling's write (or
  // before the fix) compares clean; the table lives in
  // `provisioning/sibling-owned-members.ts`.
  const siblingOwnedStripped = stripSiblingOwnedParentMembers(
    resource.resourceType,
    resource.physicalId,
    protocolNormalized.baseline,
    protocolNormalized.aws,
    resource.properties,
    readContext
  );
  // go-to-k/cdkd#8605: a group rule nothing declares that AWS no longer holds
  // (another stack's rule its own deploy revoked) is not a loss to report.
  const siblingStripped = {
    ...siblingOwnedStripped,
    baseline: withoutLostUndeclaredMembers(
      resource.resourceType,
      siblingOwnedStripped.baseline,
      siblingOwnedStripped.aws,
      resource.properties
    ),
  };
  // go-to-k/cdkd#7510: the strip above also gave the baseline the LIVE value
  // of each property a scaler record of the stack (an Application Auto
  // Scaling target, an EC2 Auto Scaling policy) owns at runtime, so it is not
  // drift and `--revert` keeps it. Each one whose value moved is named here.
  const scaledAway = scalingOwnedDifferences(
    protocolNormalized.baseline,
    protocolNormalized.aws,
    scalingOwnedPaths(resource.resourceType, resource.physicalId, resource.properties, readContext)
  );
  if (logger !== undefined && scaledAway.length > 0) {
    const owners = scaledAway
      .map(
        (o) => safeMsg`${formatOwnedPath(o.path)} (set by ${writerLabel(o.owner)}, ${o.ownerType})`
      )
      .join('; ');
    logger.info(
      safeMsg`${logicalId} (${resource.resourceType}): ${owners} — changed at runtime by its scaler, so not reported as drift; --revert keeps the live value.`
    );
  }
  // Issue #1784: the provider's own BOTH-SIDES canonicalizer, for a
  // difference no ignore-path can express — a member of an ARRAY ELEMENT.
  // `calculateResourceDrift` compares arrays wholesale, so the only
  // expressible suppression is the whole array; stripping the AWS-managed
  // member from BOTH bags instead converges an OLD observedProperties
  // record with a NEW readback while keeping the array compared.
  //
  // Position: after the principal (#1515) and IpProtocol (#1643) passes,
  // and necessarily BEFORE the tag-list / id-array / unordered-path passes,
  // which run INSIDE `calculateResourceDrift` — an element strip has to
  // precede the unordered sort or the two sides' canonical sort keys are
  // computed over different member sets and diverge.
  //
  // It rewrites the COMPARISON copies only, so `outcome.awsProperties` —
  // the raw bag `--revert` diffs against — keeps the stripped member. Note
  // `--accept` is NOT symmetric with that: it writes each change's
  // `awsValue`, which comes from these canonicalized bags, so a stripping
  // canonicalizer means `--accept` persists the stripped shape on a path
  // that still drifts. That is the intended direction (state should stop
  // carrying a member the readback no longer reports), but a provider
  // author must know it is a WRITE, not just a comparison filter.
  const canonicalized = provider.canonicalizeDriftProperties
    ? {
        baseline: provider.canonicalizeDriftProperties(
          resource.resourceType,
          siblingStripped.baseline
        ),
        aws: provider.canonicalizeDriftProperties(resource.resourceType, siblingStripped.aws),
      }
    : siblingStripped;
  // Issue #3573: the provider's PAIR canonicalizer, for a rule that reads
  // one side to decide the other -- a readback shape change absorbed only
  // against a baseline written in the legacy shape. After the per-side
  // pass, so it sees the same bags the comparator will. `runRevert`
  // applies it to its desired bag as well.
  const pairCompleted = provider.canonicalizeDriftPair
    ? await provider.canonicalizeDriftPair(
        resource.resourceType,
        canonicalized.baseline,
        canonicalized.aws,
        resource.properties ?? {}
      )
    : canonicalized;
  // go-to-k/cdkd#8845: a member unset on both sides, in the baseline's spelling.
  const pairCanonicalized = provider.spellUnsetAsBaseline
    ? {
        baseline: pairCompleted.baseline,
        aws: provider.spellUnsetAsBaseline(
          resource.resourceType,
          pairCompleted.baseline,
          pairCompleted.aws
        ),
      }
    : pairCompleted;
  // go-to-k/cdkd#8619: a top-level key whose recorded BASELINE value the pair
  // rule rewrote holds what the provider derived from `properties` (Cognito's
  // pre-#7128 leftover factor, #7172), so the re-capture skip below
  // (`undeclaredWrittenKeys`, #8255), which goes by provenance alone, does not
  // hide it. A key recorded empty, or one another writer owns
  // (`ownedIgnorePaths`), stays skipped.
  const pairRewritten = pairRewrittenBaselineKeys(
    canonicalized.baseline,
    pairCanonicalized.baseline,
    pairCanonicalized.aws
  );
  // go-to-k/cdkd#6497: a read's echo of another member (a rotation
  // schedule's `AutomaticallyAfterDays` beside its `ScheduleExpression`) is
  // not configuration. `runRevert` strips its desired bag too.
  const paired = {
    baseline: stripDerivedEchoMembers(
      resource.resourceType,
      pairCanonicalized.baseline,
      resource.properties ?? {}
    ),
    aws: stripDerivedEchoMembers(
      resource.resourceType,
      pairCanonicalized.aws,
      resource.properties ?? {}
    ),
  };
  // Issue #4081: a declared Pattern B name the live one is DERIVED from
  // (the legacy stack-name prefix, a sanitize rewrite) is the same name.
  // Inside this function's `withStackScope`, which the check needs.
  const nameBaseline = canonicalizeDerivedPatternBName(
    resource.resourceType,
    paired.baseline,
    paired.aws
  );
  // go-to-k/cdkd#8224 / #8234: a key the read left out as unset at
  // capture that AWS now holds a value for, and (#8568) an undeclared key
  // recorded empty that AWS now holds a value for and no other resource
  // writes. A Cloud Control read (`readOnlyPathsLookup` marks one) compares
  // every listed key, an SDK provider's read the keys it declares reading.
  // An IAM grant key keeps go-to-k/cdkd#6627's own member-wise rule.
  const unsetKeys = useObserved
    ? unsetKeysForRead(resource.resourceType, resource, paired.aws, {
        ccRead: readOnlyPathsLookup !== undefined,
        provider,
        readOnlyPaths: readOnlyPathsLookup ? ((await readOnlyPathsLookup) ?? []) : [],
      }).filter((key) => !grantKeys.includes(key))
    : [];
  // go-to-k/cdkd#5399: a key the provider says the readback omits at
  // its default is compared even when the observed baseline lacks it,
  // which the comparator's baseline-keys-only top-level walk skips.
  const absentDefaultBaseline = useObserved
    ? withAbsentDefaultKeys(
        withAbsentDefaultKeys(
          nameBaseline,
          paired.aws,
          driftAbsentMeansDefaultKeys(provider, resource.resourceType, resource.properties)
        ),
        paired.aws,
        unsetKeys
      )
    : nameBaseline;
  // go-to-k/cdkd#6627: an undeclared grant key's baseline is "none" plus
  // whatever an earlier capture or `--accept` recorded that AWS still holds,
  // so only a live member nothing recorded is drift (`drift-undeclared-grants.ts`).
  // After the sibling strip, so a same-stack sibling's member is on neither side.
  const grantBaseline = withUndeclaredGrantBaseline(
    absentDefaultBaseline,
    paired.aws,
    grantKeys,
    undeclaredGrantSiblingMembers(
      resource.resourceType,
      resource.physicalId,
      grantKeys,
      resource.properties,
      readContext,
      notComparedPolicyArns
    )
  );
  // go-to-k/cdkd#5736 / #5741: an undeclared key another writer owns
  // (a bucket's NotificationConfiguration) is not compared, whichever
  // baseline is in use. The table names no IAM principal key: those are
  // go-to-k/cdkd#6627's grant keys, compared above.
  // A key a CDK construct's custom resource of the stack writes onto this
  // resource is not compared either (#8568 review).
  const ownedIgnorePaths = [
    ...undeclaredUncomparedDriftKeys(resource.resourceType, resource.properties),
    ...customResourceWrittenDriftKeys(
      resource.resourceType,
      resource.physicalId,
      resource.properties,
      readContext?.siblings
    ),
    ...undeclaredGrantIgnorePaths(grantBaseline, paired.aws, grantKeys),
  ];
  // go-to-k/cdkd#5749: a baseline value a pre-#5737 cdkd recorded by
  // mistake (an event source mapping's `Enabled: false`) is not
  // compared while the template and the live mapping agree on enabled.
  const preFixIgnorePaths = preFixBaselineUncomparedDriftKeys(
    resource.resourceType,
    observedBaseline,
    resource.properties,
    aws
  );
  // go-to-k/cdkd#6485: a read-only position of a Cloud Control model
  // (`UpdateTime`) is not configuration.
  const readOnlyIgnorePaths = readOnlyUncomparedDriftPaths(
    readOnlyPathsLookup ? await readOnlyPathsLookup : undefined,
    resource.properties
  );
  const extraIgnorePaths = [
    // go-to-k/cdkd#8568: an empty-recorded key compared above leaves the skip.
    // go-to-k/cdkd#8619: so does a key the pair rule rewrote.
    ...observedIgnorePaths.filter((key) => !unsetKeys.includes(key) && !pairRewritten.has(key)),
    ...ownedIgnorePaths,
    ...preFixIgnorePaths,
    ...readOnlyIgnorePaths,
  ];
  // go-to-k/cdkd#6854 / #8428: a Cloud Control read never returns a
  // write-only value, so against the template baseline a declared one read
  // as removed (inside a list too: a rule's OIDC `ClientSecret`), and
  // `--json` printed it. Left out of the baseline wherever the read holds
  // nothing there; only without an observed baseline, which is itself a read.
  const writeOnlyPaths =
    !useObserved && writeOnlyPathsLookup ? ((await writeOnlyPathsLookup) ?? []) : [];
  // go-to-k/cdkd#8428: a provider's unknown path through a list (`*`), which
  // the comparator's ignore cannot cross, leaves both sides on any baseline.
  const unreadListPaths = unknownListPaths(ignorePaths);
  let comparedBaseline =
    writeOnlyPaths.length > 0
      ? withoutUnreadWriteOnlyLeaves(grantBaseline, paired.aws, writeOnlyPaths)
      : grantBaseline;
  let comparedAws = paired.aws;
  if (unreadListPaths.length > 0) {
    comparedBaseline = withoutUnreadWriteOnlyLeaves(comparedBaseline, {}, unreadListPaths);
    comparedAws = withoutUnreadWriteOnlyLeaves(comparedAws, {}, unreadListPaths);
  }
  if (!useObserved && resource.provisionedBy === 'cc-api') {
    comparedAws = alignDeclaredElbv2Attributes(
      resource.resourceType,
      comparedBaseline,
      comparedAws
    );
  }
  return calculateResourceDrift(comparedBaseline, comparedAws, {
    ignorePaths: extraIgnorePaths.length ? [...ignorePaths, ...extraIgnorePaths] : ignorePaths,
    unionWalkObjects: useObserved,
    // go-to-k/cdkd#8430: a template's `"604800"` is the read's `604800` at a
    // position the schema types as one scalar.
    sentScalarTypes: useObserved ? undefined : await scalarTypeTreeFor(resource.resourceType),
    unorderedPaths,
    // go-to-k/cdkd#6622: a key added out of band inside a verbatim-echo
    // document is drift on the template-only baseline too.
    unionWalkPaths: verbatimEchoDriftKeys(resource.resourceType),
    // go-to-k/cdkd#6761: an order-significant ARN list (Lambda `Layers`) is
    // not sorted, so `--accept` also records the live order.
    resourceType: resource.resourceType,
    // go-to-k/cdkd#8077: a read-only list-element member the template
    // declares stays compared.
    declaredProperties: resource.properties ?? {},
  });
}

/**
 * The top-level keys whose value differs between `before` and `after`, the
 * baseline ahead of and out of a provider's `canonicalizeDriftPair`
 * (go-to-k/cdkd#8619). A key either side lacks counts when the other holds
 * it. A key `before` holds empty ({@link isCapturedEmpty}) never counts: its
 * skip is for a value another writer fills after the capture (#1498), which a
 * rule completing the baseline from the readback (an ApiGatewayV2 legacy tag
 * list, a Kafka mapping's `ConsumptionMode`) cannot tell apart. Nor does a
 * key whose recorded value differs from `aws`: AWS moved since the capture,
 * so a partial rewrite would expose what another writer set there. Pure.
 */
export function pairRewrittenBaselineKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  aws: Record<string, unknown>
): Set<string> {
  if (before === after) return new Set();
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return new Set(
    [...keys].filter(
      (key) =>
        !isCapturedEmpty(ownValue(before, key)) &&
        isDeepStrictEqual(ownValue(before, key), ownValue(aws, key)) &&
        (hasOwnKey(before, key) !== hasOwnKey(after, key) ||
          !isDeepStrictEqual(ownValue(before, key), ownValue(after, key)))
    )
  );
}

/**
 * The comparison baseline with a Pattern B resource's declared name replaced
 * by the live one, when the live name is what the provider derives from it
 * (issue [#4081](https://github.com/go-to-k/cdkd/issues/4081)).
 *
 * A record with no `observedProperties` compares its TEMPLATE bag, whose
 * `RoleName` / `ManagedPolicyName` / ELBv2 `Name` / ... is the declared name.
 * The IAM and ELBv2 providers create under `generateResourceNameWithFallback`'s
 * output instead, which on a stack deployed with the legacy
 * `--prefix-user-supplied-names` is `<stack>-<name>`: a name difference on
 * every run, and an exit 1, with nothing drifted. {@link derivesPatternBName}
 * decides it under either prefix setting, in the CALLER's `withStackScope`
 * scope, so a live name it does not reproduce (another stack's prefix, a
 * different name) stays reported.
 *
 * Only the COMPARISON copy is rewritten, like the other canonicalizers here:
 * `--accept` writes nothing for a name that no longer differs, and `--revert`
 * sends the live name, which no drifted subtree overlays. Returns `baseline`
 * by identity when nothing applies; the rewrite is onto a null-prototype
 * record, so an own `__proto__` key survives it.
 */
export function canonicalizeDerivedPatternBName(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  if (!hasOwnKey(PATTERN_B_NAME_PROPERTIES, resourceType)) return baseline;
  const property = PATTERN_B_NAME_PROPERTIES[resourceType]!;
  const declared = ownValue(baseline, property);
  const live = ownValue(aws, property);
  if (declared === live || !derivesPatternBName(resourceType, declared, live)) return baseline;
  const out = nullPrototypeRecord();
  for (const [key, value] of Object.entries(baseline)) out[key] = value;
  out[property] = live;
  return out;
}
