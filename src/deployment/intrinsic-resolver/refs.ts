import { heldNoEchoValue } from './held-references.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand, logRender, maskValueLeaves } from './masking-display.js';
import {
  recordInheritedParameterSecrets,
  recordNoEchoParameterValue,
} from './parameter-secrets.js';
import { safeMsg } from '../../utils/display-safe.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { type ResourceState } from '../../types/state.js';
import {
  type ResolverContext,
  type ParameterDefinition,
  refStateLookupFromResource,
  cfnRefValueFromPhysicalId,
  lacksRecordedTableArn,
  lacksRecordedRefArn,
  isPlaceholderArn,
  stringifyParameterForLog,
  isStructured,
} from './support.js';
import {
  pushRedactedAttributeRead,
  recordSecretNamedRead,
  reresolveRecordedReferences,
  resolveGetAtt,
} from './getatt.js';
import { resolvePseudoParameter } from './functions.js';
import { COMPOSITE_ID_SEPARATOR } from '../../provisioning/composite-id.js';
import { ANOMALY_DETECTOR_TYPE } from '../../provisioning/anomaly-detector-id.js';
import {
  recordLogOnlyParameterValue,
  recordPhysicalNameCopy,
  SECRET_MASK,
} from '../secret-redaction.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { heldConditionText } from '../scalar-spelling.js';
import { rememberLogTwin } from './masking.js';

/** Masks a NoEcho text in debug lines at any length, also where it is joined to other text. */
function hideTextInLog(
  resolver: IntrinsicFunctionResolver,
  text: string | string[],
  context: ResolverContext
): void {
  if (context.recordedSecretValues !== undefined) {
    recordLogOnlyParameterValue(context.recordedSecretValues, text);
  }
  const items = Array.isArray(text) ? [...text, text.join(',')] : [text];
  for (const item of items) {
    if (item !== '') rememberLogTwin(resolver, context, item, SECRET_MASK);
  }
}

/**
 * Don't also return true for names missing from template.Resources: some callers pass state
 * records the template does not list.
 */
/** @internal */
export function nameIsNeverAResource(
  _resolver: IntrinsicFunctionResolver,
  logicalId: string,
  context: ResolverContext
): boolean {
  if (logicalId.startsWith('AWS::')) return true;
  // An empty YAML `Parameters:` parses to null, and `Object.hasOwn(null, k)` throws.
  const declared: unknown = context.template?.Parameters;
  if (declared != null && typeof declared === 'object' && Object.hasOwn(declared, logicalId)) {
    return true;
  }
  if (context.parameters == null || !Object.hasOwn(context.parameters, logicalId)) return false;
  const resources: unknown = context.template?.Resources;
  return !(
    resources != null &&
    typeof resources === 'object' &&
    Object.hasOwn(resources, logicalId)
  );
}

/**
 * `Object.hasOwn`: ids like `constructor` hit the prototype. Non-retryable: the message carries
 * template text.
 */
/** @internal */
export function lookupResourceRecord(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  via: 'Ref' | 'Fn::GetAtt',
  context: ResolverContext
): ResourceState | undefined {
  if (nameIsNeverAResource(resolver, logicalId, context)) {
    if (Object.hasOwn(context.resources, logicalId)) {
      resolver.logger.debug(
        safeMsg`Ignoring the state record named ${displayMasked(resolver, logicalId, context)}: that name is a parameter, not a resource`
      );
    }
    return undefined;
  }
  const resource = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (!resource) return undefined;
  const isObject = typeof resource === 'object' && !Array.isArray(resource);
  const physicalId: unknown = isObject
    ? (resource as { physicalId?: unknown }).physicalId
    : undefined;
  if (typeof physicalId !== 'string') {
    const loggedId = displayMasked(resolver, logicalId, context);
    const got = physicalId === null ? 'null' : typeof physicalId;
    const what = isObject
      ? `the state record's physical id is ${got}, not a string`
      : `the state record is ${Array.isArray(resource) ? 'an array' : typeof resource}, not an object`;
    const remedy = isObject
      ? `Set the resource's "physicalId" in the stack's state.json back to the id AWS knows the resource by.`
      : `Restore the resource's record in the stack's state.json, or remove it and re-import the resource.`;
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `${via} ${loggedId}: ${what}. cdkd always records an object with a string id, so ` +
          `this record was edited by hand or written by another tool. ${remedy}`,
        undefined,
        'STATE_PHYSICAL_ID_NOT_STRING'
      )
    );
  }
  if (context.recordedSecretValues !== undefined) {
    recordPhysicalNameCopy(context.recordedSecretValues, physicalId);
  }
  return resource;
}

