import { type DeployEngine } from '../../deploy-engine.js';
import { ccBrokenReason } from '../../../provisioning/provider-registry.js';
import { unmeasuredProtectionRefusal } from '../../../provisioning/unmeasured-protection.js';
import {
  recordedProtectionEvidence,
  recordedProtectionNote,
} from '../../../provisioning/recorded-protection.js';
import {
  isStatefulRecreateTargetForReplace,
  renderStatefulReason,
  STATEFUL_REPLACE_LEFTOVERS,
} from '../../../provisioning/stateful-types.js';
import {
  type PropertyChange,
  type ResourceChange,
  type ResourceState,
} from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  SPEC_REPLACEMENT_CFN_KEEPS_NAME,
  SPEC_REPLACEMENT_CFN_MEASURED,
} from '../../../analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { keptDeclaredName, nameChangeAdvice, replaceFreesKeptName } from './declared-name.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import { markNonRetryable } from '../../retryable-errors.js';

function measuredPathsChanged(
  resourceType: string,
  pc: { path: string; oldValue?: unknown; newValue?: unknown }
): string[] {
  if (SPEC_REPLACEMENT_CFN_MEASURED.has([resourceType, pc.path].join('#'))) return [pc.path];
  const prefix = [resourceType, pc.path].join('#') + '.';
  const at = (value: unknown, path: readonly string[]): unknown =>
    path.reduce<unknown>(
      (v, k) =>
        typeof v === 'object' && v !== null && !Array.isArray(v)
          ? (v as Record<string, unknown>)[k]
          : undefined,
      value
    );
  return [...SPEC_REPLACEMENT_CFN_MEASURED]
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(resourceType.length + 1))
    .filter((path) => {
      const sub = path.split('.').slice(1);
      return !sameValue(at(pc.oldValue, sub), at(pc.newValue, sub));
    })
    .sort();
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameValue(v, b[i]))
    );
  }
  if (typeof a === 'object' || typeof b === 'object') {
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    return (
      ka.length === kb.length &&
      kb.every((k) => k in (a as object)) &&
      ka.every((k) =>
        sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
      )
    );
  }
  return String(a) === String(b);
}

export function refuseUnsafeReplacement(
  engine: DeployEngine,
  {
    change,
    currentProps,
    currentResource,
    logicalId,
    oldResourceType,
    propertyDrivenReplacement,
    recreateFlagged,
    recreateViaCcApi,
    resourceType,
    typeChanged,
    updateReplacePolicy,
  }: {
    change: ResourceChange;
    currentProps: Record<string, unknown>;
    currentResource: ResourceState;
    logicalId: string;
    oldResourceType: string;
    propertyDrivenReplacement: boolean | undefined;
    recreateFlagged: boolean;
    recreateViaCcApi: boolean;
    resourceType: string;
    typeChanged: boolean;
    updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
  }
): void {
  // Retain is exempt (no data loss); Snapshot is not, since the live resource is still destroyed.
  if (propertyDrivenReplacement && !recreateFlagged && updateReplacePolicy !== 'Retain') {
    refuseStatefulPropertyReplacement(
      {
        forceStatefulRecreation: engine.options.forceStatefulRecreation === true,
        replace: engine.options.replace === true,
        stackRegion: engine.stackRegion,
      },
      {
        change,
        currentProps,
        currentResource,
        logicalId,
        oldResourceType,
        resourceType,
        typeChanged,
      }
    );
  } else if (updateReplacePolicy !== 'Retain') {
    refuseProtectedReplacement(logicalId, oldResourceType, currentProps, currentResource);
  }

  // --recreate-via-cc-api deletes first and forceCcApi bypasses the creatability check, so verify
  // it here before the delete.
  if (recreateViaCcApi) {
    const noCcRoute = engine.providerRegistry.ccRouteUnavailableReason(resourceType);
    if (noCcRoute !== undefined) {
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new CdkdError(
            safeMsg`--recreate-via-cc-api cannot recreate ${logicalId} (${resourceType}): Cloud ` +
              safeMsg`Control API cannot create this type (${noCcRoute}). Nothing was deleted. ` +
              safeMsg`Drop ${logicalId} from --recreate-via-cc-api.`,
            'RECREATE_TARGETS_INVALID'
          )
        )
      );
    }
    const ccBroken = ccBrokenReason(resourceType);
    if (ccBroken !== undefined) {
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new CdkdError(
            safeMsg`--recreate-via-cc-api cannot move ${logicalId} (${resourceType}) to Cloud ` +
              safeMsg`Control: ${ccBroken}, so cdkd keeps it on its SDK provider. Nothing was ` +
              safeMsg`deleted. Drop ${logicalId} from --recreate-via-cc-api.`,
            'RECREATE_TARGETS_INVALID'
          )
        )
      );
    }
  }
}

