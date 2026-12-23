import type { CloudFormationTemplate } from '../../types/resource.js';
import type { StackState } from '../../types/state.js';
import {
  isStatefulRecreateTargetSync,
  MULTI_REGION_RECREATE_BLOCKED_TYPES,
  type StatefulReason,
} from '../../provisioning/stateful-types.js';
import {
  ccRefusesValueReason,
  findActionableSdkUnwired,
} from '../../provisioning/property-coverage.js';
import { recordedProtectionEvidence } from '../../provisioning/recorded-protection.js';
import {
  closedCloudControlRouteReason,
  hasNoCloudControlHandlers,
} from '../../provisioning/unsupported-types.js';
import { ccBrokenReason, isCustomResource } from '../../provisioning/provider-registry.js';

export interface RecreateTarget {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  statefulReason: StatefulReason;
  direction: 'to-cc-api' | 'to-sdk';
  /**
   * Live probe failed. Not a StatefulReason on purpose: S3 fails open, so this affects only the
   * display.
   */
  probeUnresolved?: boolean;
  protectionEvidence?: string;
}

export interface AmbiguousIntentOverlap {
  logicalId: string;
  resourceType: string;
  property: string;
}

export interface RecreateTargetsValidation {
  targets: RecreateTarget[];
  unknownLogicalIds: string[];
  missingFromState: string[];
  ambiguousIntent: AmbiguousIntentOverlap[];
  ambiguousIntentSdk: AmbiguousIntentOverlap[];
  blockedStatefulTargets: Array<RecreateTarget & { statefulReason: Exclude<StatefulReason, null> }>;
  blockedMultiRegionTargets: Array<RecreateTarget>;
  blockedAlreadySdk: RecreateTarget[];
  blockedAlreadyCcApi: RecreateTarget[];
  blockedNoSdkProvider: RecreateTarget[];
  blockedNoCcRoute: Array<RecreateTarget & { templateType: string; reason: string }>;
  blockedCcBroken: Array<RecreateTarget & { templateType: string }>;
  conflictingDirections: string[];
  blockedNestedStackTargets: RecreateTarget[];
  nestedStackLogicalIds: string[];
}

const EMPTY_ALLOW_SET: ReadonlySet<string> = new Set();

export const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

