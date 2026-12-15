import { markRefusedBeforeApplying } from '../../deployment/prior-attempt-scope.js';
import { markNameCollision, markNonRetryable } from '../../deployment/retryable-errors.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { recordSetNameKey } from '../../deployment/cc-create-keys.js';
import { UNREVIEWED_HELD_KEY_TYPES } from '../unreviewed-safety.generated.js';

/** Match Cloud Control's primaryIdentifier ordering, including composite keys. */
export function declaredCreateKey(
  resourceType: string,
  properties: Record<string, unknown>
): string | undefined {
  const fields = UNREVIEWED_HELD_KEY_TYPES.get(resourceType);
  if (!fields?.length) return undefined;
  if (resourceType === 'AWS::ApiGateway::Account') return 'ApiGatewayAccount';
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
 * A create handler that may update something existing (#8274) can return
 * its identifier on either SUCCESS or FAILED. Neither proves it created the
 * holder. Refuse before sending whenever the desired state names the whole
 * key, otherwise before adopting the result or deleting a supposed remnant.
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
  // Only the caller's own old copy, never a sibling or an ambiguous AWS
  // outcome, can enter the existing --replace name-holder proof (#3979).
  if (phase === 'before' && holder === logicalId) markNameCollision(error);
  throw preflight ? markRefusedBeforeApplying(error) : error;
}
