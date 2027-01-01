import { sentAsRead } from '../../../provisioning/cloud-control/kms-key-spelling.js';
import { stripRedactedSiblingMembers } from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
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
import {
  observedMaskedLeavesOf,
  treesOfTexts,
  secretReferenceTest,
  withNoEchoMasked,
  snapshotForDrift,
} from '../../../deployment/secret-redaction/off-template-echo.js';
import {
  movedSecretTest,
  propertiesWithMovedSecrets,
  recordedProperty,
} from '../../../deployment/secret-redaction/moved-secret.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import { provenPublicValue } from '../../../deployment/secret-redaction/mask-only.js';
import { RENDERED_DEFINITION_KEYS } from '../../../deployment/secret-redaction/redact-path/definition.js';
import {
  definitionSecretBreaksOut,
  editedDefinitionTest,
  strayDefinitionTextTest,
} from '../../../deployment/secret-redaction/rendered-definition.js';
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
  driftBaselineOf,
  partitionHiddenDefinitionChanges,
  partitionNoEchoParameterChanges,
  partitionMaskedEchoChanges,
  partitionDerivedSecretChanges,
  partitionUncertifiedBaselineChanges,
  partitionPlacedMaskChanges,
  redactDriftChanges,
} from './redaction.js';
import {
  unreadAtCaptureOf,
  unreadElementsAtCaptureOf,
  withFailedTagCaptureUnread,
  withUnreadFromBaseline,
} from '../../../provisioning/unread-keys.js';
import {
  keysProviderCompletes,
  withUncapturedKeysUnread,
  withoutKeys,
} from '../../../provisioning/uncaptured-keys.js';
import { writeOnlyDriftPaths } from './baseline-keys.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { neverReadPathsOf } from '../../../provisioning/never-read-paths.js';
import { getSettledWriteOnlyPropertyPaths } from '../../../provisioning/write-only-properties.js';
import { withholdUnexplained } from './withheld-members.js';
import { withKnownReferenceValues } from './known-references.js';
import { alignMapKeys } from '../../../analyzer/drift-map-keys.js';

interface CompareDriftReadbackArgs {
  region: string;
  stackName?: string;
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
  readContext?: ReadCurrentStateContext;
  readOnlyPathsLookup?: Promise<readonly string[] | undefined>;
  writeOnlyPathsLookup?: Promise<ReadonlyArray<readonly string[]> | undefined>;
  notComparedPolicyArns?: ReadonlySet<string>;
  unreadableWriterStacks?: readonly string[];
  ownStackResources?: Readonly<Record<string, ResourceState>>;
}

