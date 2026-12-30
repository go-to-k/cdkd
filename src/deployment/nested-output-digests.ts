/**
 * An output of a nested stack whose recorded text does not tell a change (it is `***`, or can hold
 * a cut piece of a secret) is told by a digest of what it is built from: the child's `Value` with every input that is no secret as its value, every secret as
 * its reference, its keyed hash or the name it is read by. A secret's value is never hashed.
 */
import { createHash } from 'node:crypto';
import { NESTED_STACK_RESOURCE_TYPE } from './rollback-executor/types.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  type MaskedInputSources,
  maskedInputWalk,
  type OutputText,
} from './masked-property-fingerprints.js';
import { canonicalJson } from './masked-property-fingerprints/core.js';
import { writtenThisRun } from './nested-output-spelling.js';
import { mayForceNestedRow } from './nested-ssm-name-check.js';
import { parseNoEchoMac } from './noecho-value-macs.js';
import { nestedOutputDigestsOfRun } from './secret-redaction/fresh-noecho.js';
import { noEchoParametersReadBy } from './secret-redaction/noecho-leaves.js';
import { holdsMaskLeaf, mentionsDynamicReference } from './secret-redaction/recorded-secrecy.js';
import { isSingleDynamicReferenceToken } from './secret-redaction.js';

const OUTPUT_PREFIX = 'Outputs.';
/** An input of the output can change unseen: an equal digest proves nothing. */
const OPAQUE = 'opaque';

const isBag = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sha256 = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Which parameters a value reads as secrets, and the text of each that a reference names. */
export function secretParameterReads(given: {
  noEcho: Iterable<string>;
  /** Parameters without `NoEcho` for which the parent passes a secret. */
  passedSecret: ReadonlySet<string>;
  texts: ReadonlyMap<string, unknown> | undefined;
  conditions: Readonly<Record<string, boolean>> | undefined;
}): Pick<OutputDigestSources, 'hiddenParameters' | 'textOf'> {
  const { passedSecret, texts, conditions } = given;
  const parameters = new Set([...given.noEcho, ...passedSecret]);
  return {
    hiddenParameters: (value) =>
      noEchoParametersReadBy(value, {
        parameters,
        ...(conditions !== undefined && { conditions }),
      }).sort(),
    textOf: (parameter) => {
      const text = texts?.get(parameter);
      // The text around a reference can itself be secret where the parameter is `NoEcho`.
      return passedSecret.has(parameter) ||
        (typeof text === 'string' && isSingleDynamicReferenceToken(text))
        ? text
        : undefined;
    },
  };
}

export interface OutputDigestSources {
  readonly inputs: MaskedInputSources;
  /** A parameter's reference text, where that is all it holds and no part of it is a secret. */
  readonly textOf: (parameter: string) => unknown;
  /** The parameters `value` reads that hold a secret no reference names. */
  readonly hiddenParameters: (value: unknown) => readonly string[];
  readonly macs: (parameters: readonly string[]) => Promise<Record<string, string> | undefined>;
}

/** By output name; an output whose inputs cannot be read has none. */
export async function outputDigestsFor(
  template: CloudFormationTemplate,
  names: readonly string[],
  sources: OutputDigestSources
): Promise<Record<string, string>> {
  const digests: Array<[string, string]> = [];
  for (const name of names) {
    const value: unknown = template.Outputs?.[name]?.Value;
    const walked = await maskedInputWalk(value, sources.inputs);
    if (walked === undefined) continue;
    const parameters = sources.hiddenParameters(value);
    const texts = parameters.map((p) => sources.textOf(p));
    const unnamed = parameters.filter((_, i) => texts[i] === undefined);
    const macs = unnamed.length === 0 ? {} : await sources.macs(unnamed);
    const keys = Object.values(macs ?? {}).map((mac) => parseNoEchoMac(mac)?.keyArn);
    const kind =
      macs === undefined || keptAttribute(walked.form, sources.inputs)
        ? OPAQUE
        : sha256([...new Set(keys)].sort());
    const written = sha256([walked.fingerprint, walked.spelled?.entry, texts]);
    digests.push([name, [kind, written, sha256(macs ?? null)].join(':')]);
  }
  return Object.fromEntries(digests) as Record<string, string>;
}

