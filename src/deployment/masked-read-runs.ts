/** The nested stacks a deploy runs only to have again an output that state holds as `***`. */
import { siblingMovedValueReader } from '../analyzer/diff-calculator/sibling-moved-attrs.js';
import { readsAcrossStacks } from '../analyzer/read-provenance-promotion.js';
import { TemplateParser } from '../analyzer/template-parser.js';
import { withoutUnmeasuredMoves } from '../analyzer/diff-calculator/unmeasured-moves.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState, StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { injectiveKey } from '../state/record-keys.js';
import {
  unsettledPropertiesOf,
  withoutUnsettledProperties,
  withUnsettledProperties,
} from '../state/unsettled-properties.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';
import { revertedPropertiesOf } from './masked-property-fingerprints/spelled-references.js';
import { nestedChildStackName } from './nested-child-journal.js';
import { attributeReads } from './nested-output-digests.js';
import { takenBranch } from './nested-output-form.js';
import { mayForceNestedRow } from './nested-ssm-name-check.js';
import { NESTED_STACK_RESOURCE_TYPE } from './rollback-executor/types.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';

const OUTPUT_PREFIX = 'Outputs.';
const MAX_DEPTH = 32;

type Resources = Readonly<Record<string, ResourceState>>;
type Conditions = Readonly<Record<string, boolean>> | undefined;

/** One stack as its last deploy recorded it, with the way to the stacks nested in it. */
export interface MaskedReadScope {
  stackName: string;
  template: CloudFormationTemplate;
  resources: Resources;
  childTemplate: ChildTemplateLoader | undefined;
  stateOf: (stackName: string) => Promise<Pick<StackState, 'resources'> | undefined>;
  /** Whether a run must give the value in both branches of a condition that is not known. */
  everyBranch?: true;
  /** Whether what the nested stack itself reads from other stacks must be at hand, too. */
  ownImports?: true;
  /** Unfinished nested stacks that this deploy must leave as they are. */
  notRun?: ReadonlySet<string> | undefined;
  /** Unfinished nested stacks: each runs whatever its inputs are, unless it is in `notRun`. */
  unfinished?: ReadonlySet<string> | undefined;
  /** Whether a node of a nested stack reads a value of another stack that this run does not hold. */
  lacksImport?: ((node: unknown) => Promise<boolean>) | undefined;
  /** The same for a node of this stack; undefined: a read failed, which the deploy reports. */
  lacksOwnImport?: ((node: unknown) => Promise<boolean | undefined>) | undefined;
}

/** Whether a planned resource reads a masked attribute that nothing the plan sends gives again. */
export async function lacksMaskedRead(
  logicalId: string,
  changes: ReadonlyMap<string, ResourceChange>,
  /** Rows that run for what a rollback left: these can lack an output of their own. */
  reverted: ReadonlySet<string>,
  scope: MaskedReadScope,
  conditions: Conditions
): Promise<boolean> {
  const at: MaskedReadScope = { ...scope, everyBranch: true };
  const properties = scope.template.Resources?.[logicalId]?.Properties;
  for (const [row, attribute] of maskedReads(properties, scope.resources, conditions)) {
    if (changes.get(row)?.changeType !== 'NO_CHANGE' && !reverted.has(row)) continue;
    if (!(await runGives(row, attribute, at, conditions))) return true;
  }
  return false;
}

/**
 * Plans a run of each unchanged nested stack that gives again a masked output which a planned
 * resource or, in a nested stack, an output reads. Returns those rows.
 */