export async function compareDriftReadback(args: CompareDriftReadbackArgs): Promise<void> {
  const {
    region,
    stackName,
    resolvePrincipalUniqueId,
    outcomes,
    logger,
    secretResolvers,
    producerRegions,
    stackSecretNames,
    logicalId,
    provider,
    secrets,
    printing,
    aws: awsRead,
    readContext,
    readOnlyPathsLookup,
    writeOnlyPathsLookup,
    notComparedPolicyArns,
    unreadableWriterStacks = [],
    ownStackResources,
  } = args;
  const publicTokens = new Set([region, ...(stackName === undefined ? [] : [stackName])]);
  const tagsChecked = withFailedTagCaptureUnread(args.resource, awsRead);
  const captured = withUncapturedKeysUnread(tagsChecked, awsRead);
  const {
    compared: resource,
    shown: maskedRecord,
    isHidden,
  } = snapshotForDrift(captured, publicTokens);
  // Walk the union of keys only for an observed baseline; against `properties`, AWS defaults would
  // be false drift.
  const useObserved = resource.observedProperties !== undefined;
  const baseline = driftBaselineOf(resource);
  const secretPaths: SecretPathSet = new Set<string>();
  // Offline fallback if resolution fails; it over-masks on purpose rather than print a secret.
  const seededSecretPaths: SecretPathSet = new Set<string>();
  collectDynamicReferencePaths(baseline, seededSecretPaths);
  if (useObserved) collectDynamicReferencePaths(resource.properties ?? {}, seededSecretPaths);
  // Keep separate from `secretPaths`, which also drops absent leaves: that would lose mask drift
  // and the `--revert` refusal of `***`.
  const maskSecretPaths: SecretPathSet = new Set<string>();
  collectSecretMaskPaths(baseline, maskSecretPaths);
  if (useObserved) collectSecretMaskPaths(resource.properties ?? {}, maskSecretPaths);
  const unresolvedTokens = new Set<string>();
  const noteUnresolved = (tokens: string[]): void => {
    for (const token of tokens) unresolvedTokens.add(token);
  };
  let comparisonBaseline = baseline;
  let resolvedProperties: Record<string, unknown> = resource.properties ?? {};
  let secretResolutionFailed = false;
  try {
    comparisonBaseline = await resolveStateSecretExpressions(baseline, secretResolvers, secrets, {
      secretPaths,
      onUnresolved: noteUnresolved,
      logicalId,
      consumerRegion: region,
      record: resource,
      observed: useObserved,
      producerRegions,
    });
    // Also resolve `properties` into the same map, so a secret the observed baseline lacks is
    // still redacted.
    if (useObserved) {
      resolvedProperties = await resolveStateSecretExpressions(
        resource.properties ?? {},
        secretResolvers,
        secrets,
        {
          secretPaths,
          onUnresolved: noteUnresolved,
          logicalId,
          consumerRegion: region,
          record: resource,
          producerRegions,
        }
      );
    }
  } catch (err) {
    // A failed lookup must not abort the run: skip this resource's secret paths, and clear the
    // partial value map.
    secretResolutionFailed = true;
    comparisonBaseline = baseline;
    const refused = isDriftSecretRefusal(err);
    logger.warn(
      `${logicalId} (${resource.resourceType}): ` +
        (refused
          ? `refused to resolve a dynamic reference this resource's state records, so its ` +
            `secret-bearing properties are NOT compared — `
          : `could not resolve the dynamic reference(s) this resource's state records, so ` +
            `its secret-bearing properties are NOT compared — `) +
        // Mask before clearing the map: the external error text can hold an already resolved
        // plaintext.
        `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
    );
    // Log-only values survive `clear()`, so later warnings and debug stacks stay masked.
    for (const plaintext of secrets.keys()) recordLogOnlyValue(secrets, plaintext);
    secrets.clear();
  }
  if (unresolvedTokens.size > 0) {
    // Keep the revert clause conditional: an embedded token is preserved only if the rest of the
    // string matches AWS.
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
  // A failed tag capture and an accepted removal of every tag leave the same record.
  const unreadNow = new Set([
    ...(readContext?.unreadKeys ?? []),
    ...unreadElementsAtCaptureOf(resource),
    ...(tagsChecked.observedProperties !== args.resource.observedProperties ? ['Tags'] : []),
  ]);
  const unreadBefore = unreadAtCaptureOf(resource);
  // `--revert` and `--accept` address the read by the keys of the resolved baseline.
  const aws = alignMapKeys(
    resource.resourceType,
    comparisonBaseline,
    withUnreadFromBaseline(awsRead, comparisonBaseline, unreadNow)
  );
  const shared = {
    resource,
    logicalId,
    provider,
    aws,
    resolvePrincipalUniqueId,
    ...(readContext && { readContext }),
    ...(readOnlyPathsLookup && { readOnlyPathsLookup }),
    ...(writeOnlyPathsLookup && { writeOnlyPathsLookup }),
    ...(notComparedPolicyArns && { notComparedPolicyArns }),
    ...(ownStackResources && { ownStackResources }),
  };
  const sentKeys = new Set(
    unreadBefore.filter((key) => hasOwnKey(resource.properties ?? {}, key) && !unreadNow.has(key))
  );
  const notedUnread = unreadAtCaptureOf(tagsChecked);
  const completedKeys = useObserved
    ? await keysProviderCompletes(
        provider,
        resource,
        withoutKeys(baseline, sentKeys),
        aws,
        [...sentKeys].filter((key) => !notedUnread.includes(key))
      )
    : [];
  const topLevelKey = (change: PropertyDrift): string =>
    String(change.keys?.[0] ?? change.path.split(/[.[]/, 1)[0]);
  const asRead = (sent: Record<string, unknown>): Record<string, unknown> =>
    sentAsRead(resource.resourceType, resource.physicalId, sent, aws);
  const compared = await computeDriftChanges({
    ...shared,
    logger,
    // Without them: a provider tells an older release's baseline by the keys it lacks.
    comparisonBaseline: useObserved
      ? withoutKeys(comparisonBaseline, sentKeys)
      : asRead(comparisonBaseline),
    recordedBaseline: withoutKeys(baseline, sentKeys),
  });
  const againstTemplate =
    sentKeys.size === 0
      ? []
      : await computeDriftChanges({
          ...shared,
          againstTemplate: true,
          comparisonBaseline: asRead(
            secretResolutionFailed ? (resource.properties ?? {}) : resolvedProperties
          ),
          recordedBaseline: resource.properties ?? {},
          ...(readOnlyPathsLookup && {
            writeOnlyPathsLookup: writeOnlyDriftPaths(resource.resourceType),
          }),
        });
  // A provider that completes a key compares members only AWS holds too, but may complete it from a
  // default or from AWS: it decides only where it reports all that the template does.
  const providerKeys = new Set(
    completedKeys.filter((key) => {
      const paths = new Set(
        compared.filter((change) => topLevelKey(change) === key).map(({ path }) => path)
      );
      return (
        paths.size > 0 &&
        againstTemplate.every((change) => topLevelKey(change) !== key || paths.has(change.path))
      );
    })
  );
  const isTemplateKey = (key: string): boolean => sentKeys.has(key) && !providerKeys.has(key);
  const allCompared = [
    ...compared.filter((change) => {
      const key = topLevelKey(change);
      return (
        !isTemplateKey(key) &&
        // Nothing says what AWS held at a key no one declared and the capture could not read.
        (change.stateValue !== undefined || providerKeys.has(key) || !unreadBefore.includes(key))
      );
    }),
    ...againstTemplate.filter((change) => isTemplateKey(topLevelKey(change))),
  ];
  const unreadKeys = [
    ...new Set([
      ...unreadNow,
      ...unreadBefore.filter((key) => !hasOwnKey(resource.properties ?? {}, key)),
    ]),
  ].sort();
  const changes = await withUnsettledRecordChanges({
    resource,
    provider,
    aws: stripRedactedSiblingMembers(
      resource.resourceType,
      resource.physicalId,
      {},
      aws,
      resource.properties,
      readContext
    ).aws,
    changes: allCompared,
  });
  // Partition masks, then redact, before deciding clean/drifted: redaction masks AWS values and
  // can drop changes.
  const strayTests = new Map(
    [
      ...RENDERED_DEFINITION_KEYS,
      ...treesOfTexts(resource.properties ?? {}, aws, secretReferenceTest()),
    ].map((key) => [
      key,
      strayDefinitionTextTest(
        key,
        { properties: resource.properties ?? {}, isObserved: useObserved },
        baseline,
        {
          baseline: comparisonBaseline,
          properties: useObserved ? resolvedProperties : comparisonBaseline,
        },
        aws,
        secretReferenceTest()
      ),
    ])
  );
  const keysOf = (change: PropertyDrift): readonly string[] =>
    change.keys ?? change.path.split('.');
  const declared = withNoEchoMasked({
    properties: resource.properties ?? {},
    noEchoLeaves: resource.noEchoLeaves,
  });
  const maskedLeaves = useObserved ? observedMaskedLeavesOf(maskedRecord) : undefined;
  const movedRecord = {
    baseline: !useObserved
      ? declared
      : maskedRecord === resource
        ? baseline
        : driftBaselineOf(maskedRecord),
    isTemplate: !useObserved,
    maskedLeaves,
    resolved: withKnownReferenceValues(baseline, comparisonBaseline, {
      record: resource,
      secrets,
      use: 'print',
    }),
    properties: declared,
    publicTokens,
    neverRead: neverReadPathsOf(provider, resource.resourceType, resource.properties),
  };
  const provenPublic = (token: string): string | undefined => provenPublicValue(secrets, token);
  const moved = movedSecretTest(movedRecord, aws, secretReferenceTest(provenPublic));
  // Without a snapshot, an accept starts one from all that AWS returned.
  const recordedInstead = useObserved
    ? []
    : propertiesWithMovedSecrets(aws, moved)
        .filter((key) => moved.isLost(key))
        .map((key) => [key, recordedProperty(key, movedRecord)] as const);
  const isStray = (change: PropertyDrift): boolean => {
    const key = keysOf(change)[0]!;
    const inDefinition = strayTests.get(key);
    return inDefinition
      ? inDefinition(change.stateValue, change.awsValue)
      : moved.value(keysOf(change), change.awsValue) || isHidden(key, change.awsValue);
  };
  const isStrayName = (top: string, name: string): boolean =>
    strayTests.get(top)?.key(name) ?? moved.name(top, name);
  const isEditedPath = editedDefinitionTest(
    {
      properties: resource.properties ?? {},
      observed: resource.observedProperties ?? {},
      proof: resource.provenDefinitionHash,
    },
    aws,
    secretReferenceTest()
  );
  const isEditedAround = (change: PropertyDrift): boolean => isEditedPath(keysOf(change));
  const editedAround = changes.filter(isEditedAround);
  const hiddenPartitioned = partitionHiddenDefinitionChanges(
    changes.filter((change) => !editedAround.includes(change)),
    resource
  );
  const noEchoPartitioned = partitionNoEchoParameterChanges(
    hiddenPartitioned.kept,
    resource,
    baseline
  );
  const echoPartitioned = useObserved
    ? partitionMaskedEchoChanges(noEchoPartitioned.kept, resource, baseline, aws)
    : { kept: noEchoPartitioned.kept, maskedEchoPaths: [] };
  const derivedPartitioned = partitionDerivedSecretChanges(
    echoPartitioned.kept,
    resource,
    baseline
  );
  const partitioned = partitionUncertifiedBaselineChanges(
    derivedPartitioned.kept,
    resource.properties ?? {},
    baseline,
    resource
  );
  const placed = useObserved
    ? partitionPlacedMaskChanges(partitioned.kept, resource, baseline)
    : { kept: partitioned.kept, paths: [] };
  const uncertifiedPaths = [
    ...hiddenPartitioned.hiddenPaths,
    ...partitioned.uncertifiedPaths,
    ...placed.paths,
  ];
  // Aliases go into `maskSecretPaths` only: they are readable back, so must not license the
  // `secretPaths` leaf drop.
  if (provider.getDriftSecretPathAliases) {
    for (const alias of provider.getDriftSecretPathAliases(
      resource.resourceType,
      resource.properties ?? {},
      new Set([...(secretResolutionFailed ? seededSecretPaths : secretPaths), ...maskSecretPaths])
    )) {
      maskSecretPaths.add(alias);
    }
  }
  if (
    definitionSecretBreaksOut(
      resource.properties ?? {},
      useObserved ? resolvedProperties : comparisonBaseline,
      secretReferenceTest(),
      useObserved ? [aws['Definition'], baseline['Definition']] : []
    )
  ) {
    for (const key of RENDERED_DEFINITION_KEYS) maskSecretPaths.add(key);
  }
  const { changes: shown, withheld } = withholdUnexplained(
    resource,
    { baseline: comparisonBaseline, aws },
    [...placed.kept, ...editedAround],
    readContext,
    unreadableWriterStacks
  );
  const reported = redactDriftChanges(
    shown,
    secrets,
    secretResolutionFailed ? seededSecretPaths : secretPaths,
    maskSecretPaths,
    resource.properties ?? {},
    // A definition that came back shows that a member of it is gone.
    getSettledWriteOnlyPropertyPaths(resource.resourceType).filter(
      ([key, ...below]) =>
        below.length > 0 || !RENDERED_DEFINITION_KEYS.has(key!) || aws[key!] === undefined
    ),
    {
      value: isStray,
      state: (change) => isHidden(keysOf(change)[0]!, change.stateValue),
      key: (change, name) => isStrayName(keysOf(change)[0]!, name),
    }
  );
  // Order matters: causes that affect the exit code must rank above the exit-0 ones.
  const notComparedCause: NotComparedCause | undefined = secretResolutionFailed
    ? 'refused'
    : uncertifiedPaths.length > 0
      ? 'uncertifiedBaseline'
      : captureMissedOf(resource)
        ? 'captureMissed'
        : unreadKeys.length > 0
          ? 'propertyNotRead'
          : unresolvedTokens.size > 0
            ? 'unresolvedToken'
            : noEchoPartitioned.noEchoParameterPaths.length > 0
              ? 'noEchoParameter'
              : echoPartitioned.maskedEchoPaths.length > 0
                ? 'maskedEcho'
                : derivedPartitioned.derivedSecretPaths.length > 0
                  ? 'derivedSecret'
                  : (readContext?.secretKeys?.size ?? 0) > 0
                    ? 'secretInRecord'
                    : undefined;
  if (reported.changes.length === 0) {
    if (notComparedCause !== undefined) {
      outcomes.push({
        kind: 'notCompared',
        logicalId,
        resourceType: resource.resourceType,
        notComparedCause,
        ...(unreadKeys.length > 0 && { unreadKeys }),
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
      ...(withheld && { withheld }),
      ...(recordedInstead.length > 0 && { recordedInstead }),
      ...(providerKeys.size > 0 && { providerKeys: [...providerKeys] }),
      withoutStrayKeys: (path) => {
        const keys = path.split('.');
        const at = keys.findIndex((key, i) => i > 0 && isStrayName(keys[0]!, key));
        return at < 0 ? path : [...keys.slice(0, at), SECRET_MASK].join('.');
      },
      awsProperties: aws,
      resolvedRecord: withKnownReferenceValues(movedRecord.baseline, comparisonBaseline, {
        record: resource,
        secrets,
        use: 'save',
      }),
      secrets,
      printingNeedles: unionOfSecretBags([printing, stackSecretNames]),
      uncertifiedPaths,
      noEchoParameterPaths: noEchoPartitioned.noEchoParameterPaths,
      maskedEchoPaths: echoPartitioned.maskedEchoPaths,
      derivedSecretPaths: derivedPartitioned.derivedSecretPaths,
      secretsIncomplete: secretResolutionFailed || unresolvedTokens.size > 0,
      notComparedCause,
      ...(unreadKeys.length > 0 && { unreadKeys }),
    });
  }
}

export function warnIfPreV10BaselineGap(
  state: StackState,
  outcomes: readonly DriftOutcome[],
  logger: Logger
): string[] {
  if ((state.version ?? 1) >= PRE_V10_BASELINE_WARNING_FLOOR) return [];

  // Count only compared resources: skipped or unsupported ones would make this warn forever.
  const compared = new Set(
    outcomes.flatMap((o) =>
      matchOutcome<string[]>(o, {
        drifted: (d) => [d.logicalId],
        clean: (c) => [c.logicalId],
        notCompared: (n) => [n.logicalId],
        unsupported: () => [],
        skipped: () => [],
        deleted: () => [],
      })
    )
  );
  const affected = Object.entries(state.resources ?? {})
    .filter(([id, r]) => r.observedProperties === undefined && compared.has(id))
    .map(([id]) => id);
  if (affected.length === 0) return [];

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
  // Any state write re-stamps the schema version and silences this warning while the bad
  // properties remain.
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

export { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';

export { canonicalizeDerivedPatternBName } from './compare-changes.js';