/** Whether a form keeps an input by name whose value nothing here tells. */
function keptAttribute(form: unknown, sources: MaskedInputSources): boolean {
  if (Array.isArray(form)) return form.some((item) => keptAttribute(item, sources));
  if (!isBag(form)) return false;
  return Object.entries(form).some(([key, value]) => {
    if (key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput') return true;
    if (key === 'Ref') {
      return typeof value === 'string' && Object.hasOwn(sources.template.Resources ?? {}, value);
    }
    if (key !== 'Fn::GetAtt') return keptAttribute(value, sources);
    const [id, attribute] = targetOf(value);
    const output = sources.nestedOutputText?.(id, attribute);
    return output === undefined || output.kind === OPAQUE;
  });
}

function targetOf(operand: unknown): [string, string] {
  const path = Array.isArray(operand) ? operand.map(String).join('.') : String(operand);
  const dot = path.indexOf('.');
  return dot < 0 ? [path, ''] : [path.slice(0, dot), path.slice(dot + 1)];
}

/** The digest of an output as this run gave it, else as the row records it. */
export function outputDigestOf(
  row: ResourceState | undefined,
  childStackName: string,
  region: string,
  attribute: string
): string | undefined {
  if (row?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
  const ofRun = writtenThisRun(row) ? nestedOutputDigestsOfRun(childStackName, region) : undefined;
  if (ofRun !== undefined) {
    const name = attribute.slice(OUTPUT_PREFIX.length);
    return attribute.startsWith(OUTPUT_PREFIX) && Object.hasOwn(ofRun, name)
      ? ofRun[name]
      : undefined;
  }
  return recordedDigest(row, attribute);
}

export function recordedDigest(
  row: ResourceState | undefined,
  attribute: string
): string | undefined {
  const recorded: unknown = row?.nestedOutputDigests;
  if (!isBag(recorded) || !Object.hasOwn(recorded, attribute)) return undefined;
  const digest = recorded[attribute];
  return typeof digest === 'string' ? digest : undefined;
}

export function recordedDigestsOf(
  resources: Readonly<Record<string, ResourceState>>
): Map<string, Readonly<Record<string, string>>> {
  return new Map(
    Object.entries(resources).flatMap(([id, row]) =>
      isBag(row?.nestedOutputDigests) ? [[id, { ...row.nestedOutputDigests }] as const] : []
    )
  );
}

/** What tells the output's readers of a change, given its digest now and before. */
export function digestAsText(
  digest: string | undefined,
  before: string | undefined
): OutputText | undefined {
  if (digest === undefined) return undefined;
  return { text: digest, kind: kindOf(digest), changed: digestMoved(before, digest) };
}

export function digestMoved(before: string | undefined, now: string | undefined): boolean {
  return (
    before !== undefined && now !== undefined && kindOf(before) === kindOf(now) && before !== now
  );
}

const kindOf = (digest: string): string => digest.split(':')[0]!;

/** For a comparison without the keyed hashes: what the output is built from beside them. */
export const writtenInputsOf = (digest: string | undefined): string | undefined =>
  digest?.split(':')[1];

/** Whether this run knows that the output is, or is not, what the row held before. */
export const comparesOutput = (before: string | undefined, now: string | undefined): boolean =>
  before !== undefined &&
  now !== undefined &&
  kindOf(before) === kindOf(now) &&
  kindOf(now) !== OPAQUE;

/** Whether a recorded output does not tell its readers of a change by itself. */
export const needsDigest = (value: unknown): boolean =>
  holdsMaskLeaf(value) ||
  (typeof value === 'string' &&
    mentionsDynamicReference(value) &&
    !isSingleDynamicReferenceToken(value));

/** The row field, for the outputs the saved row does not tell by their text. */
export function nestedOutputDigestsField(
  row: ResourceState,
  childStackName: string,
  region: string
): Record<string, string> | undefined {
  const entries = Object.entries(row.attributes ?? {}).flatMap(([attribute, value]) => {
    const digest =
      needsDigest(value) && !row.wholeReferenceOutputs?.includes(attribute)
        ? outputDigestOf(row, childStackName, region, attribute)
        : undefined;
    return digest === undefined ? [] : [[attribute, digest] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/**
 * Plans a run of each nested stack whose row holds `***` for an output that a planned resource
 * or, in a nested stack, an output
 * reads: only the run gives the value again. Returns those rows.
 */
export function runStacksForMaskedReads(
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  resources: Readonly<Record<string, ResourceState>>,
  nestedChild: boolean
): string[] {
  const declared = template.Resources ?? {};
  const added: string[] = [];
  const pending: unknown[] = [];
  const visited = new Set<string>();
  for (const { logicalId, changeType } of changes.values()) {
    if (changeType !== 'CREATE' && changeType !== 'UPDATE') continue;
    visited.add(logicalId);
    if (Object.hasOwn(declared, logicalId)) pending.push(declared[logicalId]?.Properties);
  }
  // The parent runs a nested stack to read its outputs, too.
  if (nestedChild) pending.push(Object.values(template.Outputs ?? {}).map(({ Value }) => Value));
  while (pending.length > 0) {
    for (const row of maskedOutputRows(pending.pop(), resources)) {
      const change = changes.get(row);
      // A planned update can still turn out to send nothing.
      if (change?.changeType === 'UPDATE') change.nestedChildHeal = true;
      if (change?.changeType !== 'NO_CHANGE' || visited.has(row)) continue;
      visited.add(row);
      if (!mayRun(row, declared[row], resources)) continue;
      change.changeType = 'UPDATE';
      change.propertyChanges = [];
      change.nestedChildHeal = true;
      added.push(row);
      pending.push(declared[row]?.Properties);
    }
  }
  return added;
}

function mayRun(
  row: string,
  declared: unknown,
  resources: Readonly<Record<string, ResourceState>>
): boolean {
  if (mayForceNestedRow(resources[row], declared)) return true;
  const properties = isBag(declared) ? declared['Properties'] : undefined;
  // The rows its own masks come from run first.
  return maskedOutputRows(properties, resources).size > 0;
}

/** The nested stacks of which `node` reads an output that state holds as `***`. */
function maskedOutputRows(
  node: unknown,
  resources: Readonly<Record<string, ResourceState>>
): Set<string> {
  const rows = new Set<string>();
  for (const [id, attribute] of attributeReads(node)) {
    const row = Object.hasOwn(resources, id) ? resources[id] : undefined;
    if (row?.resourceType !== NESTED_STACK_RESOURCE_TYPE) continue;
    if (holdsMaskLeaf(row.attributes?.[attribute])) rows.add(id);
  }
  return rows;
}

/** Each logical id and attribute that `node` reads, in an untaken branch too. */
export function attributeReads(node: unknown): Array<[string, string]> {
  if (Array.isArray(node)) return node.flatMap(attributeReads);
  if (!isBag(node)) return [];
  return Object.entries(node).flatMap(([key, inner]) => {
    if (key === 'Fn::GetAtt') return [targetOf(inner), ...attributeReads(inner)];
    if (key !== 'Fn::Sub') return attributeReads(inner);
    const text: unknown = Array.isArray(inner) ? inner[0] : inner;
    const named =
      typeof text === 'string'
        ? [...text.matchAll(/\$\{([^!}][^}]*)\}/g)].map((match) => targetOf(match[1]!.trim()))
        : [];
    return [...named, ...attributeReads(inner)];
  });
}

export function maskedReadRunNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: a resource this deploy updates reads an output that cdkd stores masked, so this deploy runs the nested stack to have its value`;
}