export async function runStacksForMaskedReads(
  changes: ReadonlyMap<string, ResourceChange>,
  stack: MaskedReadScope,
  given: {
    conditions: Conditions;
    nestedChild: boolean;
    /** For a deploy: a planned update can still turn out to send nothing. */
    marksPlanned?: true;
    /** Resources the deploy sends whatever their rows say. */
    sentAnyway?: ReadonlySet<string>;
    /** Resources the deploy creates anew though their rows may say nothing changed. */
    recreated?: ReadonlySet<string> | undefined;
    /** Whether the `NoEcho` parameters a property reads are as last sent; undefined: it reads none. */
    settled?: (logicalId: string, row: PropertyChange) => Promise<boolean | undefined>;
    /** A property that a rollback marked and no run of this deploy gives the value of. */
    onUnsendable?: (logicalId: string, path: string, note: string) => void;
    /** From {@link heldBackMarks}. */
    heldBack?: ReadonlyMap<string, ReadonlySet<string>>;
    /** A property that a run with the other stack can still send: its marks stay. */
    onHeldBack?: (logicalId: string, note: string) => void;
  }
): Promise<string[]> {
  const states = new Map<string, ReturnType<MaskedReadScope['stateOf']>>();
  const scope: MaskedReadScope = {
    ...stack,
    stateOf: (name) => {
      const state = states.get(name) ?? stack.stateOf(name);
      states.set(name, state);
      return state;
    },
  };
  const { template, resources } = scope;
  const { conditions, nestedChild, marksPlanned } = given;
  const declared = template.Resources ?? {};
  const pending: Array<{ node: unknown; created?: boolean; output?: true }> = [];
  // The checks before the first change refuse these for an output that a run does not give.
  const propertiesOf = (id: string): (typeof pending)[number] => ({
    node: declared[id]?.Properties,
    created: changes.get(id)?.changeType === 'CREATE' || given.recreated?.has(id) === true,
  });
  const added = new Set<string>();
  const lacking = new Map<string, Set<string>>();
  const notes: Array<readonly [ResourceChange, string]> = [];
  for (const change of changes.values()) {
    for (const note of await sendReverted(change, changes, scope, given))
      notes.push([change, note]);
  }
  const noteHeldBack = (): void => {
    if (notes.length === 0) return;
    // The plan checks leave a row out whose only moves no audit settled.
    const settled = withoutUnmeasuredMoves(changes);
    for (const [{ logicalId, onlyIfReadMoves }, note] of notes) {
      // Any other planned update of it is refused, naming the value that the run lacks.
      if (settled.get(logicalId)!.changeType === 'NO_CHANGE' || onlyIfReadMoves === true) {
        given.onHeldBack?.(logicalId, note);
      }
    }
  };
  if (!Object.values(resources).some(({ attributes }) => holdsMaskLeaf(attributes))) {
    noteHeldBack();
    return [];
  }
  const { moves, spread } = await mayBeSent(changes, scope, given);
  for (const { logicalId, changeType } of changes.values()) {
    const recreates = changeType === 'NO_CHANGE' && given.recreated?.has(logicalId) === true;
    if (changeType !== 'CREATE' && changeType !== 'UPDATE' && !recreates) continue;
    if ((moves.has(logicalId) || recreates) && Object.hasOwn(declared, logicalId)) {
      pending.push(propertiesOf(logicalId));
    }
  }
  // The parent runs a nested stack to read its outputs, too.
  for (const { Condition, Value } of nestedChild ? Object.values(template.Outputs ?? {}) : []) {
    if (Condition === undefined || conditions?.[Condition] !== false) {
      pending.push({ node: Value, output: true });
    }
  }
  while (pending.length > 0) {
    const { node, created, output } = pending.pop()!;
    const at: MaskedReadScope = {
      ...scope,
      ...(created === true && { everyBranch: true }),
      // A run that only an output asks for must not have the deploy refused.
      ...(output === true && { ownImports: true }),
    };
    for (const [row, attribute] of maskedReads(node, resources, conditions)) {
      const change = changes.get(row);
      if (change === undefined || resources[row]?.resourceType !== NESTED_STACK_RESOURCE_TYPE) {
        continue;
      }
      if (change.changeType === 'UPDATE') {
        pending.push(...spread(row).map(propertiesOf));
        if (marksPlanned) change.nestedChildHeal = true;
      }
      if (change.changeType !== 'NO_CHANGE' && !added.has(row)) continue;
      if (!(await runGives(row, attribute, at, conditions))) {
        lacking.set(row, (lacking.get(row) ?? new Set()).add(attribute));
        continue;
      }
      if (added.has(row)) continue;
      change.changeType = 'UPDATE';
      change.propertyChanges = [];
      change.nestedChildHeal = true;
      change.nestedChildMaskedRead = true;
      added.add(row);
      pending.push(...spread(row).map(propertiesOf));
    }
  }
  for (const change of marksPlanned ? changes.values() : []) {
    if (change.changeType === 'UPDATE' && !moves.has(change.logicalId)) {
      change.onlyIfReadMoves = true;
    }
  }
  noteHeldBack();
  for (const row of added) {
    const outputs = lacking.get(row);
    if (outputs !== undefined) changes.get(row)!.nestedOutputsLacking = outputs;
  }
  return [...added];
}

