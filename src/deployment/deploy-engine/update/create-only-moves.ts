import { type DeployEngine } from '../../deploy-engine.js';
import { getCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';
import { tryGetTopLevelWriteOnlyProperties } from '../../../provisioning/write-only-properties.js';
import { generatedNameInScope } from '../../../provisioning/resource-name.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { resolvedCreateOnlyMove } from '../../../analyzer/diff-calculator/resolved-create-only-move.js';
import { containsIntrinsic } from '../../../analyzer/diff-calculator/shared.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { previewReadersReplacedBy } from '../execute/fallback-replaced-readers.js';
import {
  differsOnlyInNumberText,
  numberSpellingRefusal,
  readsInputs,
} from '../../number-spelling-refusal.js';

// Built on first use: the registry takes a logger, which must not run at import.
let defaultRules: ReplacementRulesRegistry | undefined;

export interface ResolvedCreateOnlyInputs {
  readonly engine: DeployEngine;
  readonly logicalId: string;
  readonly resourceType: string;
  readonly template: CloudFormationTemplate | undefined;
  readonly current: Readonly<Record<string, unknown>>;
  readonly desired: Readonly<Record<string, unknown>>;
  readonly physicalId?: string | undefined;
}

function rulesOf(engine: DeployEngine): ReplacementRulesRegistry {
  return (
    engine.diffCalculator.replacementRules ?? (defaultRules ??= new ReplacementRulesRegistry())
  );
}

/**
 * Keys a secret value empties over a plainly recorded one, where the type replaces for that. Their
 * redacted form hides the empty string, which is itself nothing to hide.
 */
export function emptiedKeys(
  inputs: ResolvedCreateOnlyInputs,
  resolved: Readonly<Record<string, unknown>>
): ReadonlySet<string> {
  const keys = rulesOf(inputs.engine).rules.get(inputs.resourceType)?.replacedWhenEmptied ?? [];
  return new Set(
    [...keys].filter((key) => {
      const recorded = inputs.current[key];
      return (
        resolved[key] === '' &&
        Object.hasOwn(inputs.desired, key) &&
        typeof recorded === 'string' &&
        !mentionsMask(recorded) &&
        !valueMentionsDynamicReference(recorded)
      );
    })
  );
}

/**
 * The plan read an empty string that this deploy filled in, so a rule that replaces on emptying
 * judges the resolved value, NoEcho or not.
 */
export function filledInByDeploy(
  inputs: ResolvedCreateOnlyInputs,
  pc: PropertyChange,
  resolved: Readonly<Record<string, unknown>>
): boolean {
  const { resourceType, current } = inputs;
  const value = resolved[pc.path];
  const rules = rulesOf(inputs.engine);
  return (
    rules.rules.get(resourceType)?.replacedWhenEmptied?.has(pc.path) === true &&
    pc.newValue === '' &&
    typeof value === 'string' &&
    value !== '' &&
    !rules.requiresReplacement(resourceType, pc.path, current[pc.path], value, {
      oldProperties: current,
      newProperties: resolved,
    })
  );
}

async function verdictOf(inputs: ResolvedCreateOnlyInputs, key: string) {
  const { engine, resourceType, logicalId } = inputs;
  const { current, desired } = canonicalBagsOf(inputs);
  const rules = rulesOf(engine);
  return resolvedCreateOnlyMove({
    rules,
    resourceType,
    key,
    current: current[key],
    desired: desired[key],
    siblings: {
      oldProperties: current,
      newProperties: desired,
      physicalId: inputs.physicalId,
      generatedName: () => generatedNameInScope(resourceType, logicalId),
    },
    createOnlyPaths: rules.isClassified(resourceType, key)
      ? []
      : await getCreateOnlyPropertyPaths(resourceType),
    updatePolicy: inputs.template?.Resources?.[logicalId]?.UpdatePolicy,
  });
}

const canonicalBags = new WeakMap<
  ResolvedCreateOnlyInputs,
  { current: Record<string, unknown>; desired: Record<string, unknown> }
>();
function canonicalBagsOf(inputs: ResolvedCreateOnlyInputs) {
  let bags = canonicalBags.get(inputs);
  if (bags === undefined) {
    const canonicalize = makeCanonicalizePropertiesFn(inputs.engine.providerRegistry);
    bags = {
      current: canonicalize(inputs.resourceType, structuredClone({ ...inputs.current })),
      desired: canonicalize(inputs.resourceType, structuredClone({ ...inputs.desired })),
    };
    canonicalBags.set(inputs, bags);
  }
  return bags;
}

export async function readersReplacedWith(
  inputs: ResolvedCreateOnlyInputs,
  change: ResourceChange,
  rows: readonly PropertyChange[]
): Promise<ResourceChange[]> {
  const plan = inputs.engine.replacementRun.plan;
  if (plan === undefined || inputs.template === undefined) return [];
  const asReplacement: ResourceChange = {
    ...change,
    propertyChanges: rows.map((pc) => ({ ...pc, requiresReplacement: true })),
  };
  return previewReadersReplacedBy(
    inputs.engine.diffCalculator,
    new Map([...plan, [inputs.logicalId, asReplacement]]),
    inputs.template,
    inputs.logicalId
  );
}

function warnUncomparable(inputs: ResolvedCreateOnlyInputs, paths: readonly string[]): void {
  const { engine, logicalId } = inputs;
  engine.logger.warn(
    safeMsg`${logicalId}: the create-only ${paths.join(', ')} differs from its record only where a NoEcho or dynamic-reference value is recorded, so cdkd cannot tell whether it moved. It is not replaced, so a change there is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
  );
}

/**
 * AWS never returns a write-only value, so a readback could only ever answer "replace" for a
 * secret one: judge it by the resolved value alone.
 */
export async function isUnreadableInPlaceCeiling(
  inputs: ResolvedCreateOnlyInputs,
  pc: PropertyChange,
  producerReplaced: (property: string) => boolean
): Promise<boolean> {
  // A plan can announce a replacement of the producer that the deploy then does not make.
  const compared =
    pc.inPlacePropagated === true ||
    pc.nestedCreateOnlyCeiling === true ||
    (pc.replacementPropagated === true && !producerReplaced(pc.path));
  if (!compared) return false;
  if (rulesOf(inputs.engine).isClassified(inputs.resourceType, pc.path)) return false;
  const writeOnly = await tryGetTopLevelWriteOnlyProperties(inputs.resourceType);
  return writeOnly?.has(pc.path) !== false;
}

/**
 * A whole create-only property that no update can write and no readback can confirm, where only a
 * hidden value may have moved. The provider must see it as unchanged, or it refuses the update.
 */
export async function holdsHiddenCreateOnly(
  inputs: ResolvedCreateOnlyInputs,
  key: string,
  alreadyWarned: boolean
): Promise<boolean> {
  const { engine, resourceType } = inputs;
  if (rulesOf(engine).isClassified(resourceType, key)) return false;
  const paths = await getCreateOnlyPropertyPaths(resourceType);
  if (!paths.some((path) => path.length === 1 && path[0] === key)) return false;
  const writeOnly = await tryGetTopLevelWriteOnlyProperties(resourceType);
  if (writeOnly?.has(key) !== true) return false;
  if ((await verdictOf(inputs, key)).verdict === 'replace') return false;
  if (!alreadyWarned) warnUncomparable(inputs, [key]);
  return true;
}

/**
 * Compare only the type's nested create-only paths, never the whole property: a moved mutable
 * sibling must keep the in-place update.
 */
export async function nestedCeilingMoved(
  inputs: ResolvedCreateOnlyInputs,
  key: string,
  freshNoEcho: boolean
): Promise<boolean> {
  const move = await verdictOf(inputs, key);
  if (move.verdict === 'replace') return true;
  if (move.verdict === 'uncomparable') warnUncomparable(inputs, move.paths);
  else if (freshNoEcho) warnUncomparable(inputs, [key]);
  return false;
}

/**
 * The diff resolves against pre-deploy state, so a create-only value can move only once resolved;
 * CloudFormation replaces such a resource.
 */
export async function raiseResolvedCreateOnlyReplacements(
  inputs: ResolvedCreateOnlyInputs & {
    readonly change: ResourceChange;
    readonly templateProperties: Readonly<Record<string, unknown>>;
    readonly judged: (key: string) => boolean;
    readonly stackName: string;
    readonly emptied?: ReadonlySet<string>;
    readonly approve: (
      rows: readonly PropertyChange[],
      alsoReplaced: () => Promise<readonly ResourceChange[]>
    ) => Promise<boolean>;
    readonly declinedError: (paths: string) => Error;
  }
): Promise<void> {
  const { engine, logicalId, change, current, emptied = new Set<string>() } = inputs;
  const desired = {
    ...inputs.desired,
    ...Object.fromEntries([...emptied].map((key) => [key, ''])),
  };
  const bags = { ...inputs, desired };
  const onlyRespelled = (key: string): boolean =>
    readsInputs(inputs.templateProperties[key], engine.replacementRun.numberSpellings.readers) &&
    differsOnlyInNumberText(
      current[key],
      desired[key],
      engine.replacementRun.numberSpellings.respellings
    );
  const planned = (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
  // The plan replaces for a nested stack's output before it knows the value.
  const respelledRows = planned.filter((pc) => onlyRespelled(pc.path.split('.')[0]!));
  if (respelledRows.length > 0) {
    throw numberSpellingRefusal(
      inputs.stackName,
      logicalId,
      respelledRows.map((pc) => pc.path),
      { midDeploy: true }
    );
  }
  if (planned.length > 0) return;
  const candidates = [...new Set([...Object.keys(current), ...Object.keys(desired)])].filter(
    (key) =>
      !inputs.judged(key) &&
      (emptied.has(key) || containsIntrinsic(inputs.templateProperties[key])) &&
      keyOrderFreeJson(current[key]) !== keyOrderFreeJson(desired[key])
  );
  const raised: Array<{ key: string; paths: readonly string[] }> = [];
  for (const key of candidates) {
    const move = await verdictOf(bags, key);
    if (move.verdict === 'uncomparable') warnUncomparable(inputs, move.paths);
    else if (move.verdict === 'replace') raised.push({ key, paths: move.paths });
  }
  if (raised.length === 0) return;
  const respelled = raised.filter(({ key }) => onlyRespelled(key));
  if (respelled.length > 0) {
    throw numberSpellingRefusal(
      inputs.stackName,
      logicalId,
      respelled.flatMap(({ paths }) => paths),
      { midDeploy: true }
    );
  }
  const rows: PropertyChange[] = raised.map(({ key }) => {
    const existing = change.propertyChanges?.find((pc) => pc.path === key);
    const {
      inPlacePropagated: _inPlace,
      replacementPropagated: _replaced,
      nestedCreateOnlyCeiling: _nested,
      provisionalReplacement: _provisional,
      ...row
    } = existing ?? { path: key, oldValue: current[key], newValue: desired[key] };
    return { ...row, requiresReplacement: true };
  });
  const paths = raised.flatMap((r) => r.paths).join(', ');
  let cascade: readonly ResourceChange[] = [];
  const previewCascade = async (): Promise<readonly ResourceChange[]> =>
    (cascade = await readersReplacedWith(inputs, change, rows));
  if (!(await inputs.approve(rows, previewCascade))) {
    throw inputs.declinedError(paths);
  }
  const also =
    cascade.length === 0
      ? ''
      : `; so are the readers it holds a create-only reference for (${cascade.map((c) => c.logicalId).join(', ')})`;
  engine.logger.warn(
    safeMsg`${logicalId}: the create-only ${paths} moved once resolved (its value was known only during this deploy): ${logicalId} is replaced, as CloudFormation replaces it${also}.`
  );
  const keys = new Set(raised.map((r) => r.key));
  change.propertyChanges = [
    ...(change.propertyChanges ?? []).filter((pc) => !keys.has(pc.path)),
    ...rows,
  ];
  engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
}
