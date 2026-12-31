import { isRedactedRecordedValue } from '../../provisioning/redacted-delete-address.js';
import { safeMsg } from '../../utils/display-safe.js';
import { pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { carryLogOnlyValues, type RecordedSecretValues } from '../secret-redaction.js';
import type { ResourceState } from '../../types/state.js';
import {
  POLICY_LIST_FIELDS,
  type HeldInlinePolicyRemoval,
  type RollbackInlinePolicyWriters,
} from '../inline-policy-claims.js';
import { safe } from './messages.js';
import { maskedFailureText } from './failed-line.js';
import { addRecordNames, createOpMasker } from './names.js';
import type { RollbackExecutorContext, RollbackReplayResult } from './types.js';
import { currentAttemptGuard, isAttemptHold } from './attempt-guard.js';

/**
 * Run only after completed-op replay; before it, records may be the failed deploy's, so pass
 * `refuseAll`. Never write an unrecorded grant.
 */
export async function restoreHeldInlinePolicies(
  writers: RollbackInlinePolicyWriters,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  result: Pick<RollbackReplayResult, 'warnings' | 'failures'>,
  options: { refuseAll?: boolean } = {}
): Promise<void> {
  for (const removal of writers.takeHeldRemovals(stateResources)) {
    await restoreOne(removal, stateResources, stackName, ctx, result, options.refuseAll === true);
  }
}

async function restoreOne(
  { kind, holders, unreadable, unsettled }: HeldInlinePolicyRemoval,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: RollbackExecutorContext,
  result: Pick<RollbackReplayResult, 'warnings' | 'failures'>,
  refuseAll: boolean
): Promise<void> {
  const { logger } = ctx;
  // Print logical ids only: a policy or principal name can be secret-derived.
  const ids = [...new Set(holders.map((h) => h.logicalId))].map((id) => safe(id)).join(', ');
  const lost =
    safeMsg`the ${kind} it is on lacks that inline policy until the resource is next updated, or ` +
    safeMsg`${proseQuoted(
      pasteableCommand('cdkd drift', [{ hole: 'stack' }, { literal: '--revert' }]).command
    )} restores it`;
  if (refuseAll || unsettled.length > 0) {
    const pending = refuseAll ? ids : unsettled.map((id) => safe(id)).join(', ');
    logger.warn(
      safeMsg`  Rollback: an inline policy this rollback removed is recorded by ${ids}, but the ` +
        safeMsg`rollback of ${pending} has not completed, so that record may be the failed ` +
        safeMsg`deploy's and cdkd did not put it back; ${lost}.`
    );
    result.warnings++;
    return;
  }
  if (unreadable.length > 0) {
    logger.warn(
      safeMsg`  Rollback: an inline policy this rollback removed is recorded by ${ids}, and ` +
        safeMsg`${unreadable.map((id) => safe(id)).join(', ')} may record it too under a redacted ` +
        safeMsg`name, so cdkd did not put it back; ${lost}.`
    );
    result.warnings++;
    return;
  }
  const documents = holders.map((h) => serializedDocument(h.document));
  if (documents.some((d) => d === undefined)) {
    logger.warn(
      safeMsg`  Rollback: an inline policy this rollback removed is still recorded by ${ids}, but its ` +
        safeMsg`recorded document is absent or redacted, so cdkd did not put it back; ${lost}.`
    );
    result.warnings++;
    return;
  }
  if (new Set(documents).size > 1) {
    logger.warn(
      safeMsg`  Rollback: an inline policy this rollback removed is recorded by ${ids} with different ` +
        safeMsg`documents under one name on one ${kind}, so cdkd put neither back; ${lost}.`
    );
    result.warnings++;
    return;
  }
  const holder = holders[0]!;
  const secrets: RecordedSecretValues = new Map();
  for (const h of holders) {
    const bag = ctx.logOnlyNeedlesFor?.(h.logicalId);
    if (bag) carryLogOnlyValues(bag, secrets);
  }
  const masker = createOpMasker(logger, secrets);
  for (const h of holders) {
    const record = stateResources[h.logicalId];
    addRecordNames(
      masker,
      {
        logicalId: h.logicalId,
        resourceType: record?.resourceType,
        physicalId: record?.physicalId,
      },
      record
    );
  }
  try {
    const { provider, provisionedBy } = ctx.providerRegistry.getProviderFor({
      resourceType: 'AWS::IAM::Policy',
      provisionedBy: 'sdk',
    });
    if (provisionedBy !== 'sdk') {
      throw new Error('AWS::IAM::Policy is not routed to its SDK provider');
    }
    const properties = {
      PolicyName: holder.policyName,
      PolicyDocument: holder.document,
      [POLICY_LIST_FIELDS[kind]]: [holder.principal],
    };
    await currentAttemptGuard()?.admit({
      logicalId: holder.logicalId,
      physicalId: undefined,
      resourceType: 'AWS::IAM::Policy',
      kind: 'update',
      properties: [properties],
    });
    await provider.create(holder.logicalId, 'AWS::IAM::Policy', properties, {
      maskSecrets: masker.mask,
    });
  } catch (error) {
    logger.warn(
      maskedFailureText(
        safeMsg`  Rollback: could not put back the inline policy ${ids} records on its ${kind} ` +
          safeMsg`(${lost}): `,
        error,
        masker.mask
      )
    );
    // A hold keeps the segment journaled, so a deploy or a re-run settles it.
    if (isAttemptHold(error)) result.failures++;
    else result.warnings++;
    return;
  }
  logger.info(safeMsg`  Rollback: put back the inline policy ${ids} records on its ${kind}`);
  const holderType = stateResources[holder.logicalId]?.resourceType;
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'UPDATE',
    logicalId: holder.logicalId,
    ...(typeof holderType === 'string' && { resourceType: holderType }),
    provisionedBy: 'sdk',
    reason: `Put back the inline policy this resource records on its ${kind}, which the rollback had removed from it.`,
  });
}

function serializedDocument(document: unknown): string | undefined {
  if (typeof document === 'string') {
    return document.length > 0 && !isRedactedRecordedValue(document) ? document : undefined;
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return undefined;
  }
  return isRedactedRecordedValue(document) ? undefined : JSON.stringify(document);
}