/** The planned resources that a change of their own, or of one they read, can have sent. */
async function mayBeSent(
  changes: ReadonlyMap<string, ResourceChange>,
  { template, resources }: MaskedReadScope,
  {
    sentAnyway,
    settled,
  }: Pick<Parameters<typeof runStacksForMaskedReads>[2], 'sentAnyway' | 'settled'>
): Promise<{ moves: ReadonlySet<string>; spread: (id: string) => string[] }> {
  const parser = new TemplateParser();
  const readsOf = (id: string): Set<string> => {
    const reads = parser.extractReferences(template.Resources?.[id]?.Properties);
    return new Set([...reads].filter((read) => read !== id));
  };
  const moved = siblingMovedValueReader(changes, template, { resources } as StackState);
  const planned = [...changes.values()].filter(({ changeType }) => changeType !== 'NO_CHANGE');
  const updated = new Set(planned.map(({ logicalId }) => logicalId));
  const comesFromReads = async (id: string, row: PropertyChange): Promise<boolean> => {
    const value = template.Resources?.[id]?.Properties?.[row.path];
    if (row.readProvenancePromoted === true || readsAcrossStacks(value) || moved(value)) {
      return false;
    }
    if (row.noEchoPromoted !== true && row.inPlacePropagated !== true) return false;
    const compared = await settled?.(id, row);
    if (compared === false || (compared === true && row.noEchoPromoted === true)) {
      return compared;
    }
    return [...parser.extractReferences(value)].some((read) => read !== id && updated.has(read));
  };
  const ownChange = async (change: ResourceChange): Promise<boolean> => {
    const { logicalId, changeType, propertyChanges: rows = [] } = change;
    if (
      changeType !== 'UPDATE' ||
      rows.length === 0 ||
      sentAnyway?.has(logicalId) === true ||
      resources[logicalId]?.resourceType !== change.resourceType ||
      change.nestedChildHeal === true ||
      change.nestedStackTagsChanged === true ||
      change.providerReplacement !== undefined ||
      change.prefixRename !== undefined ||
      (change.attributeChanges?.length ?? 0) > 0
    ) {
      return true;
    }
    for (const row of rows) if (!(await comesFromReads(logicalId, row))) return true;
    return false;
  };
  const own: string[] = [];
  const readers = new Map<string, string[]>();
  for (const change of planned) {
    const id = change.logicalId;
    if (await ownChange(change)) own.push(id);
    for (const read of readsOf(id)) readers.set(read, [...(readers.get(read) ?? []), id]);
  }
  const moves = new Set<string>();
  /** Adds a resource and all that read it; returns those that are new. */
  const spread = (from: string): string[] => {
    const found: string[] = [];
    const next = [from];
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (moves.has(id)) continue;
      moves.add(id);
      found.push(id);
      next.push(...(readers.get(id) ?? []));
    }
    return found;
  };
  for (const id of own) spread(id);
  return { moves, spread };
}

/**
 * Plans an update of a resource that a rollback left with a value it could not put back. Returns
 * what to say of the properties that only a run with another stack can send: their marks stay.
 */
