import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasAddressablePhysicalId,
  unaddressableUpdateRefusalMessage,
} from '../../../state/malformed-resources-bag.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import { peekRoutingForLabel, recreateDirectionFor } from '../routing.js';
import { isOwedOnly, unsentCredentialKeysOf } from '../../create-only-credential-reads.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { secretResendOf } from '../../secret-resends.js';
import { warnOfUnsentCredential } from './unsent-credential-reads.js';
import { refuseRedactedAttributeReads } from '../masking.js';
import type { resolveUpdateInputs } from './resolve-inputs.js';
import type { compareWithRecord } from './compare-record.js';

/**
 * Must run AFTER the no-change skip; it only exists so the literal `***` is never sent. Returns the
 * marked properties the update goes on without: they stay marked.
 */
export function refuseUpdateRedactedReads(
  engine: DeployEngine,
  stackName: string,
  logicalId: string,
  change: ResourceChange,
  resolved: Awaited<ReturnType<typeof resolveUpdateInputs>>,
  compared: Awaited<ReturnType<typeof compareWithRecord>>
): string[] {
  const { resourceType, context, typeChanged, lostChild, currentResource, currentProps } = resolved;
  const { movedAsWritten, unsettledNames, pendingParameterLeaves, otherFreshAt } = compared;
  const unsentCredentialKeys = unsentCredentialKeysOf(engine, stackName, logicalId);
  const owedOnly = (key: string): boolean =>
    (change.propertyChanges ?? []).some(
      (pc) => pc.path === key && isOwedOnly(pc, currentResource, resolved.desiredProps)
    );
  refuseRedactedAttributeReads(
    logicalId,
    resourceType,
    context,
    unsentCredentialKeys && {
      keys: unsentCredentialKeys,
      leavesUnsent: (key) =>
        !typeChanged &&
        lostChild === undefined &&
        recreateDirectionFor(engine.options, stackName, logicalId) === undefined &&
        currentResource.provisionedBy !== 'cc-api' &&
        peekRoutingForLabel(
          engine.providerRegistry,
          engine.options,
          change,
          currentResource,
          stackName,
          logicalId
        ) === 'sdk' &&
        !(change.propertyChanges ?? []).some((pc) => pc.requiresReplacement) &&
        (!movedAsWritten(key) || owedOnly(key)) &&
        !unsettledNames.has(key) &&
        !pendingParameterLeaves.has(key) &&
        otherFreshAt(key).length === 0 &&
        currentProps[key] !== undefined &&
        holdsMaskLeaf(currentProps[key]),
    }
  );
  const left = [...(unsentCredentialKeys ?? [])].filter(owedOnly);
  if (left.length === 0) return left;
  engine.secretsRun.unrevertedReaders.set(
    logicalId,
    new Map(left.map((key) => [key, secretResendOf(currentResource, key)!]))
  );
  const reads = (context.redactedAttributeReads ?? []).map((read) => read.display);
  warnOfUnsentCredential(engine, logicalId, left, [...new Set(reads)]);
  return left;
}

/** Nested stacks address by name unless on Cloud Control. */
export function refuseUnaddressableUpdate(
  engine: DeployEngine,
  stackName: string,
  logicalId: string,
  record: ResourceState
): void {
  const byName =
    record.resourceType === 'AWS::CloudFormation::Stack' && record.provisionedBy !== 'cc-api';
  if (byName || hasAddressablePhysicalId(record)) return;
  throw markRefusedBeforeApplying(
    markNonRetryable(
      new CdkdError(
        unaddressableUpdateRefusalMessage(
          stackName,
          engine.stackRegion,
          logicalId,
          record.resourceType,
          engine.options.refusalRecovery
        ),
        STATE_RESOURCES_MALFORMED
      )
    )
  );
}