function refuseProtectedReplacement(
  logicalId: string,
  type: string,
  currentProps: Record<string, unknown>,
  record: ResourceState
): void {
  const reason = unmeasuredProtectionRefusal(
    type,
    currentProps,
    record.properties,
    record.observedProperties
  );
  if (reason) {
    throw markRefusedBeforeApplying(
      markNonRetryable(new CdkdError(safeMsg`${logicalId}: ${reason}`, 'STATEFUL_REPLACE_BLOCKED'))
    );
  }
}

function keptNamesOf(
  change: ResourceChange,
  oldResourceType: string,
  resourceType: string,
  replace: boolean,
  pending?: ReadonlySet<PropertyChange>
): {
  keptNames: { path: string; name: string }[];
  keptNameList: string;
  declaredName: string | undefined;
} {
  const replacing = (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
  const keptNames = replacing.flatMap((pc) => {
    const name = SPEC_REPLACEMENT_CFN_KEEPS_NAME.get([oldResourceType, pc.path].join('#'));
    return name === undefined ||
      pending?.has(pc) === true ||
      replacing.some((other) => other.path === name)
      ? []
      : [{ path: pc.path, name }];
  });
  return {
    keptNames,
    keptNameList: [...new Set(keptNames.map((k) => k.name))].join(' / '),
    declaredName:
      (replace && replaceFreesKeptName(resourceType)) || keptNames.length > 0
        ? undefined
        : keptDeclaredName(change, oldResourceType, resourceType),
  };
}

export function refuseStatefulPropertyReplacement(
  deps: {
    forceStatefulRecreation: boolean;
    replace: boolean;
    stackRegion: string;
  },
  {
    change,
    currentProps,
    currentResource,
    logicalId,
    oldResourceType,
    pending,
    resourceType,
    typeChanged,
  }: {
    change: ResourceChange;
    currentProps: Record<string, unknown>;
    currentResource: ResourceState;
    logicalId: string;
    oldResourceType: string;
    /** Replacing rows that may still resolve to the recorded value. */
    pending?: ReadonlySet<PropertyChange>;
    resourceType: string;
    typeChanged: boolean;
  }
): void {
  refuseProtectedReplacement(logicalId, oldResourceType, currentProps, currentResource);
  // Pass the record too: its observed properties can hold a RetentionInDays set out of band. Use
  // the OLD type: it is what gets destroyed.
  const statefulReason = isStatefulRecreateTargetForReplace(
    oldResourceType,
    currentProps,
    currentResource.observedProperties
  );
  if (statefulReason && !deps.forceStatefulRecreation) {
    const immutableProps =
      change.propertyChanges
        ?.filter((pc) => pc.requiresReplacement && pending?.has(pc) !== true)
        .map((pc) => pc.path)
        .join(', ') || 'Type';
    const measuredReplaced = (change.propertyChanges ?? [])
      .filter((pc) => pc.requiresReplacement && pending?.has(pc) !== true)
      .flatMap((pc) => measuredPathsChanged(oldResourceType, pc));
    const { keptNames, keptNameList, declaredName } = keptNamesOf(
      change,
      oldResourceType,
      resourceType,
      deps.replace,
      pending
    );
    const ifPendingKept =
      pending === undefined ||
      pending.size === 0 ||
      keptNames.length > 0 ||
      declaredName !== undefined ||
      (deps.replace && replaceFreesKeptName(resourceType))
        ? undefined
        : keptNamesOf(
            {
              ...change,
              propertyChanges: (change.propertyChanges ?? []).filter((pc) => !pending.has(pc)),
            },
            oldResourceType,
            resourceType,
            deps.replace
          );
    const keptIfUnmoved = ifPendingKept?.keptNameList || ifPendingKept?.declaredName;
    // Not a pending scope of the name (a CodeArtifact domain): the name itself is known then.
    const pendingName = [...(pending ?? [])].some((pc) => pc.path === keptIfUnmoved?.split('.')[0])
      ? keptIfUnmoved
      : undefined;
    const leftovers = STATEFUL_REPLACE_LEFTOVERS.get(oldResourceType);
    // markNonRetryable: the message embeds a template-controlled logical id that
    // substring-matching retry classifiers read.
    const protection = recordedProtectionEvidence(
      oldResourceType,
      currentProps,
      currentResource.observedProperties,
      deps.stackRegion
    );
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId} (${oldResourceType}) requires replacement (immutable property changed: ${immutableProps}${typeChanged ? `, to ${resourceType}` : ''}) but it is a stateful resource — ` +
            safeMsg`${renderStatefulReason(statefulReason)}. ` +
            (measuredReplaced.length > 0
              ? safeMsg`CloudFormation was measured replacing it on a ${measuredReplaced.join(' / ')} change, so the data is lost there as well. `
              : '') +
            (keptNames.length > 0
              ? safeMsg`CloudFormation was measured replacing it on a ${keptNames.map((k) => k.path).join(' / ')} change, and failing that replacement on the ${keptNameList} it keeps: it replaces only when the name changes too. `
              : '') +
            (pendingName
              ? safeMsg`cdkd cannot tell yet whether ${pendingName} changes: if it stays the same, ` +
                safeMsg`the replacement collides with the old resource, so change ${pendingName} as well. `
              : '') +
            (leftovers !== undefined ? safeMsg`On a replacement, ${leftovers}. ` : '') +
            (protection
              ? safeMsg`${recordedProtectionNote(protection, '--force-stateful-recreation')} ` +
                (declaredName !== undefined
                  ? safeMsg`The template also declares ${declaredName}, which the replacement ` +
                    safeMsg`would reuse and collide on: ${nameChangeAdvice(resourceType, declaredName)} it as well. `
                  : '') +
                `Or change the resource's definition to avoid the immutable-property change.`
              : declaredName !== undefined
                ? safeMsg`--force-stateful-recreation alone cannot replace it: the template ` +
                  safeMsg`declares ${declaredName}, and the replacement, created before the old ` +
                  safeMsg`resource is deleted, would ask for the same ${declaredName} and collide ` +
                  `with the old one, the same shape CloudFormation stops at for a ` +
                  safeMsg`custom-named resource. To replace it, ${nameChangeAdvice(resourceType, declaredName)} ${declaredName} as well and re-run with ` +
                  `--force-stateful-recreation to confirm the data loss, or change the ` +
                  `resource definition to avoid the immutable-property change.`
                : keptNames.length > 0
                  ? safeMsg`--force-stateful-recreation alone cannot replace it: the new resource ` +
                    safeMsg`would keep the same ${keptNameList} and ` +
                    `collide with the old one (AlreadyExists). Change ` +
                    safeMsg`${keptNameList} as well and re-run ` +
                    `with --force-stateful-recreation to confirm the data loss, or change the ` +
                    `resource definition to avoid the immutable-property change.`
                  : `Re-run with --force-stateful-recreation to confirm the data loss, or change the ` +
                    `resource definition to avoid the immutable-property change.`),
          'STATEFUL_REPLACE_BLOCKED'
        )
      )
    );
  }
}
