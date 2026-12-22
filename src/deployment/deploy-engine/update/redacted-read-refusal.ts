import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceChange } from '../../../types/state.js';
import { peekRoutingForLabel, recreateDirectionFor } from '../routing.js';
import { unsentCredentialKeysOf } from '../../create-only-credential-reads.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { refuseRedactedAttributeReads } from '../masking.js';
import type { resolveUpdateInputs } from './resolve-inputs.js';
import type { compareWithRecord } from './compare-record.js';

/** Must run AFTER the no-change skip; it only exists so the literal `***` is never sent. */
export function refuseUpdateRedactedReads(
  engine: DeployEngine,
  stackName: string,
  logicalId: string,
  change: ResourceChange,
  resolved: Awaited<ReturnType<typeof resolveUpdateInputs>>,
  compared: Awaited<ReturnType<typeof compareWithRecord>>
): void {
  const { resourceType, context, typeChanged, lostChild, currentResource, currentProps } = resolved;
  const { movedAsWritten, unsettledNames, pendingParameterLeaves, otherFreshAt } = compared;
  const unsentCredentialKeys = unsentCredentialKeysOf(engine, stackName, logicalId);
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
        !movedAsWritten(key) &&
        !unsettledNames.has(key) &&
        !pendingParameterLeaves.has(key) &&
        otherFreshAt(key).length === 0 &&
        currentProps[key] !== undefined &&
        holdsMaskLeaf(currentProps[key]),
    }
  );
}