async function sendReverted(
  change: ResourceChange,
  changes: ReadonlyMap<string, ResourceChange>,
  scope: MaskedReadScope,
  given: Pick<
    Parameters<typeof runStacksForMaskedReads>[2],
    'conditions' | 'heldBack' | 'onUnsendable'
  >
): Promise<string[]> {
  const { conditions, heldBack, onUnsendable } = given;
  const { logicalId, changeType } = change;
  const record = scope.resources[logicalId];
  const declared = scope.template.Resources?.[logicalId]?.Properties;
  if ((changeType !== 'NO_CHANGE' && changeType !== 'UPDATE') || declared === undefined) return [];
  const reverted = revertedPropertiesOf(record);
  const left = new Set([...reverted, ...(heldBack?.get(logicalId) ?? [])]);
  if (left.size === 0) return [];
  // The send resolves every property, so one value it cannot have refuses the deploy.
  const taken = takenProperties(declared, conditions);
  const elsewhere = readsMaskElsewhere(taken, record);
  // One verdict per deploy: a second read could fail or answer otherwise.
  const lacksOther =
    heldBack?.has(logicalId) === true ||
    (elsewhere &&
      scope.lacksOwnImport !== undefined &&
      (await scope.lacksOwnImport(taken)) !== false);
  if (lacksOther) {
    return [...left]
      .filter((path) => declared[path] !== undefined)
      .map((path) => heldBackNote(logicalId, path));
  }
  const maskedElsewhere = elsewhere && scope.lacksOwnImport === undefined;
  const reads = maskedReads(taken, scope.resources, conditions);
  const lacking = new Map<string, string>();
  for (const [row, attribute] of maskedElsewhere ? [] : reads) {
    if (!(await runGives(row, attribute, { ...scope, everyBranch: true }, conditions))) {
      lacking.set(injectiveKey(row, attribute), row);
    }
  }
  // A producer that this deploy changes, or that a later one still runs, can give it.
  const settled = reads.every(
    ([row]) => changes.get(row)?.changeType === 'NO_CHANGE' && scope.notRun?.has(row) !== true
  );
  for (const path of reverted) {
    // A property that the template no longer declares is the diff's own to remove.
    if (declared[path] === undefined) continue;
    if (maskedElsewhere) {
      // A planned update is sent where the run holds that value, and else says what it lacks.
      if (changeType === 'NO_CHANGE') {
        onUnsendable?.(logicalId, path, unsendableAcrossStacksNote(logicalId, path));
      }
      continue;
    }
    if (lacking.size > 0) {
      const own = maskedReads(taken[path], scope.resources, conditions);
      const other = own.some((read) => lacking.has(injectiveKey(...read)))
        ? undefined
        : [...lacking.values()][0];
      if (settled) onUnsendable?.(logicalId, path, unsendableNote(logicalId, path, other));
      continue;
    }
    const value = record?.properties[path];
    change.changeType = 'UPDATE';
    // A row that only compares a `NoEcho` value could still find nothing to send.
    const rows = (change.propertyChanges ?? []).filter(
      (row) => row.path !== path || row.noEchoPromoted !== true
    );
    if (!rows.some((row) => row.path === path)) {
      rows.push({
        path,
        oldValue: value,
        newValue: value,
        requiresReplacement: false,
        unsettled: true,
      });
    }
    change.propertyChanges = rows;
  }
  return [];
}

/** What sends each property of a resource: the send resolves all of them. */
function takenProperties(
  declared: Readonly<Record<string, unknown>>,
  conditions: Conditions
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(declared).map(([key, value]) => [key, withoutOtherBranches(value, conditions)])
  );
}

const readsMaskElsewhere = (
  taken: Readonly<Record<string, unknown>>,
  record: ResourceState | undefined
): boolean =>
  Object.entries(taken).some(([key, value]) =>
    readsMaskAcrossStacks(value, record?.properties[key])
  );

/**
 * The unsettled masked properties of each resource that this run cannot send, because it lacks a
 * value of another stack the resource reads. The deploy compares it without those marks.
 */
