import {
  outputsOfChild,
  leftByRollback,
} from '../../../deployment/deploy-engine/output-generations.js';
import type { NestedStackProvider } from '../nested-stack-provider.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { DeployEngine, type DeployResult } from '../../../deployment/deploy-engine.js';
import { getCurrentResourceSecrets } from '../../../deployment/resource-secrets-scope.js';
import { snapshotPassProvenance } from '../../../deployment/secret-redaction/reference-provenance.js';
import {
  isPassedInDoubt,
  passedParameterClassesOf,
  passedParameterTextsOf,
} from '../../../deployment/masked-property-fingerprints.js';
import { getCurrentProducerRegions } from '../../../deployment/producer-regions-scope.js';
import { getNestedApprovalRelease } from '../../../deployment/nested-approval-scope.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../nested-stack-context.js';
import { childStackTags } from '../../stack-tags.js';
import { childRowTags } from './row-tags.js';
import { resolvedParentStackNameOf } from './shared.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import {
  carriesInheritedRedaction,
  passedNoEchoParametersOf,
  physicalNameCopiesOf,
} from '../../../deployment/secret-redaction.js';
import {
  handedOnCutParameters,
  withCutParameters,
} from '../../../deployment/secret-redaction/cut-parameter-scope.js';
import { earlierOptionsOf } from '../../../deployment/deploy-engine/earlier-run.js';
import { untrimmedOptionsOf } from '../../../deployment/deploy-engine/untrimmed-run.js';
import { passedHeldTextsOf } from '../../../deployment/held-noecho-references.js';
import {
  markStackBoundary,
  withChildJournalProbe,
} from '../../../deployment/prior-attempt-scope.js';

export async function runChildDeploy(
  this: NestedStackProvider,
  parentCtx: NestedStackProviderContext,
  logicalId: string,
  childStackName: string,
  childRegion: string,
  childTemplate: CloudFormationTemplate,
  childParameters: Record<string, string>,
  grandchildTemplates: Record<string, string>,
  rowTags?: unknown
): Promise<number> {
  const rowOwn = childRowTags(rowTags, getCurrentResourceSecrets());
  if (rowOwn.tags === undefined) {
    this.logger.warn(
      safeMsg`Nested stack ${displayIdent(logicalId)}: its Tags are not a list of string Key/Value pairs, so only the parent stack's tags are applied to its resources.`
    );
  }
  for (const key of rowOwn.withheld) {
    this.logger.warn(
      safeMsg`Nested stack ${displayIdent(logicalId)}: its tag ${key} is not applied to the nested stack's resources: its value holds a secret (a NoEcho value, or a secret cdkd cannot pass down as its {{resolve:...}} reference), which cdkd does not write to state.`
    );
  }
  const stackTags = childStackTags(parentCtx.options?.stackTags, rowOwn.tags);
  // Resolved secrets are plaintext in params; child redacts from this bag. Never log or enumerate
  // its keys.
  const inheritedSecrets = getCurrentResourceSecrets();
  const passedClasses = passedParameterClassesOf(inheritedSecrets);
  const childEngine = new DeployEngine(
    parentCtx.stateBackend,
    parentCtx.lockManager,
    parentCtx.dagBuilder!,
    parentCtx.diffCalculator!,
    parentCtx.providerRegistry,
    {
      // Options spread to the child unvalidated: any option naming a stack or resource must be
      // scoped by stack name before being inherited.
      ...(parentCtx.options ?? {}),
      // Always overwrite parameters: inheriting the parent's CLI --parameters would leak into
      // same-named child parameters.
      parameters: childParameters,
      onDestructivePlan: undefined,
      ...(inheritedSecrets && carriesInheritedRedaction(inheritedSecrets) && { inheritedSecrets }),
      // Always set, even without maskable secrets, so a grandchild never inherits its
      // grandparent's copies through the options spread.
      inheritedPhysicalNameCopies: inheritedPhysicalNameCopiesOf(inheritedSecrets),
      inheritedReferenceProvenance: snapshotPassProvenance(inheritedSecrets),
      ...(passedClasses && { passedParameterClasses: passedClasses }),
      passedInDoubt: isPassedInDoubt(inheritedSecrets),
      passedParameterTexts: passedParameterTextsOf(inheritedSecrets),
      passedNoEchoParameters: passedNoEchoParametersOf(inheritedSecrets),
      passedHeldTexts: passedHeldTextsOf(inheritedSecrets),
      earlier: earlierOptionsOf(inheritedSecrets),
      untrimmed: untrimmedOptionsOf(inheritedSecrets),
      inheritedProducerRegions: getCurrentProducerRegions(),
      stackTags,
      onApprovalSettled: getNestedApprovalRelease(),
      parentStackInfo: {
        parentStack: parentCtx.parentStackName,
        parentLogicalId: logicalId,
        parentRegion: parentCtx.parentRegion,
        parentResolvedStackName: () => resolvedParentStackNameOf(parentCtx),
      },
    },
    childRegion,
    parentCtx.exportIndexStore
  );

  const childCtx: NestedStackProviderContext = {
    ...parentCtx,
    parentStackName: childStackName,
    parentResolvedStackName: () => {
      const name = childEngine.runResolvedStackName?.();
      return typeof name === 'string' ? name : undefined;
    },
    parentRegion: childRegion,
    nestedTemplates: grandchildTemplates,
    options: { ...(parentCtx.options ?? {}), stackTags },
    childUnaddressed: undefined,
  };

  const outcome = await withChildJournalProbe(childStackName, () =>
    withNestedStackContext(childCtx, () =>
      withCutParameters(handedOnCutParameters(inheritedSecrets), () =>
        childEngine.deploy(childStackName, childTemplate)
      )
    )
  );
  if ('error' in outcome) {
    throw markStackBoundary(outcome.error, outcome.leftNothing, leftByRollback(childEngine));
  }
  const childResult = outcome.result;
  noteChildRun(parentCtx, childResult, outputsOfChild(childEngine, childTemplate));
  return childResult.deleteSkipped + (childResult.queuedRemovals ?? 0);
}

/**
 * If a row ever runs the child twice, orphaned counts must ADD (the re-run reports 0); skipped
 * DELETEs keep only the last.
 */
export function noteChildRun(
  parentCtx: Pick<NestedStackProviderContext, 'childUnaddressed'>,
  result: DeployResult,
  { quietRuns = 0, ...outputs }: Partial<ReturnType<typeof outputsOfChild>> = {}
): void {
  const slot = parentCtx.childUnaddressed;
  if (!slot) return;
  const queuedRemovals = result.queuedRemovals ?? 0;
  const changed =
    result.created +
    result.updated -
    quietRuns +
    result.deleted +
    result.updatePartial +
    result.deleteSkipped;
  const changedNothing =
    changed + queuedRemovals === 0 && (slot.last ?? { changedNothing: true }).changedNothing;
  slot.last = {
    deleteSkipped: result.deleteSkipped,
    updatePartial: (slot.last?.updatePartial ?? 0) + result.updatePartial,
    ...(queuedRemovals > 0 && { queuedRemovals }),
    ...(changedNothing === true && { changedNothing }),
    ...outputs,
  };
}

function inheritedPhysicalNameCopiesOf(
  bag: ReturnType<typeof getCurrentResourceSecrets>
): ReadonlySet<string> | undefined {
  const copies = bag === undefined ? undefined : physicalNameCopiesOf.get(bag);
  return copies === undefined || copies.size === 0 ? undefined : new Set(copies);
}
