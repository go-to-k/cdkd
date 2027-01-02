import { emptyListsAsRead } from '../../../provisioning/refused-empty-lists.js';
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
  withGrantNamesAsAwsSpells,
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
import { keysReportedOnCluster } from '../../../provisioning/providers/rds/cluster-managed-member-keys.js';
import { customResourceWrittenDriftKeys } from './custom-resource-written-keys.js';
import { withClusterDecidedValues } from '../../../provisioning/db-cluster-member-baseline.js';
import { withAbsentDefaultKeys, driftAbsentMeansDefaultKeys } from './revert-payload.js';
import { withoutEfsAddedResource } from '../../../provisioning/settle-after-own-write.js';
import { withoutServiceAddedEntries } from '../../../provisioning/cc-service-added-entries.js';
import { alignDeclaredElbv2Attributes } from '../../../provisioning/elbv2-attributes-patch.js';
import { isCapturedEmpty, unsetKeysForRead } from '../../../provisioning/cc-unset-at-capture.js';
import { getReadOnlyPropertyPathsWithoutLookup } from '../../../provisioning/read-only-properties.js';
import { neverReadKeysMissingFrom } from '../../../provisioning/never-read-properties.js';
import { withLateReadPathsHealed } from '../../../provisioning/late-read-paths.js';
import { withoutClearedNestedMembers } from './revert-nested-unset.js';
import { scalarTypeTreeFor } from '../../../provisioning/schema-scalar-coerce.js';
import { listsDeclaredPolicy } from '../../../provisioning/cloud-control/elb-classic-mirrors.js';
import { undeclaredWrittenDriftKeys } from '../../../provisioning/undeclared-unset-recapture.js';
import { separateEgressComparedKeys } from '../../../provisioning/sg-egress-holders.js';
import { BUS_POLICY_KEY, comparedBusPolicy } from '../../../provisioning/event-bus-statements.js';
import { undeclaredIngressComparedKeys } from '../../../provisioning/sg-undeclared-ingress.js';
import {
  formatOwnedPath,
  redactedSiblingLimits,
  scalingOwnedDifferences,
  scalingOwnedPaths,
  undeclaredGrantSiblingMembers,
  stripSiblingOwnedParentMembers,
  withoutLostUndeclaredMembers,
} from '../../../provisioning/sibling-owned-members.js';
import { writerLabel } from '../../../deployment/cross-stack-writers.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { hasOwnKey, ownValue, nullPrototypeRecord } from '../../../utils/own-keys.js';
import {
  unattributableArchiveRulesKeys,
  undeclaredArchiveRulesComparedKeys,
} from '../../../provisioning/undeclared-archive-rules.js';
import { withReferenceScalars } from './reference-scalars.js';
import { unknownListPaths, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import {
  PATTERN_B_NAME_PROPERTIES,
  derivesPatternBName,
} from '../../../provisioning/resource-name.js';

export interface ComputeDriftChangesArgs {
  resource: ResourceState;
  logicalId: string;
  provider: ResourceProvider;
  logger?: Pick<ConsoleLogger, 'info'>;
  comparisonBaseline: Record<string, unknown>;
  /** `comparisonBaseline` as state spells it. */
  recordedBaseline?: Record<string, unknown>;
  aws: Record<string, unknown>;
  resolvePrincipalUniqueId: PrincipalUniqueIdResolver;
  readContext?: ReadCurrentStateContext;
  readOnlyPathsLookup?: Promise<readonly string[] | undefined>;
  writeOnlyPathsLookup?: Promise<ReadonlyArray<readonly string[]> | undefined>;
  notComparedPolicyArns?: ReadonlySet<string>;
  againstTemplate?: boolean;
  /** The resources of the record's own stack, without those of other stacks. */
  ownStackResources?: Readonly<Record<string, ResourceState>>;
}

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
  const ignorePaths = provider.getDriftUnknownPaths
    ? provider.getDriftUnknownPaths(resource.resourceType, resource.properties ?? {}, {
        noEchoLeaves: resource.noEchoLeaves,
        maskedPropertyFingerprints: resource.maskedPropertyFingerprints,
      })
    : [];
  const unorderedPaths = provider.getDriftUnorderedPaths
    ? provider.getDriftUnorderedPaths(resource.resourceType)
    : [];
  // Siblings fill keys after capture: undeclared captured-empty keys are skipped, or `--revert`
  // strips the sibling's config.
  const grantKeys = undeclaredGrantDriftKeys(resource.resourceType, resource.properties);
  const ingressKeys = undeclaredIngressComparedKeys(
    resource.resourceType,
    resource.physicalId,
    resource.properties,
    aws,
    readContext
  );
  const memberListKeys = [
    ...ingressKeys,
    ...undeclaredArchiveRulesComparedKeys(
      resource.resourceType,
      resource.physicalId,
      resource.properties,
      readContext
    ),
  ];
  // Cloud Control may leave the key out of a read of a resource without members.
  const withEmptyLists = (bag: Record<string, unknown>): Record<string, unknown> =>
    useObserved && memberListKeys.some((key) => !hasOwnKey(bag, key))
      ? { ...Object.fromEntries(memberListKeys.map((key) => [key, []])), ...bag }
      : bag;
  const comparedEmpty = [
    ...undeclaredEmptyComparedDriftKeys(resource.resourceType),
    ...separateEgressComparedKeys(
      resource.resourceType,
      resource.physicalId,
      resource.properties,
      readContext
    ),
    ...memberListKeys,
  ];
  const observedIgnorePaths = useObserved
    ? [
        ...undeclaredEmptyObservedKeys(observedBaseline!, resource.properties ?? {}, comparedEmpty),
        ...undeclaredWrittenDriftKeys(resource).filter(
          (key) =>
            !comparedEmpty.includes(key) &&
            !listsDeclaredPolicy(
              resource.resourceType,
              resource.properties ?? {},
              observedBaseline!,
              key
            )
        ),
        ...unattributableArchiveRulesKeys(
          resource.resourceType,
          resource.physicalId,
          resource.properties,
          readContext
        ),
      ].filter((key) => !grantKeys.includes(key))
    : [];
  const normalized = await canonicalizePrincipalUniqueIds(
    withEmptyLists(
      withLateReadPathsHealed(
        resource,
        provider,
        // `runRevert` must apply this to its desired bag as well.
        withClusterDecidedValues(
          resource.resourceType,
          resource.properties,
          comparisonBaseline,
          aws,
          readContext?.siblings
        ),
        aws
      )
    ),
    withEmptyLists(aws),
    resolvePrincipalUniqueId
  );
  // EC2 renames some `IpProtocol` numbers and lower-cases names. Canonicalize both sides, on
  // security-group types only.
  const protocolNormalized = canonicalizeIpProtocols(
    emptyListsAsRead(resource.resourceType, normalized.baseline, normalized.aws),
    normalized.aws,
    resource.resourceType
  );
  const siblingOwnedStripped = stripSiblingOwnedParentMembers(
    resource.resourceType,
    resource.physicalId,
    protocolNormalized.baseline,
    protocolNormalized.aws,
    resource.properties,
    readContext
  );
  const withoutLost = {
    ...siblingOwnedStripped,
    baseline: withoutLostUndeclaredMembers(
      resource.resourceType,
      siblingOwnedStripped.baseline,
      siblingOwnedStripped.aws,
      resource.properties
    ),
  };
  const busPolicy = useObserved ? comparedBusPolicy(resource, withoutLost, readContext) : undefined;
  const siblingStripped = busPolicy ?? withoutLost;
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
  if (logger !== undefined) {
    for (const { key, siblings } of redactedSiblingLimits(
      resource.resourceType,
      resource.physicalId,
      protocolNormalized.aws,
      resource.properties,
      readContext,
      observedIgnorePaths
    )) {
      logger.info(
        safeMsg`${logicalId} (${resource.resourceType}): ${key} is compared only in part — ${siblings.map(writerLabel).join(', ')} holds a redacted value, so a live member that may be its own is neither reported nor reverted here.`
      );
    }
  }
  // Must run before `calculateResourceDrift`'s unordered sort. `--accept` writes the canonicalized
  // values into state.
  const canonicalized = provider.canonicalizeDriftProperties
    ? {
        baseline: provider.canonicalizeDriftProperties(
          resource.resourceType,
          siblingStripped.baseline
        ),
        aws: provider.canonicalizeDriftProperties(resource.resourceType, siblingStripped.aws),
      }
    : siblingStripped;
  // `runRevert` must apply this to its desired bag as well.
  const pairCompleted = provider.canonicalizeDriftPair
    ? await provider.canonicalizeDriftPair(
        resource.resourceType,
        canonicalized.baseline,
        canonicalized.aws,
        resource.properties ?? {},
        resource
      )
    : canonicalized;
  const spelled = provider.spellUnsetAsBaseline
    ? {
        baseline: pairCompleted.baseline,
        aws: provider.spellUnsetAsBaseline(
          resource.resourceType,
          pairCompleted.baseline,
          pairCompleted.aws
        ),
      }
    : pairCompleted;
  const pairCanonicalized = useObserved
    ? {
        baseline: spelled.baseline,
        aws: withoutClearedNestedMembers(
          readOnlyPathsLookup !== undefined ? 'cc-api' : 'sdk',
          resource.resourceType,
          spelled.baseline,
          spelled.aws
        ),
      }
    : spelled;
  const pairRewritten = pairRewrittenBaselineKeys(
    canonicalized.baseline,
    pairCanonicalized.baseline,
    pairCanonicalized.aws
  );
  // `runRevert` must strip its desired bag too.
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
  // Must run inside `withStackScope`.
  const nameBaseline = canonicalizeDerivedPatternBName(
    resource.resourceType,
    paired.baseline,
    paired.aws
  );
  const unsetKeys = useObserved
    ? unsetKeysForRead(resource.resourceType, resource, paired.aws, {
        ccRead: readOnlyPathsLookup !== undefined,
        provider,
        readOnlyPaths: readOnlyPathsLookup ? ((await readOnlyPathsLookup) ?? []) : [],
      }).filter((key) => !grantKeys.includes(key))
    : [];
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
  // Must run after the sibling strip, so a sibling's member is on neither side.
  const grantBaseline = withUndeclaredGrantBaseline(
    withGrantNamesAsAwsSpells(resource.resourceType, absentDefaultBaseline, paired.aws),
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
  const ownedIgnorePaths = [
    ...undeclaredUncomparedDriftKeys(resource.resourceType, resource.properties).filter(
      (key) => busPolicy === undefined || key !== BUS_POLICY_KEY
    ),
    ...customResourceWrittenDriftKeys(
      resource.resourceType,
      resource.physicalId,
      resource.properties,
      readContext?.siblings
    ),
    ...undeclaredGrantIgnorePaths(grantBaseline, paired.aws, grantKeys),
    ...keysReportedOnCluster(resource, aws, args.ownStackResources),
  ];
  const preFixIgnorePaths = preFixBaselineUncomparedDriftKeys(
    resource.resourceType,
    observedBaseline,
    resource.properties,
    aws
  );
  const readOnlyIgnorePaths = readOnlyUncomparedDriftPaths(
    readOnlyPathsLookup ? await readOnlyPathsLookup : undefined,
    resource.properties
  );
  const neverReadPaths = useObserved
    ? []
    : neverReadKeysMissingFrom(resource.resourceType, paired.aws);
  const extraIgnorePaths = [
    ...neverReadPaths,
    ...observedIgnorePaths.filter(
      (key) =>
        !unsetKeys.includes(key) &&
        !pairRewritten.has(key) &&
        (busPolicy === undefined || key !== BUS_POLICY_KEY)
    ),
    ...ownedIgnorePaths,
    ...preFixIgnorePaths,
    ...readOnlyIgnorePaths,
  ];
  const writeOnlyPaths =
    !useObserved && writeOnlyPathsLookup ? ((await writeOnlyPathsLookup) ?? []) : [];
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
  if (!useObserved) {
    comparedAws = alignDeclaredElbv2Attributes(
      resource.resourceType,
      comparedBaseline,
      comparedAws
    );
  }
  comparedAws = withoutEfsAddedResource(
    resource.resourceType,
    comparedBaseline,
    comparedAws,
    resource.physicalId
  );
  // A baseline without a read, or from before the service added them, does not hold them.
  comparedAws = withoutServiceAddedEntries(
    resource.resourceType,
    comparedAws,
    comparedBaseline,
    resource.properties ?? {}
  );
  const schemaTypes = await scalarTypeTreeFor(resource.resourceType);
  const changes = calculateResourceDrift(comparedBaseline, comparedAws, {
    ignorePaths: extraIgnorePaths.length ? [...ignorePaths, ...extraIgnorePaths] : ignorePaths,
    unionWalkObjects: useObserved,
    sentScalarTypes: withReferenceScalars(
      useObserved ? undefined : schemaTypes,
      args.recordedBaseline ?? {},
      args.comparisonBaseline
    ),
    schemaTypes,
    unorderedPaths,
    unionWalkPaths: verbatimEchoDriftKeys(resource.resourceType),
    resourceType: resource.resourceType,
    declaredProperties: resource.properties ?? {},
    ownArns: ownArnsOf(resource),
  });
  // Cloud Control captured the read-only properties an SDK provider does not read.
  if (readOnlyPathsLookup || !changes.some((change) => change.awsValue === undefined)) {
    return changes;
  }
  const readOnly = readOnlyUncomparedDriftPaths(
    await getReadOnlyPropertyPathsWithoutLookup(resource.resourceType),
    resource.properties
  );
  return changes.filter(
    (change) => change.awsValue !== undefined || !readOnly.includes(change.path)
  );
}

/** Never every recorded ARN: an attribute can name another account's resource. */
export function ownArnsOf(resource: Pick<ResourceState, 'physicalId' | 'attributes'>): string[] {
  const { physicalId, attributes } = resource;
  return [physicalId, attributes?.['Arn'], attributes?.['EventSourceMappingArn']].filter(
    (value): value is string => typeof value === 'string' && value.startsWith('arn:')
  );
}

/**
 * A key empty in `before`, or recorded unlike `aws`, never counts: that would expose another
 * writer's value.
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