export async function heldBackMarks(
  { resources, template, lacksOwnImport }: MaskedReadScope,
  conditions: Conditions,
  /** Whether a failed update of it is still journaled: only `cdkd rollback` or a send settles that. */
  failedBefore: (logicalId: string) => boolean
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const held = new Map<string, ReadonlySet<string>>();
  for (const [logicalId, record] of Object.entries(resources)) {
    const names = [...unsettledPropertiesOf(record)].filter((name) =>
      holdsMaskLeaf(record.properties?.[name])
    );
    const declared = template.Resources?.[logicalId]?.Properties;
    if (names.length === 0 || declared === undefined || failedBefore(logicalId)) continue;
    const taken = takenProperties(declared, conditions);
    if (!readsMaskElsewhere(taken, record)) continue;
    if ((await lacksOwnImport?.(taken)) === true) held.set(logicalId, new Set(names));
  }
  return held;
}

/** `resources` without the marks in `held`. */
export function withoutHeldBackMarks(
  resources: Record<string, ResourceState>,
  held: ReadonlyMap<string, ReadonlySet<string>>
): Record<string, ResourceState> {
  if (held.size === 0) return resources;
  const compared = { ...resources };
  for (const [logicalId, names] of held) {
    const record = resources[logicalId]!;
    compared[logicalId] = withUnsettledProperties(
      withoutUnsettledProperties(record),
      [...unsettledPropertiesOf(record)].filter((name) => !names.has(name))
    );
  }
  return compared;
}

/** Whether a run of an unchanged nested stack has the value of an output that state masks. */
async function runGives(
  row: string,
  attribute: string,
  scope: MaskedReadScope,
  conditions: Conditions,
  depth = 0
): Promise<boolean> {
  const { resources, template, stackName } = scope;
  if (depth > MAX_DEPTH || resources[row]?.resourceType !== NESTED_STACK_RESOURCE_TYPE) {
    return false;
  }
  if (scope.notRun?.has(row) === true) return false;
  const given = async (node: unknown, at: MaskedReadScope, known: Conditions): Promise<boolean> => {
    const branches = unknownBranches(node, known);
    // Which branch the output takes is not known here. A run without its value sends nothing, but
    // a planned send without it fails.
    if (branches !== undefined) {
      const first = await given(branches[0], at, known);
      if (first !== (scope.everyBranch === true)) return first;
      return given(branches[1], at, known);
    }
    // The checks before the first change see only what this stack itself reads.
    const checked = at === scope && depth === 0 && scope.ownImports !== true;
    if (!checked && (await scope.lacksImport?.(node)) === true) return false;
    for (const [id, read] of maskedReads(node, at.resources, known)) {
      if (!(await runGives(id, read, at, known, depth + 1))) return false;
    }
    return true;
  };
  const declared = template.Resources?.[row];
  const inputs = maskedReads(declared?.Properties, resources, conditions);
  const forced = scope.unfinished?.has(row) === true || mayForceNestedRow(resources[row], declared);
  if (inputs.length === 0 && !forced) return false;
  if (!(await given(declared?.Properties, scope, conditions))) return false;
  const child = scope.childTemplate?.(row);
  const outputs = child?.template.Outputs ?? {};
  const name = attribute.slice(OUTPUT_PREFIX.length);
  if (child === undefined || !Object.hasOwn(outputs, name)) return false;
  const childName = nestedChildStackName(stackName, row);
  const state = await scope.stateOf(childName);
  if (state === undefined) return false;
  return given(
    outputs[name]?.Value,
    {
      ...scope,
      stackName: childName,
      template: child.template,
      resources: state.resources,
      childTemplate: child.childTemplate,
      notRun: undefined,
      unfinished: undefined,
    },
    undefined
  );
}