export function validateRecreateTargets(input: {
  template: CloudFormationTemplate;
  state: StackState;
  recreateViaCcApi: ReadonlyArray<string>;
  recreateViaSdkProvider?: ReadonlyArray<string>;
  allowUnsupportedProperties: ReadonlySet<string>;
  forceStatefulRecreation: boolean;
  hasSdkProvider?: (resourceType: string) => boolean;
  ccRouteUnavailableReason?: (resourceType: string) => string | undefined;
}): RecreateTargetsValidation {
  const seenCcApi = new Set<string>(input.recreateViaCcApi);
  const seenSdk = new Set<string>(input.recreateViaSdkProvider ?? []);
  const conflictingDirections = [...seenCcApi].filter((id) => seenSdk.has(id));

  const seen = new Set<string>();
  const targets: RecreateTarget[] = [];
  const unknownLogicalIds: string[] = [];
  const missingFromState: string[] = [];
  const ambiguousIntent: AmbiguousIntentOverlap[] = [];
  const ambiguousIntentSdk: AmbiguousIntentOverlap[] = [];
  const blockedStatefulTargets: Array<
    RecreateTarget & { statefulReason: Exclude<StatefulReason, null> }
  > = [];
  const blockedMultiRegionTargets: Array<RecreateTarget> = [];
  const blockedNestedStackTargets: RecreateTarget[] = [];
  const blockedAlreadySdk: RecreateTarget[] = [];
  const blockedAlreadyCcApi: RecreateTarget[] = [];
  const blockedNoSdkProvider: RecreateTarget[] = [];
  const blockedNoCcRoute: RecreateTargetsValidation['blockedNoCcRoute'] = [];
  const blockedCcBroken: RecreateTargetsValidation['blockedCcBroken'] = [];
  const ccRouteUnavailableReason =
    input.ccRouteUnavailableReason ??
    ((resourceType: string): string | undefined =>
      hasNoCloudControlHandlers(resourceType)
        ? closedCloudControlRouteReason(resourceType)
        : undefined);

  const conflictSet = new Set(conflictingDirections);

  type Direction = 'to-cc-api' | 'to-sdk';
  const namedTargets: Array<{ logicalId: string; direction: Direction }> = [
    ...input.recreateViaCcApi.map((id) => ({ logicalId: id, direction: 'to-cc-api' as const })),
    ...(input.recreateViaSdkProvider ?? []).map((id) => ({
      logicalId: id,
      direction: 'to-sdk' as const,
    })),
  ];

  for (const { logicalId, direction } of namedTargets) {
    if (seen.has(logicalId)) continue;
    seen.add(logicalId);

    if (conflictSet.has(logicalId)) continue;

    const templateResource = input.template.Resources?.[logicalId];
    if (!templateResource) {
      unknownLogicalIds.push(logicalId);
      continue;
    }
    // Callers must first refuse malformed state rows: a null row would read as "missing from
    // state" here.
    const recordedResource = input.state.resources[logicalId];
    if (!recordedResource) {
      missingFromState.push(logicalId);
      continue;
    }

    const resourceType = recordedResource.resourceType;
    const target: RecreateTarget = {
      logicalId,
      resourceType,
      physicalId: recordedResource.physicalId,
      // Pass observedProperties too: retention set out of band or imported appears only there.
      statefulReason: isStatefulRecreateTargetSync(
        resourceType,
        recordedResource.properties,
        recordedResource.observedProperties
      ),
      direction,
    };
    if (templateResource.UpdateReplacePolicy !== 'Retain') {
      const protectionEvidence = recordedProtectionEvidence(
        resourceType,
        recordedResource.properties,
        recordedResource.observedProperties,
        input.state.region
      );
      if (protectionEvidence !== undefined) target.protectionEvidence = protectionEvidence;
    }
    targets.push(target);

    if (MULTI_REGION_RECREATE_BLOCKED_TYPES.has(resourceType)) {
      blockedMultiRegionTargets.push(target);
    }

    // Check both types: delete routes on the state type, create on the template type.
    const nestedStackRow =
      resourceType === NESTED_STACK_RESOURCE_TYPE ||
      templateResource.Type === NESTED_STACK_RESOURCE_TYPE;
    if (nestedStackRow) {
      blockedNestedStackTargets.push(target);
    }

    if (direction === 'to-cc-api') {
      const noCcRoute = nestedStackRow
        ? undefined
        : (ccRouteUnavailableReason(templateResource.Type) ??
          ccRefusesValueReason(templateResource.Type, templateResource.Properties));
      if (noCcRoute !== undefined) {
        blockedNoCcRoute.push({
          ...target,
          templateType: templateResource.Type,
          reason: noCcRoute,
        });
      } else if (!nestedStackRow && ccBrokenReason(templateResource.Type) !== undefined) {
        blockedCcBroken.push({ ...target, templateType: templateResource.Type });
      }

      const actionableDrops = findActionableSdkUnwired(
        resourceType,
        templateResource.Properties,
        EMPTY_ALLOW_SET,
        recordedResource.properties,
        { unresolvedAs: 'changed' }
      );
      for (const { property } of actionableDrops) {
        const allowKey = `${resourceType}:${property}`;
        if (input.allowUnsupportedProperties.has(allowKey)) {
          ambiguousIntent.push({ logicalId, resourceType, property });
        }
      }

      // A type with no SDK provider is CC-managed even if its record says sdk, as some imported
      // records do.
      const onCcAnyway =
        input.hasSdkProvider !== undefined &&
        !nestedStackRow &&
        noCcRoute === undefined &&
        !isCustomResource(resourceType) &&
        !isCustomResource(templateResource.Type) &&
        !input.hasSdkProvider(resourceType) &&
        !input.hasSdkProvider(templateResource.Type);
      if (
        (recordedResource.provisionedBy === 'cc-api' || onCcAnyway) &&
        ccBrokenReason(templateResource.Type) === undefined
      ) {
        blockedAlreadyCcApi.push(target);
      }
    } else {
      const actionableDrops = findActionableSdkUnwired(
        resourceType,
        templateResource.Properties,
        input.allowUnsupportedProperties,
        recordedResource.properties,
        { unresolvedAs: 'changed' }
      );
      for (const { property } of actionableDrops) {
        ambiguousIntentSdk.push({ logicalId, resourceType, property });
      }

      const currentlyOnCcApi = recordedResource.provisionedBy === 'cc-api';
      if (!currentlyOnCcApi) {
        blockedAlreadySdk.push(target);
      }

      if (input.hasSdkProvider && !input.hasSdkProvider(resourceType)) {
        blockedNoSdkProvider.push(target);
      }
    }

    if (target.statefulReason !== null && !input.forceStatefulRecreation) {
      blockedStatefulTargets.push(
        target as RecreateTarget & { statefulReason: Exclude<StatefulReason, null> }
      );
    }
  }

  return {
    targets,
    unknownLogicalIds,
    missingFromState,
    ambiguousIntent,
    ambiguousIntentSdk,
    blockedStatefulTargets,
    blockedMultiRegionTargets,
    blockedNestedStackTargets,
    blockedAlreadySdk,
    blockedAlreadyCcApi,
    blockedNoSdkProvider,
    blockedNoCcRoute,
    blockedCcBroken,
    conflictingDirections,
    nestedStackLogicalIds: Object.entries(input.template.Resources ?? {})
      .filter(([, resource]) => resource?.Type === NESTED_STACK_RESOURCE_TYPE)
      .map(([id]) => id),
  };
}
