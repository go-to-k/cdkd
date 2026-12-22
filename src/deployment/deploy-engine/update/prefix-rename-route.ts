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
 * A rename inside update() deletes the old IAM role/policy before the deploy succeeds, so replace
 * create-first instead.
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
  engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
}
