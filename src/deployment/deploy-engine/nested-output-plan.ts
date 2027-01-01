import { isDeepStrictEqual } from 'node:util';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { ResourceChange, StackState } from '../../types/state.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResolverContext } from '../intrinsic-resolver/context.js';
import {
  COMPUTED_READ,
  computedGetAttOwners,
  extractGetAttRefs,
} from '../../analyzer/diff-calculator/in-place-promotion.js';
import {
  followsPlannedMover,
  moversOfRead,
} from '../../analyzer/diff-calculator/sibling-moved-attrs.js';
import { referencedLogicalIds } from '../../analyzer/skipped-outputs.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import {
  findAffectedExports,
  inPlaceUpdateMayMove,
  isCustomResourceType,
  type NestedOutputsStay,
} from '../export-change-guard.js';
import { resolveUpdateInputs } from './update/resolve-inputs.js';
import { hasNoUpdateHandler } from '../../provisioning/create-only-properties.js';
import { withLogMuted } from '../../utils/log-mute.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const OUTPUT_READ_PREFIX = 'Outputs.';

/** `NestedStackProvider`'s, absent from every other provider. */
interface NestedOutputPlanner {
  planOutputs(
    logicalId: string,
    properties: Record<string, unknown>,
    changesAlongside: boolean
  ): Promise<ReadonlyMap<string, unknown> | undefined>;
}

/**
 * `replaces`, plus every replacement the plan leaves to the deploy: nothing refuses one of those
 * for a value read across a nested stack's boundary.
 */
export function mayReplace(
  engine: DeployEngine,
  planned: ReadonlyMap<string, ResourceChange>,
  replaces: (logicalId: string) => boolean
): (logicalId: string) => boolean {
  // An update AWS refuses becomes a replacement under these, and takes what depends on it along.
  const anyMayBeReplaced =
    (engine.options.replace === true || engine.options.forceStatefulRecreation === true) &&
    [...planned.values()].some(
      (change) => change.changeType === 'UPDATE' && change.resourceType !== NESTED_STACK_TYPE
    );
  return (logicalId) => {
    const change = planned.get(logicalId);
    return (
      anyMayBeReplaced ||
      (change?.changeType === 'UPDATE' && hasNoUpdateHandler(change.resourceType)) ||
      replaces(logicalId) ||
      change?.providerReplacement !== undefined ||
      change?.propertyChanges?.some((pc) => pc.requiresReplacement) === true
    );
  };
}

/**
 * Whether `value` reads an attribute another resource can move while its owner has no change (an
 * Elastic IP, its instance's address). That resource can be in any stack, so no plan rules it out,
 * except for one the owner itself names: the owner is read again where that one is elsewhere.
 */
function readsSiblingMoved(
  value: unknown,
  template: CloudFormationTemplate,
  planned: ReadonlyMap<string, ResourceChange>,
  resources: StackState['resources']
): boolean {
  if (followsPlannedMover(value, planned, template, resources)) return true;
  const moves = (logicalId: string, attribute: string): boolean =>
    moversOfRead(template.Resources?.[logicalId]?.Type ?? '', attribute)?.some(
      (mover) => mover.namedByOwner !== true
    ) === true;
  return (
    computedGetAttOwners(value).some((logicalId) => moves(logicalId, COMPUTED_READ)) ||
    [...extractGetAttRefs(value)].some(([logicalId, attributes]) =>
      [...attributes].some((attribute) => moves(logicalId, attribute))
    )
  );
}

/**
 * Whether the outputs read from an updating nested stack keep their values, by the nested stack's
 * own plan. Any doubt answers no.
 */
