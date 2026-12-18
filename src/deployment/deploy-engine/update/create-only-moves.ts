import { type DeployEngine } from '../../deploy-engine.js';
import { getCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { resolvedCreateOnlyMove } from '../../../analyzer/diff-calculator/resolved-create-only-move.js';
import { containsIntrinsic } from '../../../analyzer/diff-calculator/shared.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { previewReadersReplacedBy } from '../execute/fallback-replaced-readers.js';

// Built on first use: the registry takes a logger, which must not run at import.
let defaultRules: ReplacementRulesRegistry | undefined;

/** What both checks below read of `compareWithRecord`'s bags. */
export interface ResolvedCreateOnlyInputs {
  readonly engine: DeployEngine;
  readonly logicalId: string;
  readonly resourceType: string;
  readonly template: CloudFormationTemplate | undefined;
  /** The record and the resolved bag as the no-change skip compares them. */
  readonly current: Readonly<Record<string, unknown>>;
  readonly desired: Readonly<Record<string, unknown>>;
}

/**
 * The verdict for one key over the type's create-only paths (the live schema,
 * else the committed snapshot: `getCreateOnlyPropertyPaths`, cached per type).
 * A key the registry classifies reads no schema, so a deploy editing such a
 * key (an IAM policy document) makes no lookup the diff did not make.
 */
async function verdictOf(inputs: ResolvedCreateOnlyInputs, key: string) {
  const { engine, resourceType, logicalId } = inputs;
  const { current, desired } = canonicalBagsOf(inputs);
  // An engine built with a diff-calculator double lacking the registry reads
  // the default registry, as the diff does.
  const rules =
    engine.diffCalculator.replacementRules ?? (defaultRules ??= new ReplacementRulesRegistry());
  return resolvedCreateOnlyMove({
    rules,
    resourceType,
    key,
    current: current[key],
    desired: desired[key],
    siblings: { oldProperties: current, newProperties: desired },
    createOnlyPaths: rules.isClassified(resourceType, key)
      ? []
      : await getCreateOnlyPropertyPaths(resourceType),
    updatePolicy: inputs.template?.Resources?.[logicalId]?.UpdatePolicy,
  });
}

/**
 * Both bags through the provider's `canonicalizeDesiredProperties`, the
 * normalizer the diff compares with (`makeCanonicalizePropertiesFn`): a
 * spelling the diff reads as equal (an EC2 rule's `IpProtocol` `6` / `"6"`)
 * is never a move here either. Once per resource.
 */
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

/**
 * The readers the `replacedFromInPlaceRow` cascade would replace once this
 * resource is replaced (`previewReadersReplacedBy`, over copies of the plan
 * with this row as the replacement it becomes). None without a plan (a direct
 * call outside a deploy).
 */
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
 * go-to-k/cdkd#8609: did a NESTED create-only ceiling's value move? The diff
 * raised it because the template holds a replaced resource under a nested
 * create-only path (`nestedCreateOnlyCeiling`), so it is compared at the
 * type's nested paths, never as the whole property: a mutable sibling that
 * moved keeps the in-place update. A move a mask or dynamic reference hides
 * is warned and kept in place, as the NoEcho blocks keep theirs; so is an
 * unmoved one whose property carries a fresh `NoEcho` value (`freshNoEcho`):
 * its mask compares equal whatever it hides, and no readback is taken for a
 * nested path (AWS's echo of the whole property says nothing about the path).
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
 * go-to-k/cdkd#8609: the BACKSTOP for a create-only value that moved only
 * once resolved. The diff resolves against the state before the deploy, so a
 * value built from a resource this deploy replaced or updated (a `Fn::Join`
 * / `Fn::Sub` ARN, a nested path, a write-only property) can move without
 * the diff planning a replacement, and the provider's `update()` then
 * decides, which may drop the key and leave state recording a value AWS does
 * not hold (#8603). CloudFormation replaces such a resource. So, for an
 * in-place update nothing else replaces, each key that
 *
 * - holds an intrinsic in the template (a literal moves only by a template
 *   edit, which the diff judged with the same values),
 * - no replacement ceiling or `NoEcho` block judged already (`judged`), and
 * - moved as written (the no-change skip's comparison),
 *
 * is judged as the diff judges a template edit (`resolvedCreateOnlyMove`). A
 * replacement it finds is asked about late (`approve`, as a readback-proven
 * one is) and then goes through every guard a planned one does (stateful,
 * `Retain`, name holders, #2790's refusal); its readers, which the plan never
 * promoted, are re-pointed when it completes. A declined one, and a value cdkd
 * cannot compare, keep today's in-place update and warn. A resource with no
 * such key reads no schema: no AWS call on an ordinary deploy.
 */
export async function raiseResolvedCreateOnlyReplacements(
  inputs: ResolvedCreateOnlyInputs & {
    readonly change: ResourceChange;
    readonly templateProperties: Readonly<Record<string, unknown>>;
    readonly judged: (key: string) => boolean;
    readonly approve: (
      rows: readonly PropertyChange[],
      alsoReplaced: () => Promise<readonly ResourceChange[]>
    ) => Promise<boolean>;
    readonly declinedWhy: () => string;
  }
): Promise<void> {
  const { engine, logicalId, change, current, desired } = inputs;
  if (change.propertyChanges?.some((pc) => pc.requiresReplacement) === true) return;
  const candidates = [...new Set([...Object.keys(current), ...Object.keys(desired)])].filter(
    (key) =>
      !inputs.judged(key) &&
      containsIntrinsic(inputs.templateProperties[key]) &&
      keyOrderFreeJson(current[key]) !== keyOrderFreeJson(desired[key])
  );
  const raised: Array<{ key: string; paths: readonly string[] }> = [];
  for (const key of candidates) {
    const move = await verdictOf(inputs, key);
    if (move.verdict === 'uncomparable') warnUncomparable(inputs, move.paths);
    else if (move.verdict === 'replace') raised.push({ key, paths: move.paths });
  }
  if (raised.length === 0) return;
  // A verdict, not a ceiling: no propagation flag survives on the row.
  const rows: PropertyChange[] = raised.map(({ key }) => {
    const existing = change.propertyChanges?.find((pc) => pc.path === key);
    const {
      inPlacePropagated: _inPlace,
      replacementPropagated: _replaced,
      nestedCreateOnlyCeiling: _nested,
      ...row
    } = existing ?? { path: key, oldValue: current[key], newValue: desired[key] };
    return { ...row, requiresReplacement: true };
  });
  const paths = raised.flatMap((r) => r.paths).join(', ');
  // The readers the cascade below then replaces are named in the same
  // question: one answer covers them all, and a "no" keeps every one. Their
  // preview runs only when the question is asked.
  let cascade: readonly ResourceChange[] = [];
  const previewCascade = async (): Promise<readonly ResourceChange[]> =>
    (cascade = await readersReplacedWith(inputs, change, rows));
  if (!(await inputs.approve(rows, previewCascade))) {
    engine.logger.warn(
      safeMsg`${logicalId}: the create-only ${paths} moved once resolved, and ${inputs.declinedWhy()}. It is updated in place, so the moved value may not be applied.`
    );
    return;
  }
  const also =
    cascade.length === 0
      ? ''
      : `; so are the readers it holds a create-only reference for (${cascade.map((c) => c.logicalId).join(', ')})`;
  engine.logger.warn(
    safeMsg`${logicalId}: the create-only ${paths} moved once resolved (a resource it reads changed in this deploy): ${logicalId} is replaced, as CloudFormation replaces it${also}.`
  );
  const keys = new Set(raised.map((r) => r.key));
  change.propertyChanges = [
    ...(change.propertyChanges ?? []).filter((pc) => !keys.has(pc.path)),
    ...rows,
  ];
  // The plan promoted none of its readers: they are re-pointed (or replaced,
  // through the stateful guard) when its node completes, as an in-place row's
  // that ended under a new id (`enqueueReadersOfInPlaceReplacement`).
  engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
}