/** @internal */
export async function resolveRef(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  context: ResolverContext,
  onParameter?: () => void,
  fallback?: 'GetAtt'
): Promise<unknown> {
  if (context.movedInputs?.parameters.has(logicalId)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Ref ${displayMasked(resolver, logicalId, context)}: the parent stack's deploy moves this parameter's value`
      )
    );
  }
  const resource = lookupResourceRecord(resolver, logicalId, 'Ref', context);
  if (resource) {
    // Check the result: `Fn::GetAtt`'s fallback serves the composite id, which starts with `arn:`
    // but is not the TableARN.
    if (lacksRecordedTableArn(resource)) {
      const tableArn = await resolveGetAtt(resolver, [logicalId, 'TableARN'], context);
      if (
        typeof tableArn === 'string' &&
        tableArn.startsWith('arn:') &&
        !tableArn.includes(COMPOSITE_ID_SEPARATOR)
      ) {
        return tableArn;
      }
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Cannot resolve Ref ${displayMasked(resolver, logicalId, context)}: the state records no ` +
            `usable TableARN for this S3 Tables table (a cdkd older than v0.201.0 recorded none), ` +
            `and CloudFormation's Ref of a table is its TableARN, which its physical id does not ` +
            `contain. No usable one could be read from AWS either. If the state records none, ` +
            `run ${proseQuoted(cdkdRemedy('cdkd deploy'))} with permission to call s3tables:GetTable so cdkd records it; if ` +
            `it records a value that is not the table's ARN, re-import the table with ${proseQuoted(cdkdRemedy('cdkd import'))}.`
        )
      );
    }
    const healedAttribute = lacksRecordedRefArn(resource);
    if (healedAttribute !== undefined) {
      const arn = await resolveGetAtt(resolver, [logicalId, healedAttribute], context);
      if (typeof arn === 'string' && arn.startsWith('arn:') && !isPlaceholderArn(arn)) {
        return arn;
      }
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Cannot resolve Ref ${displayMasked(resolver, logicalId, context)}: the Ref value ` +
            `CloudFormation returns for this resource is its ${healedAttribute}, which its physical ` +
            `id is not, and the value read for it is not a usable ARN. Re-import the resource ` +
            `with ${proseQuoted(cdkdRemedy('cdkd import'))}.`
        )
      );
    }
    // Go through GetAtt: older records hold the descriptor in this attribute, and that path heals
    // it.
    if (resource.resourceType === ANOMALY_DETECTOR_TYPE) {
      return await resolveGetAtt(resolver, [logicalId, 'AnomalyDetectorId'], context);
    }
    const refValue = resolveRefValue(resolver, logicalId, resource, context);
    // Record before logging: a name built from a secret is unknown to maskers until then.
    recordSecretNamedRead(logicalId, refValue, context);
    // Log `resolved to`, never `->`: pasted into a shell, `>` redirects and can truncate a file.
    resolver.logger.debug(
      `Resolved Ref to resource: ${logRender(resolver, logicalId, context)} resolved to ${logOperand(resolver, String(refValue), context)}`
    );
    return await reresolveRecordedReferences(
      resolver,
      refValue,
      logicalId,
      context,
      `Ref ${logicalId}`,
      undefined
    );
  }

  // Test membership, not value: a declared parameter holding `undefined` must still take this arm.
  if (context.parameters && Object.hasOwn(context.parameters, logicalId)) {
    const value = heldNoEchoValue(resolver, logicalId, context.parameters[logicalId], context);
    const declared = context.template.Parameters;
    // `!= null`, not `!== undefined`: an empty YAML `Parameters:` parses to null.
    const paramDef = (
      declared != null && Object.hasOwn(declared, logicalId) ? declared[logicalId] : undefined
    ) as ParameterDefinition | undefined;
    recordNoEchoParameterValue(resolver, paramDef, value, context);
    // Record secrets before the debug line, which relies on them for masking.
    recordInheritedParameterSecrets(resolver, logicalId, value, context);
    const text = heldConditionText(context, logicalId);
    // Secrets come from the bound number above: a text such as `0` must never become a mask-only
    // needle, so the text is hidden from logs only.
    if (text !== undefined && declaresNoEcho(paramDef)) hideTextInLog(resolver, text, context);
    const served = text ?? value;
    resolver.logger.debug(
      `Resolved Ref to parameter: ${logRender(resolver, logicalId, context)} resolved to ${logOperand(
        resolver,
        stringifyParameterForLog(paramDef, maskValueLeaves(resolver, served, context)),
        context,
        {
          structured: isStructured(served),
          redacted: declaresNoEcho(paramDef),
          parameter: { name: logicalId, value: served },
        }
      )}`
    );
    onParameter?.();
    return served;
  }

  const pseudoValue = await resolvePseudoParameter(resolver, logicalId, context);
  if (pseudoValue !== undefined) {
    const valueStr = typeof pseudoValue === 'symbol' ? pseudoValue.toString() : String(pseudoValue);
    resolver.logger.debug(
      `Resolved Ref to pseudo parameter: ${logicalId} resolved to ${logOperand(resolver, valueStr, context)}`
    );
    return pseudoValue;
  }

  // `displayMasked` strips control characters; `displayIdent` would quote and bound the id,
  // breaking scrub.ts's patterns.
  const loggedLogicalId = displayMasked(resolver, logicalId, context);
  const notFoundMsg = `Ref ${loggedLogicalId} not found (not a resource, parameter, or pseudo parameter)`;
  if (context.bestEffort || fallback === 'GetAtt') {
    resolver.logger.debug(notFoundMsg);
  } else {
    resolver.logger.warn(notFoundMsg);
  }
  // Non-retryable: the template-controlled id would reach the substring-matching retry classifier.
  throw markNonRetryable(new Error(`Ref ${loggedLogicalId} not found`));
}

export function resolveRefValue(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  context: ResolverContext
): string {
  // Pass the callback only when the bag exists: it makes the lookup skip masks, which must then be
  // refused.
  const canRefuse = context.redactedAttributeReads !== undefined;
  return cfnRefValueFromPhysicalId(
    resource.resourceType,
    resource.physicalId,
    canRefuse
      ? refStateLookupFromResource(resource, (key) =>
          noteRefStateMask(resolver, logicalId, key, context)
        )
      : refStateLookupFromResource(resource)
  );
}

/** Keep the `Ref <id> (state key <key>)` shape: the refusal message refers to it. */
export function noteRefStateMask(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  key: string,
  context: ResolverContext
): void {
  pushRedactedAttributeRead(resolver, context, {
    kind: 'ref-state-key',
    logicalId,
    key,
    display: `Ref ${displayMasked(resolver, logicalId, context)} (state key ${key})`,
  });
}
