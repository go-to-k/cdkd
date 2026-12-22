import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceChange } from '../../../types/state.js';
import { peekRoutingForLabel, recreateDirectionFor } from '../routing.js';
import { unsentCredentialKeysOf } from '../../create-only-credential-reads.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { refuseRedactedAttributeReads } from '../masking.js';
import type { resolveUpdateInputs } from './resolve-inputs.js';
import type { compareWithRecord } from './compare-record.js';

/**
 * The UPDATE arm's refusal of a read that resolved to the redaction mask
 * (split out of `provision-update.ts`).
 *
 * Issue #2274: the UPDATE twin of the CREATE arm's refusal — same
 * reason, and needed on BOTH because an existing dependent whose OTHER
 * properties changed is the commonest way to reach a redacted read.
 *
 * AFTER the no-change skip, not before it (go-to-k/cdkd#3662). The
 * refusal exists so the literal `***` is never SENT; a skip sends
 * nothing and leaves the record as it was. Refusing first failed a
 * deploy over a dependent the diff promoted only speculatively (a
 * reader of a nested stack's `Outputs.<Key>`, issue #3631) whose
 * resolved bag, masked read included, equals its record. A redacted
 * read resolves to the literal mask, so it passes the skip only where
 * the record holds the mask at that same position and nothing else
 * moved, which is exactly the case with nothing to send.
 *
 * go-to-k/cdkd#8832: a reader UPDATE the plan allowed to leave a create-only
 * credential unread passes only while each such property stays out of the
 * provider's call: unchanged as written and by fingerprint, settled, fed no
 * fresh value, no replacement, on the SDK provider (which skips it).
 */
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
