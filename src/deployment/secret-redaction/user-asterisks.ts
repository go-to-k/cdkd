import type { ResourceState, StackState } from '../../types/state.js';
import type { RecordedSecretValues } from './pairs.js';
import { noteRanOutputs, spelledSource, rendersAs } from './masked-sources.js';
import { comparableSourcesOf, isMaskedText } from './masked-sources/records.js';
import { holdsMaskLeaf, mentionsMask, valueMentionsDynamicReference } from './recorded-secrecy.js';

type Records = Readonly<Record<string, ResourceState>>;

/** Text that reads as if it holds the mask, where the mask is not all of it. */
export const mayHoldMask = (value: unknown): boolean =>
  !holdsMaskLeaf(value) && isMaskedText(typeof value === 'string' ? value : JSON.stringify(value));

/** Whether a record holds a value cdkd hid. An older cdkd put such a mask in the text of an output. */
const holdsHiddenValue = (records: Records): boolean =>
  Object.values(records).some(
    (record) => holdsMaskLeaf(record?.attributes) || holdsMaskLeaf(record?.properties)
  );

/**
 * The outputs whose own text holds what reads as the mask, in a stack that hides values too: only
 * the run that writes the output can tell the two apart.
 */
export function ownTextOutputs(
  outputs: Readonly<Record<string, unknown>>,
  isOwn: (name: string) => boolean,
  records: Records
): Array<{ path: [string]; source: string }> {
  const found = Object.entries(outputs).flatMap(([name, value]) =>
    typeof value === 'string' && mayHoldMask(value) && isOwn(name)
      ? [{ path: [name] as [string], source: value }]
      : []
  );
  return found.length > 0 && holdsHiddenValue(records) ? found : [];
}

/** Whether nothing in the child `template`, or in what its parent passes, may be hidden. */
export const readsNothingHidden = (template: unknown, passed: unknown): boolean =>
  !valueMentionsDynamicReference(template) &&
  !/"NoEcho"|"Custom::|CustomResource"|"Fn::(ImportValue|GetStackOutput)"|"AWS::CloudFormation::Stack"/.test(
    JSON.stringify(template)
  ) &&
  !mentionsMask(passed) &&
  !valueMentionsDynamicReference(passed);

/** Whether cdkd hid the output `name`, or a part of it. A text the template spells is public. */
export async function hidesOutputText(
  name: string,
  value: unknown,
  producer: () => Promise<StackState | undefined>
): Promise<boolean> {
  if (holdsMaskLeaf(value)) return true;
  if (!mayHoldMask(value)) return false;
  const state = await producer();
  return state === undefined || stateHidesText(state, name, value);
}

/** The same by the record of the stack that has the output, where the mask is not all of it. */
function stateHidesText(state: StackState, name: string, value: unknown): boolean {
  const own = comparableSourcesOf({ maskedSources: state.outputMaskedSources }).filter(
    ({ path }) => path[0] === name
  );
  // The state in hand may be the one before this run, which holds the text before an edit.
  if (own.length > 0) {
    return own.some(
      ({ source }) => spelledSource(source) === undefined && !rendersAs(source, value)
    );
  }
  const records = state.resources ?? {};
  return holdsHiddenValue(records) && !Object.values(records).some((r) => spells(r, value));
}

/** Whether the text of an output only looks like the mask, by the record of the run that wrote it. */
export const isOwnText = (state: StackState | undefined, name: string, value: unknown): boolean =>
  state !== undefined && mayHoldMask(value) && !stateHidesText(state, name, value);

/**
 * Whether a property holds the text and its record lists no mask there. For the output of an older
 * cdkd, which did not say whose asterisks they are.
 */
function spells(record: ResourceState, value: unknown): boolean {
  const { noEchoLeaves, derivedSecretLeaves = [] }: Partial<ResourceState> = record;
  if (!Array.isArray(noEchoLeaves) || !Array.isArray(derivedSecretLeaves)) return false;
  const masked = [...noEchoLeaves, ...derivedSecretLeaves];
  const visit = (node: unknown, path: readonly string[]): boolean => {
    if (masked.some((at) => at.every((step, i) => String(step) === path[i]))) return false;
    if (node === value) return true;
    return (
      typeof node === 'object' &&
      node !== null &&
      Object.entries(node).some(([key, child]) => visit(child, [...path, key]))
    );
  };
  return visit(record.properties, []);
}

export async function noteOutputTexts(
  secrets: RecordedSecretValues,
  attributes: Readonly<Record<string, unknown>>,
  prefix: string,
  child: StackState
): Promise<void> {
  const hidden = new Map<string, boolean>();
  for (const [name, value] of Object.entries(attributes)) {
    if (!mayHoldMask(value)) continue;
    const output = name.slice(prefix.length);
    hidden.set(name, await hidesOutputText(output, value, () => Promise.resolve(child)));
  }
  noteRanOutputs(secrets, hidden);
}
