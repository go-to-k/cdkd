import { prefixRenameReason } from '../../../analyzer/diff-calculator/prefix-rename.js';
import { findPendingPrefixRenames } from '../../../cli/commands/prefix-migration-check.js';
import {
  PATTERN_B_NAME_PROPERTIES,
  getExplicitSkipPrefix,
} from '../../../provisioning/resource-name.js';
import type {
  PrefixRenameDirection,
  PropertyChange,
  ResourceChange,
  ResourceState,
  StackState,
} from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import { markNonRetryable } from '../../retryable-errors.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { isPinnedToCcApi } from '../routing.js';

/**
 * go-to-k/cdkd#7324: the engine's guarantee that no update it sends renames
 * an IAM role or managed policy inside the provider's `update()` (which
 * deletes the old copy before the deploy succeeds, whatever its
 * `UpdateReplacePolicy`). The plan marks the renames it can see
 * (`markPrefixRenames`); this catches an update the plan did not mark: a row
 * whose only change is a `NoEcho` value that turned out to have moved, a
 * record on Cloud Control (whose update never renames, so the diff leaves it)
 * that this update returns to its SDK provider (both types are `sdk-coverage`
 * sticky exemptions), or a row the engine updates on its own (a reader an
 * in-place replacement promotes mid-deploy, a lost child of a re-created
 * parent). Found where the update's route is known (the decision
 * `updateInPlace` takes, with no AWS call), it is replaced create-first like a
 * planned one, after the late questions a replacement only the deploy could
 * see gets (`approveLate`: the cross-prefix check and `--require-approval`).
 * Declined, nothing is sent: the update would rename it.
 *
 * A row the diff marked, one already replacing, or one of a type without a
 * declared-name property returns at the first checks; a type whose update
 * never renames returns at the record lookup's type check, so only a role or
 * managed policy pays a name derivation, and only a pending rename a routing
 * decision.
 */
export async function routeUnplannedPrefixRename(
  engine: DeployEngine,
  input: {
    stackName: string;
    logicalId: string;
    change: ResourceChange;
    currentResource: ResourceState;
    resolvedProps: Record<string, unknown>;
    replacing: boolean;
    approveLate: (pc: PropertyChange) => Promise<boolean>;
    /** Called on a decline: a cross-prefix refusal must not also count the resource kept. */
    uncountCrossPrefixKept: () => void;
  }
): Promise<void> {
  const { stackName, logicalId, change, currentResource } = input;
  if (change.prefixRename !== undefined || input.replacing) return;
  const nameProperty = PATTERN_B_NAME_PROPERTIES[currentResource.resourceType];
  if (nameProperty === undefined || currentResource.resourceType !== change.resourceType) return;
  const skipPrefix = getExplicitSkipPrefix();
  if (skipPrefix === undefined) return;
  const toPrefixed = !skipPrefix;
  const [pending] = findPendingPrefixRenames(
    stackName,
    { resources: { [logicalId]: currentResource } } as unknown as StackState,
    { toPrefixed }
  );
  if (pending === undefined) return;
  const route = engine.providerRegistry.getProviderFor({
    resourceType: change.resourceType,
    properties: input.resolvedProps,
    provisionedBy: currentResource.provisionedBy,
    previousProperties: currentResource.properties,
    ...(isPinnedToCcApi(engine.options, stackName, logicalId) && { forceCcApi: true }),
    quiet: true,
  });
  if (route.provisionedBy !== 'sdk') return;
  const direction: PrefixRenameDirection = toPrefixed ? 'adds-prefix' : 'drops-prefix';
  const asked: PropertyChange = {
    path: nameProperty,
    oldValue: pending.oldPhysicalId,
    newValue: pending.newPhysicalId,
    requiresReplacement: true,
  };
  if (!(await input.approveLate(asked))) {
    input.uncountCrossPrefixKept();
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId} (${change.resourceType}) is updated by its SDK provider, which renames it: ${prefixRenameReason(direction)}. The replacement was not approved (or was refused, see above), and any update would rename it, so nothing was sent. Re-run and approve it, or deploy with the other --prefix-user-supplied-names setting.`,
          'PREFIX_RENAME_NOT_APPROVED'
        )
      )
    );
  }
  engine.logger.warn(
    safeMsg`  ${logicalId} (${change.resourceType}) is updated by its SDK provider, which renames it (${prefixRenameReason(direction)}): replacing it create-first. The plan could not show this replacement.`
  );
  change.prefixRename = direction;
  // The plan promoted none of its readers: they are promoted when its node
  // completes, as an in-place row's that ended under a new id
  // (`enqueueReadersOfInPlaceReplacement`).
  engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
}
