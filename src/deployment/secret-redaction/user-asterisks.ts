import type { ResourceState, StackState } from '../../types/state.js';
import { comparableSourcesOf } from './masked-sources.js';
import { holdsMaskLeaf, mentionsMask, valueMentionsDynamicReference } from './recorded-secrecy.js';

type Records = Readonly<Record<string, ResourceState>>;

/** Text that reads as if it holds the mask, where the mask is not all of it. */
export const mayHoldMask = (value: unknown): boolean =>
  !holdsMaskLeaf(value) &&
  mentionsMask(value) &&
  // Masks side by side are three asterisks each: another run holds one the user wrote.
  (JSON.stringify(value).match(/\*{3,}/g) ?? []).some((run) => run.length % 3 === 0);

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

/** Whether `source` says that the output is the text itself. */
const isOwnText = (source: unknown): source is string =>
  typeof source === 'string' && mayHoldMask(source);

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
  if (state === undefined) return true;
  const own = comparableSourcesOf({ maskedSources: state.outputMaskedSources }).filter(
    ({ path }) => path[0] === name
  );
  // The state in hand may be the one before this run, which holds the text before an edit.
  if (own.length > 0) return !own.every(({ source }) => isOwnText(source));
  return holdsHiddenValue(state.resources ?? {});
}