/** `node` with each branch of its first `Fn::If` over a condition that is not known. */
function unknownBranches(node: unknown, known: Conditions): [unknown, unknown] | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  const operand = (node as Record<string, unknown>)['Fn::If'];
  if (Array.isArray(operand) && operand.length === 3) {
    const taken = takenBranch(operand, known);
    return taken === undefined ? [operand[1], operand[2]] : unknownBranches(taken[0], known);
  }
  for (const [key, child] of Object.entries(node)) {
    const inner = unknownBranches(child, known);
    if (inner === undefined) continue;
    const having = (part: unknown): unknown =>
      Array.isArray(node)
        ? node.map((item: unknown, at) => (String(at) === key ? part : item))
        : { ...node, [key]: part };
    return [having(inner[0]), having(inner[1])];
  }
  return undefined;
}

/** `node` with only the branch taken of each `Fn::If` over a known condition. */
function withoutOtherBranches(node: unknown, known: Conditions): unknown {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => withoutOtherBranches(item, known));
  const operand = (node as Record<string, unknown>)['Fn::If'];
  const taken = Array.isArray(operand) ? takenBranch(operand, known) : undefined;
  if (taken !== undefined) return withoutOtherBranches(taken[0], known);
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, withoutOtherBranches(value, known)])
  );
}

/** Whether `node` reads another stack at a place that `recorded` holds masked. */
function readsMaskAcrossStacks(node: unknown, recorded: unknown): boolean {
  if (!readsAcrossStacks(node) || !holdsMaskLeaf(recorded)) return false;
  if (Array.isArray(node) && Array.isArray(recorded) && node.length === recorded.length) {
    return node.some((item, at) => readsMaskAcrossStacks(item, recorded[at]));
  }
  const keys = Object.keys(node as object);
  if (Array.isArray(node) || keys.some((key) => key === 'Ref' || key.startsWith('Fn::'))) {
    return true;
  }
  return keys.some((key) =>
    readsMaskAcrossStacks(
      (node as Record<string, unknown>)[key],
      (recorded as Record<string, unknown> | undefined)?.[key]
    )
  );
}

/** Each resource and attribute that `node` reads and state holds as `***`. */
function maskedReads(
  node: unknown,
  resources: Resources,
  conditions: Conditions
): Array<[string, string]> {
  return attributeReads(node, conditions).flatMap(([id, attribute]) => {
    const recorded = Object.hasOwn(resources, id) ? resources[id]?.attributes : undefined;
    return Object.entries(recorded ?? {})
      .filter(([name, value]) => (attribute ?? name) === name && holdsMaskLeaf(value))
      .map(([name]): [string, string] => [id, name]);
  });
}

/** `other`: a resource that another property reads, which keeps this one from being sent. */
export function unsendableNote(logicalId: string, path: string, other?: string): string {
  if (other !== undefined) {
    return safeMsg`${logicalId}: ${path} may still hold the value that a deploy sent before it was rolled back. It is not sent, because ${logicalId} also reads a value of ${other} that cdkd stores masked and nothing this deploy runs gives again. To send it, change the resource that this other value comes from.`;
  }
  return safeMsg`${logicalId}: ${path} may still hold the value that a deploy sent before it was rolled back. cdkd stores that value masked and nothing this deploy runs gives it again, so it is not sent. To send it, change the resource that the value comes from.`;
}

function heldBackNote(logicalId: string, path: string): string {
  return safeMsg`${logicalId}: ${path} may still hold the value that an earlier deploy sent. ${logicalId} reads a value of another stack that cdkd stores masked, and this deploy does not have it, so ${path} is not sent. A deploy of that stack together with this one sends it; a secret that AWS shows only once, such as an access key's, must also be created again.`;
}

function unsendableAcrossStacksNote(logicalId: string, path: string): string {
  return safeMsg`${logicalId}: ${path} may still hold the value that a deploy sent before it was rolled back. ${logicalId} reads a value of another stack that cdkd may hold only masked, so it is not sent again by itself. To send it, change the property and deploy that stack with this one; a secret that AWS shows only once, such as an access key's, must also be created again.`;
}

export function maskedReadRunNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a resource this deploy updates reads an output that cdkd stores masked, so this deploy runs the nested stack to have its value`;
}
