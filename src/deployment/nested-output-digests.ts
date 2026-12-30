/**
 * An output of a nested stack whose recorded text does not tell a change (it is `***`, or can hold
 * a cut piece of a secret) is told by a digest of what it is built from: the child's `Value` with
 * every input that is no secret as its value, and every secret as its reference, its keyed hash or
 * the name it is read by. A secret's value is never hashed without the key.
 */
import { createHash } from 'node:crypto';
import { NESTED_STACK_RESOURCE_TYPE } from './rollback-executor/types.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import {
  conditionVerdict,
  type MaskedInputSources,
  maskedInputWalk,
  type OutputText,
} from './masked-property-fingerprints.js';
import { canonicalJson } from './masked-property-fingerprints/core.js';
import { foldedForm, getAttParts, heldPart, takenBranch } from './nested-output-form.js';
import { writtenThisRun } from './nested-output-spelling.js';
import { parseNoEchoMac } from './noecho-value-macs.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../utils/ambient-client-defaults.js';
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
}): Pick<OutputDigestSources, 'hiddenParameters' | 'textOf'> {
  const { passedSecret, texts } = given;
  const parameters = new Set([...given.noEcho, ...passedSecret]);
  return {
    hiddenParameters: (value) => noEchoParametersReadBy(value, { parameters }).sort(),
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
  /** Whether the template spells a secret's value, which a hash without the key would tell. */
  readonly carriesSecret?: (form: unknown) => boolean;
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
    let value: unknown;
    try {
      value = heldPart(template.Outputs?.[name]?.Value, {
        verdictOf: (condition) => conditionVerdict(condition, sources.inputs),
        valueOf: (parameter) => {
          const input = sources.inputs.parameterInput(parameter);
          return input.kind === 'value' ? input.value : undefined;
        },
      });
    } catch {
      continue;
    }
    const walked = await maskedInputWalk(value, sources.inputs);
    if (walked === undefined) continue;
    const form = foldedForm(walked.form);
    if (sources.carriesSecret?.([foldedForm(walked.form, false), form]) === true) continue;
    const parameters = sources.hiddenParameters(form);
    const texts = parameters.map((p) => sources.textOf(p));
    const unnamed = parameters.filter((_, i) => texts[i] === undefined);
    const macs = unnamed.length === 0 ? {} : await sources.macs(unnamed);
    const keys = Object.values(macs ?? {}).map((mac) => parseNoEchoMac(mac)?.keyArn);
    const kind =
      macs === undefined || keptAttribute(walked.form, sources.inputs)
        ? OPAQUE
        : sha256([...new Set(keys)].sort());
    const written = sha256([form, walked.spelled?.entry, texts]);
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
    // Only one over a secret is left.
    if (key === 'Fn::If') return true;
    if (key === 'Ref') {
      return typeof value === 'string' && Object.hasOwn(sources.template.Resources ?? {}, value);
    }
    if (key !== 'Fn::GetAtt') return keptAttribute(value, sources);
    const [id, attribute] = getAttParts(value);
    const output = sources.nestedOutputText?.(id, attribute);
    return output === undefined || output.kind === OPAQUE;
  });
}

/** Another account's stack of the same name is another stack. */
export const ownIdentity = (): string => credentialFingerprint(ambientCredentialConfig());

/** The digest of an output as this run gave it, else as the row records it. */
export function outputDigestOf(
  row: ResourceState | undefined,
  childStackName: string,
  region: string,
  attribute: string
): string | undefined {
  if (row?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
  const ofRun = writtenThisRun(row)
    ? nestedOutputDigestsOfRun(ownIdentity(), childStackName, region)
    : undefined;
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

/** Whether an equal digest proves nothing: the deploy sends the value again. */
export const provesNothing = (digest: string | undefined): boolean =>
  digest === undefined || kindOf(digest) === OPAQUE;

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

/** For a comparison without this stack's keyed hashes: what the output is built from beside them. */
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
 * Each logical id and attribute that `node` reads, in both branches where a condition is not
 * known. An attribute that only the deploy names is `undefined`.
 */
export function attributeReads(
  node: unknown,
  conditions?: Readonly<Record<string, boolean>>
): Array<[string, string | undefined]> {
  if (Array.isArray(node)) return node.flatMap((item) => attributeReads(item, conditions));
  if (!isBag(node)) return [];
  return Object.entries(node).flatMap(([key, inner]): Array<[string, string | undefined]> => {
    if (key === 'Fn::If')
      return attributeReads(takenBranch(inner, conditions) ?? inner, conditions);
    if (key === 'Fn::GetAtt') {
      const named = !Array.isArray(inner) || inner.every((part) => typeof part === 'string');
      const read: [string, string | undefined] = named
        ? getAttParts(inner)
        : [String((inner as unknown[])[0]), undefined];
      return [read, ...attributeReads(inner, conditions)];
    }
    if (key !== 'Fn::Sub') return attributeReads(inner, conditions);
    const [text, variables]: unknown[] = Array.isArray(inner) ? inner : [inner];
    const named =
      typeof text === 'string'
        ? [...text.matchAll(/\$\{([^!}][^}]*)\}/g)]
            .map((match) => match[1]!.trim())
            .filter((name) => !isBag(variables) || !Object.hasOwn(variables, name))
            .map(getAttParts)
        : [];
    return [...named, ...attributeReads(inner, conditions)];
  });
}
