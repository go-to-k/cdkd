import { withClusterDecidedValues } from '../../../provisioning/db-cluster-member-baseline.js';
import { withFailedTagCaptureUnread } from '../../../provisioning/unread-keys.js';
import {
  declaredKeysHeldByTemplate,
  withoutKeys,
  withUncapturedKeysUnread,
} from '../../../provisioning/uncaptured-keys.js';
import { isDeepStrictEqual } from 'node:util';
import { mentionsMask } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import {
  type RecordedSecretValues,
  recordPhysicalNameCopy,
  maskSecretsInText,
  spelledKeysOf,
  noEchoLeavesOf,
  isMarkedCoordinate,
} from '../../../deployment/secret-redaction.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import type { StackDriftReport, DriftedOutcome } from './outcome.js';
import { resolveStateSecretExpressions, isDriftSecretRefusal } from './secret-resolution.js';
import { driftBaselineOf, revertPathSegments } from './redaction.js';
import { otherPhysicalIds, stripDerivedEchoMembers } from './baseline-keys.js';
import {
  collectUnresolvedIntrinsicObjects,
  preserveLiveValuesAtUnresolvedTokens,
} from './revert-merge.js';
import {
  overlayLiveAtUncertifiedPaths,
  preserveLiveValuesAtMaskedLeaves,
} from './revert-live-values.js';
import {
  buildRevertNewProperties,
  driftAbsentMeansDefaultKeys,
  withRespelledDocumentsDeclared,
} from './revert-payload.js';
import {
  maskedMemberRevertRefusal,
  withDeclaredWriteOnlyValues,
  writeOnlyLookupFailedReason,
} from './revert-write-only.js';
import { scalarTypeTreeFor } from '../../../provisioning/schema-scalar-coerce.js';
import { sdkRevertFillPaths, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import { createOnlyRevertRefusal } from './revert-create-only.js';
import {
  narrowSdkRouteRevert,
  unsetKeyRevertRefusal,
  withoutOtherMode,
} from './revert-unset-keys.js';
import { elbv2AttributeKeys } from '../../../provisioning/elbv2-attributes-patch.js';
import { getSettledWriteOnlyPropertyPaths } from '../../../provisioning/write-only-properties.js';
import {
  maskedMemberPaths,
  maskedPlaceholderPaths,
} from '../../../provisioning/cloud-control/read-masked-members.js';
import { templateHeldMemberPaths } from '../../../provisioning/cloud-control/send-only-members.js';
import type { RevertTally, RevertDriftedOutcomeArgs } from './revert.js';
import { applyRevertUpdate } from './revert-apply.js';
import { withoutReplacedDefaultEgress } from '../../../provisioning/sg-egress-holders.js';
import { pairRewrittenKeys } from './revert-pair-baseline.js';
import { buildReadCurrentStateContext } from './compare.js';
import { notComparedManagedPolicyArns } from './not-compared-policies.js';
import {
  siblingOwnedRevertDesired,
  undeclaredGrantSiblingMembers,
  stripSiblingOwnedParentMembers,
  withoutLostUndeclaredMembers,
} from '../../../provisioning/sibling-owned-members.js';
import { withUnrecordedMembers } from '../../../provisioning/sibling-owned-members/unrecorded-members.js';
import { wholeComparedPaths } from '../../../analyzer/drift-aws-spellings.js';
import {
  undeclaredGrantDriftKeys,
  withGrantNamesAsAwsSpells,
  withUndeclaredGrantBaseline,
  withoutUndeclaredNoBoundary,
} from '../../../analyzer/drift-undeclared-grants.js';
import { resentRemovalsOf } from './revert-resend-removal.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { withLateReadPathsHealed } from '../../../provisioning/late-read-paths.js';
import { type NestedUnsetRevert, withNestedUnsetCleared } from './revert-nested-unset.js';

export interface ApplyRevertUpdateArgs {
  stackTypes?: ReadonlySet<string>;
  logger: ConsoleLogger;
  tally: RevertTally;
  report: StackDriftReport;
  narrowedByLogicalId: Map<string, Record<string, unknown>>;
  reRecordedByLogicalId: Map<
    string,
    {
      physicalId: string;
      attributes: Record<string, unknown> | undefined;
      sameContentVersions?: ResourceState['sameContentVersions'];
    }
  >;
  settledByRevert: Map<string, ResourceState>;
  /** What failed updates sent, from the journal: a read hides some of it. */
  sentByFailedUpdates: () => Promise<ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>>;
  outcome: DriftedOutcome;
  stateResource: ResourceState;
  provider: ResourceProvider;
  secrets: RecordedSecretValues;
  revertBaseline: Record<string, unknown>;
  newProperties: Record<string, unknown>;
  routedThroughCloudControl?: boolean;
  pairRewritten?: Record<string, unknown>;
  nestedWithheld?: NestedUnsetRevert['withheld'];
  writeOnlyGaps?: {
    resolved: Record<string, unknown>;
    names: readonly string[];
    paths: ReadonlyArray<readonly string[]>;
    unreadable: ReadonlyArray<readonly string[]>;
  };
}

export async function revertDriftedOutcome(args: RevertDriftedOutcomeArgs): Promise<void> {
  const {
    logger,
    tally,
    report,
    scope,
    revertSecretResolvers,
    revertProducerRegions,
    narrowedByLogicalId,
    reRecordedByLogicalId,
    settledByRevert,
    outcome,
  } = args;
  const stateResource = report.state.resources[outcome.logicalId];
  if (!stateResource) {
    tally.totalFailed++;
    logger.error(
      `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
        `resource missing from state; skipped.`
    );
    return;
  }
  // Keep even though detection excludes these: a marked record's `properties` may hold a wrong
  // literal that would overwrite a live secret.
  if (stateResource.observedBaselineRefused === true) {
    tally.totalUnresolvable++;
    logger.warn(
      `  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
        `NOT reverted — a 'cdkd import' run refused to capture this resource's ` +
        `observed-properties baseline, so the only baseline available is its recorded ` +
        `properties, which the refusal already found untrustworthy. Reverting from them ` +
        `could overwrite a live value (a resolved secret among them) with a placeholder ` +
        `the deployed stack never used. ` +
        safeMsg`${
          refusedBaselineRemedy(stateResource) ??
          'Deploy a change to this resource to restore a baseline first.'
        }`
    );
    return;
  }
  if (args.writeOnlyLookupFailed) {
    tally.totalUnresolvable++;
    logger.warn(
      safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ${writeOnlyLookupFailedReason(outcome.resourceType)}`
    );
    return;
  }
  if (args.createOnlyDrift.length > 0) {
    tally.totalUnsupported++;
    const refusal = createOnlyRevertRefusal(
      outcome.resourceType,
      outcome.logicalId,
      args.createOnlyDrift
    );
    logger.warn(
      safeMsg`  ⊘ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): could not revert — ${refusal.message}`
    );
    return;
  }
  if (args.unsetKeys !== undefined && args.unsetKeys.refused.length > 0) {
    tally.totalUnsupported++;
    logger.warn(
      safeMsg`  ⊘ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): could not revert — ${unsetKeyRevertRefusal(args.unsetKeys.refused, args.unsetKeys.irreversible)}`
    );
    return;
  }
  const { provider, provisionedBy } = scope.registry.getProviderFor({
    resourceType: outcome.resourceType,
    provisionedBy: stateResource.provisionedBy,
  });
  // Secret references must be re-resolved: state stores `{{resolve:...}}`, which would be written
  // to AWS literally.
  const secrets: RecordedSecretValues = new Map();
  for (const id of otherPhysicalIds(report.state.resources, outcome.logicalId)) {
    recordPhysicalNameCopy(secrets, id);
  }
  const providerKeys = new Set(outcome.providerKeys);
  const revertBaseline = withoutKeys(
    driftBaselineOf(
      withUncapturedKeysUnread(
        withFailedTagCaptureUnread(stateResource, outcome.awsProperties),
        outcome.awsProperties
      )
    ),
    providerKeys
  );
  const templateKeys = new Set(
    declaredKeysHeldByTemplate(
      withFailedTagCaptureUnread(stateResource, outcome.awsProperties),
      outcome.awsProperties
    ).filter((key) => !providerKeys.has(key))
  );
  const unresolvedTokens = new Set<string>();
  const noteUnresolved = (tokens: string[]): void => {
    for (const token of tokens) unresolvedTokens.add(token);
  };
  let desiredProperties: Record<string, unknown>;
  let pairRewritten: Record<string, unknown> = {};
  let replacedDefaultEgress: Record<string, unknown> = {};
  let resolvedDeclared: Record<string, unknown>;
  try {
    desiredProperties = await resolveStateSecretExpressions(
      revertBaseline,
      revertSecretResolvers,
      secrets,
      {
        onUnresolved: noteUnresolved,
        logicalId: outcome.logicalId,
        consumerRegion: report.region,
        record: stateResource,
        observed: stateResource.observedProperties !== undefined,
        producerRegions: revertProducerRegions,
      }
    );
    resolvedDeclared = desiredProperties;
    if (stateResource.observedProperties !== undefined) {
      resolvedDeclared = await resolveStateSecretExpressions(
        stateResource.properties ?? {},
        revertSecretResolvers,
        secrets,
        {
          onUnresolved: noteUnresolved,
          logicalId: outcome.logicalId,
          consumerRegion: report.region,
          record: stateResource,
          producerRegions: revertProducerRegions,
        }
      );
    }
    desiredProperties = withLateReadPathsHealed(
      stateResource,
      provider,
      desiredProperties,
      outcome.awsProperties
    );
    if (stateResource.observedProperties !== undefined) {
      const sendOnly = new Set(provider.getDriftSendOnlyPaths?.(outcome.resourceType) ?? []);
      const stale = (
        provider.getDriftUnknownPaths?.(outcome.resourceType, stateResource.properties ?? {}) ?? []
      ).filter((p) => sendOnly.has(p));
      desiredProperties = withoutUnreadWriteOnlyLeaves(
        desiredProperties,
        {},
        stale.map((p) => p.split('.'))
      );
    }
  } catch (err) {
    tally.totalUnresolvable++;
    logger.error(
      `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
        (isDriftSecretRefusal(err)
          ? `refused to re-resolve a dynamic reference this resource's state records — `
          : `could not re-resolve the dynamic reference(s) this resource's state records — `) +
        `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
    );
    return;
  }
  const unrevertablePaths = outcome.changes
    .map((c) => c.path)
    .filter((path) => mentionsMask(path.split('.', 1)[0] ?? ''));
  // Keep before the warnings and preserve passes.
  const driftedTopLevelKeys = new Set<string>();
  for (const change of outcome.changes) {
    const topLevelKey = change.path.split('.', 1)[0];
    if (topLevelKey) driftedTopLevelKeys.add(topLevelKey);
  }
  const held = collectUnresolvedIntrinsicObjects(desiredProperties, driftedTopLevelKeys);
  // A readback can hold a real `Ref` / `Fn::*` key, so in an observed baseline only the record's own
  // intrinsic, where AWS holds none, is unresolved. By value: a list's order can differ.
  if (stateResource.observedProperties !== undefined && held.size > 0) {
    const inAws = collectUnresolvedIntrinsicObjects(
      outcome.awsProperties ?? {},
      driftedTopLevelKeys
    );
    const spelled = (values: Iterable<unknown>): Set<string> =>
      new Set([...values].map((value) => JSON.stringify(value)));
    const template = spelled(
      collectUnresolvedIntrinsicObjects(resolvedDeclared, driftedTopLevelKeys).values()
    );
    const real = spelled(inAws.values());
    for (const [path, value] of held) {
      const text = JSON.stringify(value);
      const isData = isDeepStrictEqual(
        Object.keys(inAws.get(path) ?? {}),
        Object.keys(value as object)
      );
      if (!template.has(text) || real.has(text) || isData) held.delete(path);
    }
  }
  const intrinsicObjectPaths = [...held.keys()].sort();
  if (intrinsicObjectPaths.length > 0) {
    tally.totalUnresolvable++;
    logger.error(
      `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
        `refused to revert ` +
        `${maskSecretsInText(intrinsicObjectPaths.join(', '), secrets)} — the recorded ` +
        `baseline holds an unresolved CloudFormation intrinsic there (e.g. Fn::Join, ` +
        `Ref), which cdkd cannot resolve outside a deploy; writing it would set the ` +
        `live property to the raw intrinsic object instead of its value. Run ` +
        `${proseQuoted(cdkdRemedy('cdkd deploy'))} for this stack — the deploy resolves the template and records ` +
        `a resolvable baseline — then re-run the revert if drift remains.`
    );
    return;
  }
  if (unrevertablePaths.length > 0) {
    logger.warn(
      `  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): cannot ` +
        `revert ${maskSecretsInText(unrevertablePaths.join(', '), secrets)} — cdkd cannot ` +
        `name the property, so it is left as AWS has it. ROTATE the secret that leaked ` +
        `into the property name.`
    );
  }
  if (unresolvedTokens.size > 0) {
    logger.warn(
      `  ! [revert] ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
        `cdkd cannot resolve ` +
        `${maskSecretsInText([...unresolvedTokens].join(', '), secrets)} — a property ` +
        `whose WHOLE value is one of these tokens is left UNCHANGED by this revert when ` +
        `cdkd can pair its position against AWS's report (a list element by an identity ` +
        `field, or by its list's own unchanged literal values); a token EMBEDDED in a ` +
        `longer string is left unchanged the same way when the rest of that string is ` +
        `exactly what AWS holds. Where it cannot pair or match, the token is written ` +
        `literally, exactly as 'cdkd deploy' does, so a resolved value AWS holds there ` +
        `is overwritten.`
    );
  }
  let newProperties: Record<string, unknown>;
  let nestedWithheld: NestedUnsetRevert['withheld'] = [];
  try {
    const siblingContext = buildReadCurrentStateContext(
      report.state,
      outcome.logicalId,
      report.crossStackWriters?.siblings
    );
    desiredProperties = withClusterDecidedValues(
      outcome.resourceType,
      stateResource.properties,
      desiredProperties,
      outcome.awsProperties,
      siblingContext.siblings
    );
    // Project grants against the readback without sibling members (Cloud Control reads are
    // unfiltered); the sibling pass restores them.
    const grantKeys = undeclaredGrantDriftKeys(outcome.resourceType, stateResource.properties);
    const grantLive =
      grantKeys.length === 0
        ? outcome.awsProperties
        : stripSiblingOwnedParentMembers(
            outcome.resourceType,
            stateResource.physicalId,
            desiredProperties,
            outcome.awsProperties,
            stateResource.properties,
            siblingContext
          ).aws;
    const noBoundary = withoutUndeclaredNoBoundary(
      withUndeclaredGrantBaseline(
        withGrantNamesAsAwsSpells(outcome.resourceType, desiredProperties, outcome.awsProperties),
        grantLive,
        grantKeys,
        undeclaredGrantSiblingMembers(
          outcome.resourceType,
          stateResource.physicalId,
          grantKeys,
          stateResource.properties,
          siblingContext,
          notComparedManagedPolicyArns(report.state.resources, report.outcomes)
        )
      ),
      grantKeys
    );
    desiredProperties = noBoundary.desired;
    const healed = withoutReplacedDefaultEgress(
      outcome.resourceType,
      stateResource.physicalId,
      stateResource.observedProperties ?? {},
      stateResource.properties,
      siblingContext,
      outcome.awsProperties
    );
    if (healed !== (stateResource.observedProperties ?? healed)) {
      replacedDefaultEgress = { SecurityGroupEgress: healed['SecurityGroupEgress'] };
    }
    desiredProperties = siblingOwnedRevertDesired(
      outcome.resourceType,
      stateResource.physicalId,
      desiredProperties,
      outcome.awsProperties,
      stateResource.properties,
      siblingContext
    );
    const unrecorded = withUnrecordedMembers(
      outcome.resourceType,
      desiredProperties,
      outcome.awsProperties,
      resolvedDeclared
    );
    desiredProperties = unrecorded.desired;
    desiredProperties = withoutLostUndeclaredMembers(
      outcome.resourceType,
      desiredProperties,
      outcome.awsProperties,
      stateResource.properties
    );
    if (provider.canonicalizeDriftPair) {
      const uncanonicalized = desiredProperties;
      const pairedOf = async (bag: Record<string, unknown>): Promise<Record<string, unknown>> =>
        (
          await provider.canonicalizeDriftPair!(
            outcome.resourceType,
            bag,
            outcome.awsProperties,
            stateResource.properties ?? {},
            stateResource
          )
        ).baseline;
      desiredProperties = await pairedOf(uncanonicalized);
      if (templateKeys.size > 0) {
        // A provider tells an older release's baseline by the keys it lacks.
        const recorded = await pairedOf(withoutKeys(uncanonicalized, templateKeys));
        const isTemplateKey = ([key]: [string, unknown]): boolean => templateKeys.has(key);
        desiredProperties = {
          ...withoutKeys(recorded, templateKeys),
          ...Object.fromEntries(Object.entries(desiredProperties).filter(isTemplateKey)),
        };
      }
      pairRewritten = pairRewrittenKeys(
        uncanonicalized,
        desiredProperties,
        stateResource.observedProperties,
        outcome.changes.map((change) => change.path)
      );
    }
    desiredProperties = stripDerivedEchoMembers(
      outcome.resourceType,
      desiredProperties,
      stateResource.properties ?? {},
      { isSent: true }
    );
    const resetByValue = args.unsetKeys?.resetByValue ?? {};
    if (Object.keys(resetByValue).length > 0) {
      desiredProperties = { ...desiredProperties };
      for (const [key, value] of Object.entries(resetByValue)) {
        if (!Object.hasOwn(desiredProperties, key)) desiredProperties[key] = value;
      }
    }
    // The comparison reports an undeclared tunnel option against a template baseline too.
    if (
      stateResource.observedProperties !== undefined ||
      outcome.resourceType === 'AWS::EC2::VPNConnection'
    ) {
      const nested = withNestedUnsetCleared(
        provisionedBy === 'cc-api' ? 'cc-api' : 'sdk',
        outcome.resourceType,
        {
          desired: desiredProperties,
          live: outcome.awsProperties,
          declared: stateResource.properties ?? {},
        },
        outcome.resourceType === 'AWS::EC2::VPNConnection'
          ? outcome.changes
          : outcome.changes.filter((change) => !templateKeys.has(change.path.split('.', 1)[0]!))
      );
      desiredProperties = nested.desired;
      nestedWithheld = nested.withheld;
    }
    nestedWithheld = [...nestedWithheld, ...unrecorded.withheld];
    const resentRemovals = resentRemovalsOf(outcome);
    if (resentRemovals.length > 0) {
      desiredProperties = Object.fromEntries(
        Object.entries(desiredProperties).filter(([key]) => !resentRemovals.includes(key))
      );
      nestedWithheld = nestedWithheld.filter(
        ({ path }) => !resentRemovals.includes(path.split('.', 1)[0] ?? '')
      );
    }
    // Strip only undeclared-only echoes here: the overlay can hold a restored member beside a live
    // one, which a pair rule would drop.
    let overlaid = stripDerivedEchoMembers(
      outcome.resourceType,
      buildRevertNewProperties(outcome.changes, desiredProperties, outcome.awsProperties, {
        preserveUntemplated: stateResource.observedProperties === undefined || templateKeys,
        // ELBv2 merges these lists by key; copying in unowned entries could undo a change
        // made after detection.
        verbatimKeys: [
          ...wholeComparedPaths(outcome.resourceType, stateResource.properties ?? {}),
          ...(provisionedBy === 'cc-api' ? elbv2AttributeKeys(outcome.resourceType) : []),
        ],
        absentMeansDefault:
          stateResource.observedProperties === undefined
            ? noBoundary.absent
            : [
                ...driftAbsentMeansDefaultKeys(
                  provider,
                  outcome.resourceType,
                  stateResource.properties
                ),
                ...noBoundary.absent,
                ...(args.unsetKeys?.reset ?? []),
                ...resentRemovals,
              ],
      }),
      stateResource.properties ?? {},
      { undeclaredOnlyRules: true, isSent: true }
    );
    if (provisionedBy === 'sdk' && outcome.resourceType === 'AWS::EC2::Route') {
      overlaid = narrowSdkRouteRevert(
        stateResource,
        outcome.changes,
        overlaid,
        outcome.awsProperties
      );
    }
    if (provisionedBy === 'sdk') {
      overlaid = withoutOtherMode(
        outcome.resourceType,
        stateResource,
        outcome.changes,
        overlaid,
        outcome.awsProperties
      );
    }
    const certifiedOverlay = overlayLiveAtUncertifiedPaths(
      overlaid,
      [
        ...outcome.uncertifiedPaths,
        ...(outcome.noEchoParameterPaths ?? []),
        ...(outcome.derivedSecretPaths ?? []),
      ],
      outcome.awsProperties,
      desiredProperties,
      secrets,
      new Set(outcome.changes.map((change) => change.path.split('.', 1)[0] ?? '')),
      spelledKeysOf(stateResource.properties ?? {})
    );
    const tokenPreserved =
      unresolvedTokens.size > 0
        ? preserveLiveValuesAtUnresolvedTokens(
            certifiedOverlay,
            outcome.awsProperties,
            unresolvedTokens,
            secrets,
            outcome.resourceType
          )
        : certifiedOverlay;
    const maskPreserved = preserveLiveValuesAtMaskedLeaves(
      tokenPreserved,
      outcome.awsProperties,
      secrets,
      certifiedOverlay,
      spelledKeysOf(stateResource.properties ?? {}),
      outcome.resourceType
    );
    if (maskPreserved.unpreservablePaths.length > 0) {
      tally.totalUnresolvable++;
      const marked = noEchoLeavesOf(stateResource);
      if (
        marked !== undefined &&
        maskPreserved.unpreservablePaths.every((path) =>
          isMarkedCoordinate(revertPathSegments(path), marked)
        )
      ) {
        const refusedPaths = maskSecretsInText(
          maskPreserved.unpreservablePaths.join(', '),
          secrets
        );
        logger.error(
          safeMsg`  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): refused to revert ${refusedPaths} — a NoEcho template parameter feeds it, the recorded baseline holds only the redaction mask there, and AWS reports nothing to preserve, so cdkd has no value it may write. Deploy the stack with the parameter's value to set it.`
        );
        return;
      }
      const markedRefused =
        marked === undefined
          ? []
          : maskPreserved.unpreservablePaths.filter((path) =>
              isMarkedCoordinate(revertPathSegments(path), marked)
            );
      const markedAmong = markedRefused.length > 0;
      const markedPaths = maskSecretsInText(markedRefused.join(', '), secrets);
      logger.error(
        `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
          `refused to revert ` +
          `${maskSecretsInText(maskPreserved.unpreservablePaths.join(', '), secrets)} — the recorded ` +
          `baseline holds only the redaction mask there, and AWS reports nothing to ` +
          `preserve, so cdkd has no value it may write. ` +
          `${markedAmong ? `Where a NoEcho template parameter feeds a path (${markedPaths}), deploy the stack with the parameter's value to set it. For the other paths, four` : 'Four'} causes leave such a mask, and ` +
          `the record does not say which: a NoEcho custom-resource value (force that ` +
          `custom resource to update — change one of its properties, e.g. a nonce — and ` +
          `re-deploy, so its handler runs again and supplies the value); the Fn::Base64 ` +
          `encoding of a secret value, which cdkd never records (deploy a change to this ` +
          `resource, which sends it the encoded value again); two secret values that ` +
          `overlap inside the value, which no single reference renders (change the ` +
          `property, or rotate one of the secrets, so that they no longer overlap, and ` +
          `deploy that change); or a readback position cdkd ` +
          `could not certify when the baseline was captured (deploy a change to this ` +
          `resource, so its baseline is re-captured). A re-deploy that leaves this resource ` +
          `unchanged sends it nothing, so it resolves this refusal for none of them.`
      );
      return;
    }
    // Must run after every preserve pass: Cloud Control's read-modify-write needs template values
    // at write-only and masked positions.
    const masked = provisionedBy === 'cc-api' ? maskedMemberPaths(outcome.resourceType) : [];
    const writeOnly = withDeclaredWriteOnlyValues(
      maskPreserved.properties,
      resolvedDeclared,
      provisionedBy === 'cc-api' ? args.writeOnlyResend : [],
      templateHeldMemberPaths(outcome.resourceType),
      await scalarTypeTreeFor(outcome.resourceType),
      outcome.resourceType
    );
    const placeholders = maskedPlaceholderPaths(outcome.resourceType, writeOnly.properties);
    if (masked.length > 0 && placeholders.length > 0) {
      tally.totalUnresolvable++;
      logger.error(
        safeMsg`  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): refused to revert — ${maskedMemberRevertRefusal(placeholders, 'unresolved')}`
      );
      return;
    }
    newProperties = withRespelledDocumentsDeclared(
      outcome.resourceType,
      writeOnly.properties,
      resolvedDeclared,
      outcome.changes
    );
    if (writeOnly.wholesale.length > 0) {
      logger.warn(
        safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): sent the ` +
          safeMsg`template's whole value of ${maskSecretsInText(writeOnly.wholesale.join(', '), secrets)} — ` +
          `its list items could not be matched to the template's one by one, so items an ` +
          `'--accept' changed there go back to the template, as a deploy would send them.`
      );
    }
    if (writeOnly.skipped.length > 0) {
      logger.warn(
        safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): could not ` +
          `send the template's write-only fields of ` +
          safeMsg`${maskSecretsInText(writeOnly.skipped.join(', '), secrets)} — a reference there did ` +
          `not resolve, or its list elements could not be matched to the template's. Cloud ` +
          `Control may refuse this update, or apply defaults there.`
      );
    }
  } catch (err) {
    tally.totalFailed++;
    logger.error(
      `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
        `could not build the revert payload — ` +
        `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
    );
    return;
  }
  // Keep the resolved secrets bound for the whole update so provider log lines are masked; do not
  // use `withCurrentResourceSecrets`.
  const unknown =
    provider.getDriftUnknownPaths?.(outcome.resourceType, stateResource.properties ?? {}) ?? [];
  await withPrintingSecrets(secrets, () =>
    applyRevertUpdate({
      stackTypes: args.stackTypes,
      logger,
      tally,
      report,
      narrowedByLogicalId,
      reRecordedByLogicalId,
      settledByRevert,
      sentByFailedUpdates: args.sentByFailedUpdates,
      outcome,
      stateResource,
      provider,
      secrets,
      revertBaseline,
      newProperties,
      routedThroughCloudControl: provisionedBy === 'cc-api',
      pairRewritten: { ...replacedDefaultEgress, ...pairRewritten },
      nestedWithheld,
      ...(provisionedBy !== 'cc-api' &&
        args.writeOnlyResend.length > 0 && {
          writeOnlyGaps: {
            resolved: resolvedDeclared,
            names: args.writeOnlyResend,
            paths: sdkRevertFillPaths(
              getSettledWriteOnlyPropertyPaths(outcome.resourceType),
              unknown,
              provider.getDriftSendOnlyPaths?.(outcome.resourceType) ?? []
            ),
            unreadable: unknown.map((p) => p.split('.')),
          },
        }),
    })
  );
}
