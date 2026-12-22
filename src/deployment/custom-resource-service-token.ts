import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
/**
 * A custom resource's ServiceToken never changes in place (as in CloudFormation): the old handler
 * would get no Delete.
 */

import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { isCustomResourceType as isCustomResource } from '../provisioning/custom-resource-secure-references.js';
import { dynamicReferenceTokens, SECRET_MASK } from './secret-redaction.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';

export const SERVICE_TOKEN_CHANGE_REFUSED = 'CUSTOM_RESOURCE_SERVICE_TOKEN_CHANGED';

export type UncomparableToken = 'absent' | 'masked' | 'reference' | 'not-a-string';

/**
 * Never print the recorded token: an old record can hold a NoEcho value in the clear that no
 * masker knows.
 */
export type ServiceTokenRefusal =
  | { logicalId: string; resourceType: string; kind: 'changed'; desired: string }
  | { logicalId: string; resourceType: string; kind: 'unjudgeable'; recorded: UncomparableToken };

export interface DeferredServiceToken {
  logicalId: string;
  resourceType: string;
}

export function uncomparableToken(value: unknown): UncomparableToken | undefined {
  if (value === undefined || value === null || value === '') return 'absent';
  if (typeof value !== 'string') return 'not-a-string';
  // Containment, not equality: no Lambda or SNS ARN can hold a `*`.
  if (mentionsMask(value)) return 'masked';
  if (dynamicReferenceTokens(value).length > 0) return 'reference';
  return undefined;
}

const SERVICE_TOKEN = 'ServiceToken';

function serviceTokenChange(change: ResourceChange): PropertyChange | undefined {
  return change.propertyChanges?.find((pc) => pc.path === SERVICE_TOKEN);
}

function isSynthetic(pc: PropertyChange): boolean {
  return (
    pc.replacementPropagated === true || pc.inPlacePropagated === true || pc.noEchoPromoted === true
  );
}

/**
 * NoEcho readers are promoted every deploy, so that is no token move; `replacementPropagated` is
 * one, as its referent is replaced.
 */
function isUnmovedPromotion(pc: PropertyChange): boolean {
  return pc.noEchoPromoted === true || pc.inPlacePropagated === true;
}

export function diffMovedServiceToken(change: ResourceChange): boolean {
  const pc = serviceTokenChange(change);
  return pc !== undefined && !isUnmovedPromotion(pc);
}

/** Read the record's token, not the change's `oldValue`, which may be narrowed or masked. */
export function findServiceTokenRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  recreateTargetIds?: ReadonlySet<string> | undefined;
}): { refused: ServiceTokenRefusal[]; deferred: DeferredServiceToken[] } {
  const refused: ServiceTokenRefusal[] = [];
  const deferred: DeferredServiceToken[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE' || !isCustomResource(change.resourceType)) continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const pc = serviceTokenChange(change);
    if (pc === undefined) continue;
    const recordedToken = record.properties?.[SERVICE_TOKEN];
    const recordedProblem = uncomparableToken(recordedToken);
    if (recordedProblem !== undefined) {
      if (isUnmovedPromotion(pc)) continue;
      refused.push({
        logicalId,
        resourceType: change.resourceType,
        kind: 'unjudgeable',
        recorded: recordedProblem,
      });
      continue;
    }
    const desired = pc.newValue;
    if (!isSynthetic(pc) && uncomparableToken(desired) === undefined) {
      if (desired !== recordedToken) {
        refused.push({
          logicalId,
          resourceType: change.resourceType,
          kind: 'changed',
          desired: desired as string,
        });
      }
      continue;
    }
    if (
      pc.replacementPropagated === true ||
      (pc.inPlacePropagated === true && pc.noEchoPromoted !== true) ||
      (desired !== null && typeof desired === 'object' && !isSynthetic(pc))
    ) {
      deferred.push({ logicalId, resourceType: change.resourceType });
    }
  }
  return { refused, deferred };
}