export function nestedOutputPlans(
  engine: DeployEngine,
  {
    stackName,
    template,
    parameterValues,
    conditions,
    currentState,
    planned,
    changes,
    replaces,
    diffResolverContext,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    currentState: StackState;
    planned: ReadonlyMap<string, ResourceChange>;
    /** `planned` without the updates only an unmeasured attribute brings in. */
    changes: ReadonlyMap<string, ResourceChange>;
    replaces: (logicalId: string) => boolean;
    diffResolverContext: ResolverContext;
  }
): NestedOutputsStay {
  const plans = new Map<string, Promise<ReadonlyMap<string, unknown> | undefined>>();
  const replacedAtAll = mayReplace(engine, planned, replaces);

  const plan = async (logicalId: string): Promise<ReadonlyMap<string, unknown> | undefined> => {
    const change = changes.get(logicalId);
    const provider = engine.providerRegistry.getProvider(
      NESTED_STACK_TYPE
    ) as unknown as Partial<NestedOutputPlanner>;
    if (change?.desiredProperties === undefined || typeof provider.planOutputs !== 'function') {
      return undefined;
    }
    const passed = change.desiredProperties;
    if (!(await readsStay(passed))) return undefined;
    // Resolving one would read a secret.
    if (
      valueMentionsDynamicReference(passed) ||
      valueMentionsDynamicReference(await engine.resolver.resolve(passed, diffResolverContext))
    ) {
      return undefined;
    }
    const { resolvedProps, context, updateSecrets } = await resolveUpdateInputs(
      engine,
      logicalId,
      change,
      currentState.resources,
      stackName,
      template,
      parameterValues,
      conditions,
      { planOnly: true }
    );
    if ((context.redactedAttributeReads?.length ?? 0) > 0 || mentionsMask(resolvedProps)) {
      return undefined;
    }
    const changesAlongside = [...planned].some(
      ([id, other]) => id !== logicalId && other.changeType !== 'NO_CHANGE'
    );
    return withCurrentResourceSecrets(updateSecrets, () =>
      provider.planOutputs!(logicalId, resolvedProps, changesAlongside)
    );
  };

  /** Whether everything `value` reads is already what the deploy will pass. */
  const readsStay = async (value: unknown): Promise<boolean> => {
    const read = takenFnIfArms(value, conditions);
    if (readsSiblingMoved(read, template, planned, currentState.resources)) return false;
    const attributeReads = extractGetAttRefs(read);
    const computed = new Set(computedGetAttOwners(read));
    for (const logicalId of referencedLogicalIds({ Value: read })) {
      if (replacedAtAll(logicalId)) return false;
      const change = planned.get(logicalId);
      if (change === undefined || change.changeType === 'NO_CHANGE') continue;
      const reads = attributeReads.get(logicalId);
      if (
        change.changeType !== 'UPDATE' ||
        isCustomResourceType(change.resourceType) ||
        reads === undefined ||
        computed.has(logicalId)
      ) {
        return false;
      }
      if (await stay(logicalId, reads)) continue;
      const verdict = inPlaceUpdateMayMove(
        change,
        reads,
        planned,
        replaces,
        conditions,
        currentState.resources[logicalId]?.attributes
      );
      if (verdict !== 'unchanged') return false;
    }
    return true;
  };

  const stay: NestedOutputsStay = async (logicalId, reads, value) => {
    if (readsSiblingMoved(value, template, planned, currentState.resources)) return false;
    const change = changes.get(logicalId);
    if (change?.changeType !== 'UPDATE' || change.resourceType !== NESTED_STACK_TYPE) return false;
    if (![...reads].every((read) => read.startsWith(OUTPUT_READ_PREFIX))) return false;
    let found = plans.get(logicalId);
    if (found === undefined) {
      // A plan that fails proves nothing; the refusal it would have lifted stands.
      found = withLogMuted(() => plan(logicalId))
        .catch(() => undefined)
        // The planned deploy stopped the renderer this one shares with it.
        .finally(() => getLiveRenderer().start());
      plans.set(logicalId, found);
    }
    const staying = await found;
    const recorded = currentState.resources[logicalId]?.attributes ?? {};
    // An interrupted deploy can leave the nested stack's record ahead of this one's.
    return (
      staying !== undefined &&
      [...reads].every((read) => {
        const key = read.slice(OUTPUT_READ_PREFIX.length);
        return staying.has(key) && isDeepStrictEqual(staying.get(key), recorded[read]);
      })
    );
  };
  return stay;
}

/** The outputs of this stack whose published values the plan keeps, with those values. */
export async function stayingOutputs(
  input: Omit<Parameters<typeof findAffectedExports>[0], 'unmoved'>
): Promise<ReadonlyMap<string, unknown>> {
  const { template, currentState } = input;
  // A masked or reference value cannot be compared, so nothing says it stays.
  const outputs = Object.fromEntries(
    Object.entries(template.Outputs ?? {}).filter(
      ([key, output]) =>
        Object.hasOwn(currentState.outputs, key) &&
        !mentionsMask(currentState.outputs[key]) &&
        !readsSiblingMoved(
          takenFnIfArms(output, input.conditions),
          template,
          input.changes,
          currentState.resources ?? {}
        ) &&
        !valueMentionsDynamicReference([output, currentState.outputs[key]])
    )
  );
  const published = Object.fromEntries(
    Object.keys(outputs).map((key) => [key, currentState.outputs[key]])
  );
  const affected = await findAffectedExports({
    ...input,
    exact: true,
    template: {
      ...template,
      // Without its export name, so an export sharing another output's name is not taken for it.
      Outputs: Object.fromEntries(
        Object.entries(outputs).map(([key, { Export: _export, ...output }]) => [key, output])
      ),
    },
    currentState: {
      outputs: published,
      ...(currentState.resources && { resources: currentState.resources }),
    },
  });
  // One that only might move counts too: the parent could not undo the update that moved it.
  const moved = new Set(affected.filter((a) => a.planned !== true).map((a) => a.exportName));
  return new Map(Object.entries(published).filter(([key]) => !moved.has(key)));
}
