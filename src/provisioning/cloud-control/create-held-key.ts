import { markRefusedBeforeApplying } from '../../deployment/prior-attempt-scope.js';
import { markNameCollision, markNonRetryable } from '../../deployment/retryable-errors.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { recordSetNameKey } from '../../deployment/cc-create-keys.js';
import { UNREVIEWED_HELD_KEY_TYPES } from '../unreviewed-safety.generated.js';
import { readOnlyIdentifierPaths } from './declared-read-only.js';

export function declaredCreateKey(
  resourceType: string,
  properties: Record<string, unknown>
): string | undefined {
  const fields = UNREVIEWED_HELD_KEY_TYPES.get(resourceType);
  if (!fields?.length) return undefined;
  if (resourceType === 'AWS::ApiGateway::Account') return 'ApiGatewayAccount';
  // The create leaves these out, so AWS assigns them and the declared value names nothing.
  const assigned = readOnlyIdentifierPaths(resourceType);
  if (fields.some((field) => assigned.includes(field))) return undefined;
  const values: string[] = [];
  for (const field of fields) {
    const value = Object.hasOwn(properties, field) ? properties[field] : undefined;
    if (resourceType === 'AWS::Route53::RecordSet' && field === 'SetIdentifier' && value == null) {
      values.push('');
      continue;
    }
    if (typeof value === 'string' && value !== '') {
      values.push(
        resourceType === 'AWS::Route53::RecordSet' && field === 'Name'
          ? recordSetNameKey(value)
          : value
      );
    } else if (typeof value === 'number' || typeof value === 'boolean') values.push(String(value));
    else return undefined;
  }
  return values.join('|');
}

/**
 * Types whose create refuses these declared values when they are already in use. Add a type only
 * after measuring that refusal: a wrong row makes a second, untracked resource, and a wholly
 * declared identifier is no proof (AWS::M2::Deployment's is its application alone).
 */
const REFUSED_TAKEN_NAME: ReadonlyMap<string, readonly string[]> = new Map([
  // AlreadyExists, "A target with name 'x' already exists in this gateway" (measured, #9025).
  ['AWS::BedrockAgentCore::GatewayTarget', ['GatewayIdentifier', 'Name']],
]);

/** Whether re-sending this create can never make a second resource. */
export function unnamedReplayCollides(
  resourceType: string,
  properties: Record<string, unknown>
): boolean {
  const fields = REFUSED_TAKEN_NAME.get(resourceType);
  return (
    fields !== undefined &&
    fields.every((field) => {
      const value = Object.hasOwn(properties, field) ? properties[field] : undefined;
      return typeof value === 'string' && value !== '';
    })
  );
}

/**
 * A create handler may update an existing resource and return its id on SUCCESS or FAILED: neither
 * proves ownership.
 */
export function refuseHeldCreateKey(
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  phase: 'beforeDelete' | 'before' | 'success' | 'failure'
): void {
  const preflight = phase === 'before' || phase === 'beforeDelete';
  let holder: string | undefined;
  try {
    holder = getStackRecords()?.ccCreateKeys?.holder(
      resourceType,
      physicalId,
      logicalId,
      phase === 'beforeDelete'
    );
  } catch (error) {
    if (preflight && error instanceof Error) throw markRefusedBeforeApplying(error);
    throw error;
  }
  if (holder === undefined) return;
  const reason = preflight
    ? 'The create was not sent.'
    : `Cloud Control reported ${phase === 'success' ? 'success' : 'failure'}, but cdkd cannot prove this request created the resource. It was neither adopted nor deleted. Check its settings in AWS.`;
  const error = markNonRetryable(
    new ProvisioningError(
      safeMsg`${logicalId} (${resourceType}): Cloud Control create refused because ${holder} holds the same identifier in this stack. ` +
        reason +
        ' Keep the existing logical ID or choose a distinct identifier for the new resource.',
      resourceType,
      logicalId
    )
  );
  // Only the caller's own old copy may enter the --replace name-holder proof.
  if (phase === 'before' && holder === logicalId) markNameCollision(error);
  throw preflight ? markRefusedBeforeApplying(error) : error;
}
