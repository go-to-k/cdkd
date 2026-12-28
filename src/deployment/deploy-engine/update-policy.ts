import type { ReplacementCreatesWithSdk } from '../propagated-name-replacement.js';
import { valueMentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
import {
  createSecretMasker,
  logOnlyValueCount,
  printingCorpusOf,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import type {
  CloudFormationTemplate,
  TemplateResource,
  UpdateContext,
} from '../../types/resource.js';
import type { ResourceChange } from '../../types/state.js';
import {
  INSTANCE_REFRESH_TRIGGER_PROPERTIES,
  REPLACEMENT_TRIGGER_PROPERTIES,
  ignoresUnmodifiedGroupSize,
  rollingUpdatePolicy,
  willReplaceGroup,
} from '../../provisioning/providers/asg/update-policy.js';

const HONORED_UPDATE_POLICIES: Readonly<
  Record<
    string,
    ReadonlyArray<{
      key: string;
      route: 'sdk' | 'any';
      asksForIt: (policy: Record<string, unknown>, changed: ReadonlySet<string>) => boolean;
    }>
  >
> = {
  'AWS::AutoScaling::AutoScalingGroup': [
    {
      key: 'AutoScalingScheduledAction',
      route: 'sdk',
      asksForIt: (policy) => ignoresUnmodifiedGroupSize(policy),
    },
    {
      key: 'AutoScalingReplacingUpdate',
      route: 'any',
      asksForIt: (policy, changed) =>
        willReplaceGroup(policy) && REPLACEMENT_TRIGGER_PROPERTIES.some((k) => changed.has(k)),
    },
    {
      key: 'AutoScalingRollingUpdate',
      route: 'sdk',
      asksForIt: (policy, changed) =>
        rollingUpdatePolicy(policy) !== undefined &&
        REPLACEMENT_TRIGGER_PROPERTIES.some((k) => changed.has(k)),
    },
    {
      key: 'AutoScalingInstanceRefresh',
      route: 'sdk',
      asksForIt: (policy, changed) =>
        isObject(policy['AutoScalingInstanceRefresh']) &&
        !willReplaceGroup(policy) &&
        INSTANCE_REFRESH_TRIGGER_PROPERTIES.some((k) => changed.has(k)),
    },
  ],
  'AWS::Lambda::Alias': [
    {
      key: 'CodeDeployLambdaAliasUpdate',
      route: 'any',
      asksForIt: (policy, changed) =>
        isObject(policy['CodeDeployLambdaAliasUpdate']) && changed.has('FunctionVersion'),
    },
  ],
};

/** Resolved values are journaled, so refuse secrets before anything is sent. */
export async function resolveAliasUpdatePolicy(
  updatePolicyOption: boolean | undefined,
  logicalId: string,
  resourceType: string,
  resource: TemplateResource | undefined,
  versionChanges: boolean,
  resolve: (value: unknown) => Promise<unknown>,
  /** Call right before resolving: it snapshots the secrets bag to detect what the resolution adds. */
  secretGuard: () => (resolved: unknown) => boolean
): Promise<Record<string, unknown> | undefined> {
  if (updatePolicyOption !== true || resourceType !== 'AWS::Lambda::Alias') return undefined;
  if (!versionChanges) return undefined;
  const updatePolicy = resource?.UpdatePolicy;
  if (!isObject(updatePolicy)) return undefined;
  const aliasPolicy = updatePolicy['CodeDeployLambdaAliasUpdate'];
  if (!isObject(aliasPolicy)) return undefined;
  const refusal = (): Error =>
    markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId}: UpdatePolicy CodeDeployLambdaAliasUpdate names a secret (a dynamic reference or a NoEcho value), which cdkd does not resolve there. Name the application, deployment group and hook functions directly or with Ref.`,
          'UPDATE_POLICY_SECRET_REFUSED'
        )
      )
    );
  if (valueMentionsDynamicReference(aliasPolicy)) throw refusal();
  const isSecretBearing = secretGuard();
  const resolved = await resolve(aliasPolicy);
  if (isSecretBearing(resolved)) throw refusal();
  return { ...updatePolicy, CodeDeployLambdaAliasUpdate: resolved };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface UpdatePolicyLogger {
  info(message: string): void;
  warn(message: string): void;
}

function askedKeys(
  resourceType: string,
  updatePolicy: Record<string, unknown>,
  changed: ReadonlySet<string>,
  route: 'sdk' | 'cc-api'
): string[] {
  return (HONORED_UPDATE_POLICIES[resourceType] ?? [])
    .filter(
      (entry) =>
        (route === 'sdk' || entry.route === 'any') && entry.asksForIt(updatePolicy, changed)
    )
    .map((entry) => entry.key);
}

/** Call once per update, never inside its retry. */
export function updatePolicyContext(
  updatePolicyOption: boolean | undefined,
  logger: UpdatePolicyLogger,
  logicalId: string,
  resourceType: string,
  resource: TemplateResource | undefined,
  provisionedBy: 'sdk' | 'cc-api',
  changed: ReadonlySet<string>,
  resolved?: Record<string, unknown>
): Pick<UpdateContext, 'updatePolicy'> {
  const updatePolicy = resolved ?? resource?.UpdatePolicy;
  if (typeof updatePolicy !== 'object' || updatePolicy === null) return {};
  if (updatePolicyOption === false) return {};
  if (updatePolicyOption === true) {
    if (provisionedBy !== 'sdk') {
      const unapplied = askedKeys(resourceType, updatePolicy, changed, 'sdk').filter(
        (key) => !askedKeys(resourceType, updatePolicy, changed, 'cc-api').includes(key)
      );
      if (unapplied.length > 0) {
        logger.warn(
          safeMsg`${logicalId}: UpdatePolicy ${unapplied.join(', ')} is not applied by cdkd on the Cloud Control route this update takes.`
        );
      }
    }
    return { updatePolicy };
  }
  const keys = askedKeys(resourceType, updatePolicy, changed, provisionedBy);
  if (keys.length > 0) {
    logger.info(
      safeMsg`${logicalId}: UpdatePolicy ${keys.join(', ')} is skipped by default; pass --update-policy to honor it.`
    );
  }
  return {};
}

export function aliasPolicySecretGuard(
  secrets: RecordedSecretValues
): (resolved: unknown) => boolean {
  const pairs = secrets.size;
  const logOnly = logOnlyValueCount(secrets);
  return (resolved) => {
    if (secrets.size !== pairs || logOnlyValueCount(secrets) !== logOnly) return true;
    const corpus = printingCorpusOf(secrets);
    if (stringLeaves(resolved).some((leaf) => corpus.has(leaf))) return true;
    const text = JSON.stringify(resolved) ?? '';
    return createSecretMasker(secrets)(text) !== text;
  };
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (isObject(value)) return Object.values(value).flatMap(stringLeaves);
  return [];
}

export function warnUnhonoredCreationPolicy(
  logger: UpdatePolicyLogger,
  logicalId: string,
  resource: TemplateResource | undefined,
  waited = false
): void {
  if (resource?.CreationPolicy === undefined || waited) return;
  logger.warn(
    safeMsg`${logicalId}: CreationPolicy is not honored; cdkd does not wait for cfn-signal success signals.`
  );
}

export function updatePolicyReplacementRefusal(
  logicalId: string,
  resource: TemplateResource | undefined,
  desired: Readonly<Record<string, unknown>>,
  triggerPaths: readonly string[],
  stackHasInstanceId: boolean
): string | undefined {
  const updatePolicy = resource?.UpdatePolicy;
  const changed = [...new Set(triggerPaths.map((path) => path.split(/[.[]/)[0] ?? path))];
  const head = safeMsg`${logicalId}: UpdatePolicy AutoScalingReplacingUpdate (WillReplace: true) replaces the group because ${changed.join(', ')} changed, but `;
  if (
    isObject(updatePolicy) &&
    isObject(updatePolicy['AutoScalingInstanceRefresh']) &&
    isObject(updatePolicy['AutoScalingRollingUpdate'])
  ) {
    return (
      head +
      'the template also declares both AutoScalingInstanceRefresh and AutoScalingRollingUpdate, which CloudFormation fails an update on. Keep one of the two.'
    );
  }
  const name = desired['AutoScalingGroupName'];
  if (name !== undefined && name !== null && name !== '') {
    return (
      head +
      'the template names the group (AutoScalingGroupName), so the new group cannot be created beside the old one. CloudFormation refuses to replace a custom-named resource the same way. ' +
      'Remove AutoScalingGroupName, or deploy without --update-policy to update the group in place.'
    );
  }
  if (!stackHasInstanceId) {
    return (
      head +
      "this stack's state predates cdkd's replacement names, so the new group would be given the name the old group holds. " +
      'Deploy without --update-policy to update the group in place.'
    );
  }
  return undefined;
}

export function journaledUpdatePolicy(
  updatePolicyOption: boolean | undefined,
  resource: TemplateResource | undefined,
  resolved?: Record<string, unknown>
): Record<string, unknown> | undefined {
  const updatePolicy = resolved ?? resource?.UpdatePolicy;
  return updatePolicyOption === true && isObject(updatePolicy) ? updatePolicy : undefined;
}

/**
 * CloudFormation ignores AutoScalingScheduledAction during rollback, so a revert re-sends every
 * recorded size.
 */
export function revertUpdatePolicy(journaled: unknown): Record<string, unknown> | undefined {
  if (!isObject(journaled)) return undefined;
  const { AutoScalingScheduledAction: _ignoredOnRollback, ...rest } = journaled;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function revertUpdatePolicyContext(journaled: unknown): Pick<UpdateContext, 'updatePolicy'> {
  const updatePolicy = revertUpdatePolicy(journaled);
  return updatePolicy !== undefined ? { updatePolicy } : {};
}

export function findUpdatePolicyReplacementRefusals(
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate | undefined,
  stackHasInstanceId: boolean,
  createRoutesToCloudControl?: (logicalId: string, change: ResourceChange) => boolean
): string[] {
  const refusals: string[] = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const replacing = (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
    if (replacing.length === 0 || !replacing.every((pc) => pc.updatePolicyReplacement === true)) {
      continue;
    }
    if (
      replacing.every((pc) => pc.inPlacePropagated === true || pc.replacementPropagated === true)
    ) {
      continue;
    }
    if (createRoutesToCloudControl?.(logicalId, change) === true) {
      refusals.push(cloudControlReplacementRefusal(logicalId));
      continue;
    }
    const { AutoScalingGroupName: name, ...rest } = change.desiredProperties ?? {};
    const refusal = updatePolicyReplacementRefusal(
      logicalId,
      template?.Resources?.[logicalId],
      typeof name === 'string' ? { ...rest, AutoScalingGroupName: name } : rest,
      replacing.map((pc) => pc.path),
      stackHasInstanceId
    );
    if (refusal !== undefined) refusals.push(refusal);
  }
  return refusals;
}

export function cloudControlReplacementRefusal(logicalId: string): string {
  return (
    safeMsg`${logicalId}: UpdatePolicy AutoScalingReplacingUpdate (WillReplace: true) replaces the group, but the new group would be created through Cloud Control, which cannot wait for its instances to be in service before the old group is deleted. ` +
    'Deploy without --update-policy to update the group in place.'
  );
}

export type CreateRouteOf = (input: {
  resourceType: string;
  properties?: Record<string, unknown> | undefined;
  previousProperties?: Record<string, unknown> | undefined;
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
}) => { provisionedBy?: 'sdk' | 'cc-api' | undefined };

export function replacementCreateRoutesToCloudControl(
  getProviderFor: CreateRouteOf,
  change: ResourceChange,
  recordProperties: Record<string, unknown> | undefined
): boolean {
  return (
    getProviderFor({
      resourceType: change.resourceType,
      properties: change.desiredProperties ?? {},
      previousProperties: recordProperties,
    }).provisionedBy !== 'sdk'
  );
}

export function replacementCreatesWithSdk(
  getProviderFor: CreateRouteOf
): ReplacementCreatesWithSdk {
  return (_logicalId, change, record) =>
    !replacementCreateRoutesToCloudControl(getProviderFor, change, record.properties);
}
