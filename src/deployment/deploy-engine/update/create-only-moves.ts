import { type DeployEngine } from '../../deploy-engine.js';
import { getCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';
import { tryGetTopLevelWriteOnlyProperties } from '../../../provisioning/write-only-properties.js';
import { generatedNameInScope } from '../../../provisioning/resource-name.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { resolvedCreateOnlyMove } from '../../../analyzer/diff-calculator/resolved-create-only-move.js';
import { isPlainTemplateDiffRow } from '../../../analyzer/replacement-certainty.js';
import { containsIntrinsic } from '../../../analyzer/diff-calculator/shared.js';
import {
  holdsMaskLeaf,
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { previewReadersReplacedBy } from '../execute/fallback-replaced-readers.js';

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
        !holdsMaskLeaf(recorded) &&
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

/** A record that holds another plain value moves, whatever its producer did. */
export const followsItsReads = (recorded: unknown, resolved: unknown): boolean =>
  holdsMaskLeaf(recorded) ||
  valueMentionsDynamicReference(recorded) ||
  keyOrderFreeJson(recorded) === keyOrderFreeJson(resolved);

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

/** `proven` keys were compared by value: such a row replaces only where a create-only path moved. */
export async function withoutUnmovedCreateOnly(
  inputs: ResolvedCreateOnlyInputs,
  rows: readonly PropertyChange[],
  proven: ReadonlySet<string>
): Promise<PropertyChange[]> {
  const out: PropertyChange[] = [];
  for (const pc of rows) {
    const lowered =
      pc.requiresReplacement &&
      proven.has(pc.path) &&
      isPlainTemplateDiffRow(pc) &&
      (await verdictOf(inputs, pc.path)).verdict === 'keep';
    out.push(lowered ? { ...pc, requiresReplacement: false } : pc);
  }
  return out;
}

/**
 * Adds a row for each create-only key that holds the same reference or mask as before, but reads a
 * producer this run sent another secret: no plan sees that. Returns the check to run once those
 * rows are judged; it asks before a replacement the plan did not name.
 */
export async function addUnplannedSecretMoves(
  inputs: ResolvedCreateOnlyInputs,
  change: ResourceChange,
  readsMove: (key: string) => boolean,
  approve: (
    rows: readonly PropertyChange[],
    alsoReplaced: () => Promise<readonly ResourceChange[]>
  ) => Promise<boolean>,
  declinedError: (paths: string) => Error
): Promise<() => Promise<void>> {
  const { engine, logicalId, resourceType, current, desired } = inputs;
  const listed = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
  const rules = rulesOf(engine);
  const added: PropertyChange[] = [];
  for (const key of Object.keys(desired)) {
    if (listed.has(key) || !Object.hasOwn(current, key)) continue;
    if (!mentionsMask(desired[key]) && !valueMentionsDynamicReference(desired[key])) continue;
    if (!readsMove(key)) continue;
    const classified = rules.isClassified(resourceType, key);
    const paths = classified
      ? []
      : (await getCreateOnlyPropertyPaths(resourceType)).filter((path) => path[0] === key);
    const replaces = classified
      ? rules.requiresReplacement(resourceType, key, current[key], SECRET_THAT_MOVED)
      : paths.length > 0;
    if (!replaces) continue;
    added.push({
      path: key,
      oldValue: current[key],
      newValue: desired[key],
      requiresReplacement: true,
      inPlacePropagated: true,
      ...(!classified &&
        paths.every((path) => path.length > 1) && { nestedCreateOnlyCeiling: true as const }),
    });
  }
  if (added.length === 0) return () => Promise.resolve();
  change.propertyChanges = [...(change.propertyChanges ?? []), ...added];
  const keys = new Set(added.map((pc) => pc.path));
  return async () => {
    const replacing = (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
    const rows = replacing.filter((pc) => keys.has(pc.path));
    if (rows.length === 0 || rows.length < replacing.length) return;
    if (!(await approve(rows, () => readersReplacedWith(inputs, change, rows)))) {
      throw declinedError(rows.map((pc) => pc.path).join(', '));
    }
    engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
  };
}

const SECRET_THAT_MOVED = '<another secret>';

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
  if (change.propertyChanges?.some((pc) => pc.requiresReplacement) === true) return;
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

/** By the schema as well: the diff flag misses write-only keys and failed lookups. */
export function parameterCreateOnlyPathsOf(
  change: ResourceChange,
  pendingParameterLeaves: ReadonlyMap<
    string,
    readonly { readonly path: readonly (string | number)[] }[]
  >,
  schemaCreateOnly: readonly (readonly string[])[],
  otherFreshAt: (key: string) => readonly unknown[]
): Set<string> {
  const isSchemaCreateOnly = (key: string): boolean =>
    (pendingParameterLeaves.get(key) ?? []).some((leaf) => {
      const full = [key, ...leaf.path.map(String)];
      return schemaCreateOnly.some(
        (path) => path.length <= full.length && path.every((segment, i) => segment === full[i])
      );
    });
  return new Set(
    (change.propertyChanges ?? [])
      .filter(
        (pc) =>
          (pc.requiresReplacement || isSchemaCreateOnly(pc.path)) &&
          pendingParameterLeaves.has(pc.path) &&
          otherFreshAt(pc.path).length === 0
      )
      .map((pc) => pc.path)
  );
}