export function serviceTokenUpdateRefusal(input: {
  logicalId: string;
  resourceType: string;
  recordedType: string;
  recorded: unknown;
  desired: unknown;
  diffSawTokenChange: boolean;
}): ServiceTokenRefusal | undefined {
  if (!isCustomResource(input.resourceType) || input.recordedType !== input.resourceType) {
    return undefined;
  }
  const recordedProblem = uncomparableToken(input.recorded);
  if (recordedProblem !== undefined) {
    return input.diffSawTokenChange
      ? {
          logicalId: input.logicalId,
          resourceType: input.resourceType,
          kind: 'unjudgeable',
          recorded: recordedProblem,
        }
      : undefined;
  }
  if (uncomparableToken(input.desired) !== undefined) return undefined;
  if (input.desired === input.recorded) return undefined;
  return {
    logicalId: input.logicalId,
    resourceType: input.resourceType,
    kind: 'changed',
    desired: input.desired as string,
  };
}

const UNCOMPARABLE_TEXT: Record<UncomparableToken, string> = {
  absent: 'missing',
  masked: `the redaction mask '${SECRET_MASK}'`,
  reference: "a '{{resolve:...}}' dynamic reference",
  'not-a-string': 'not a string',
};

type Mask = (text: string) => string;

function rowText(refusal: ServiceTokenRefusal, mask: Mask): string {
  const id = displayIdent(refusal.logicalId);
  if (refusal.kind === 'changed') {
    return (
      `${id}: ServiceToken changes to ${displayIdent(mask(refusal.desired))}, away from the ` +
      `handler its record names.`
    );
  }
  return (
    `${id}: its recorded ServiceToken is ${UNCOMPARABLE_TEXT[refusal.recorded]}, so cdkd ` +
    `cannot tell whether this deploy changes it.`
  );
}

const REMEDY =
  `To move a custom resource to a different handler, give it a new logical id (in CDK, a new ` +
  `construct id, or overrideLogicalId on its CfnResource): the deploy then creates the new ` +
  `resource through the new handler and deletes the old one through its old handler. To keep ` +
  `the existing resource, deploy its previous ServiceToken.`;

const UNJUDGEABLE_REMEDY =
  `Where the recorded ServiceToken is unreadable and the handler did not change, put the ARN of ` +
  `the handler that created this resource (the one it was last deployed with, not the one the ` +
  `template names now) back as ServiceToken in state.json (a ServiceToken ` +
  `fed by a NoEcho parameter is recorded only as '${SECRET_MASK}': feed it from a plain value) ` +
  `and re-deploy.`;

export function renderServiceTokenRefusal(
  refusals: readonly ServiceTokenRefusal[],
  stackName: string,
  mask: Mask = (text) => text
): string {
  const rows = refusals.map((refusal) => `  - ${rowText(refusal, mask)}`);
  return (
    safeMsg`Refusing to deploy ${displayStackName(stackName)}: ` +
    (refusals.length === 1
      ? `a custom resource's ServiceToken changes`
      : `${refusals.length} custom resources' ServiceTokens change`) +
    `, which CloudFormation does not allow ("Modifying service token is not allowed"). ` +
    `Nothing was sent to either handler.\n` +
    `${rows.join('\n')}\n` +
    `  ${REMEDY}` +
    (refusals.some((refusal) => refusal.kind === 'unjudgeable') ? `\n  ${UNJUDGEABLE_REMEDY}` : '')
  );
}

export function serviceTokenBlockingReason(refusal: ServiceTokenRefusal, mask: Mask): string {
  return (
    `${rowText(refusal, mask)} cdkd deploy refuses a changed custom-resource ServiceToken, as ` +
    `CloudFormation does; give the custom resource a new logical id to move it ` +
    `to another handler.`
  );
}

export function deferredServiceTokenWarning(row: DeferredServiceToken): string {
  return (
    `${displayIdent(row.logicalId)}: its ServiceToken reads a resource this deploy replaces, ` +
    `creates or updates, or a value this preview cannot resolve. If it resolves to a different ARN than ` +
    `the one recorded, cdkd deploy refuses the update before invoking any handler and rolls ` +
    `back. A replaced backing function is already deleted by then and the ` +
    `rollback re-creates it; if that fails, the record names a function that no longer exists.`
  );
}
