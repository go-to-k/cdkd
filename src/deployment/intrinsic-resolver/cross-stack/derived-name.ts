import { markNonRetryable } from '../../retryable-errors.js';
import { declaresNoEcho } from '../../noecho-declared.js';
import { valueCarriesSecretText } from '../../secret-redaction/derived-secret-leaves.js';
import type { ResolverContext } from '../support.js';

/**
 * The read's name is persisted in state, where no needle can redact a piece or encoding of a
 * secret.
 */
export function refuseSecretDerivedName(
  intrinsic: 'Fn::ImportValue' | 'Fn::GetStackOutput',
  operand: string,
  node: unknown,
  context: ResolverContext
): void {
  if (
    !valueCarriesSecretText(
      node,
      context.recordedSecretValues,
      noEchoParametersOf(context),
      context.conditions
    )
  ) {
    return;
  }
  throw markNonRetryable(
    new Error(
      `${intrinsic}: the ${operand} is derived from a secret (a NoEcho parameter, or an ` +
        'intrinsic such as Fn::Split or Fn::Base64 over a {{resolve:...}} reference). cdkd records the ' +
        `${operand} of every cross-stack read in its state, so it refuses one it would have ` +
        `to store in the clear. Spell the ${operand} without the secret.`
    )
  );
}

export function noEchoParametersOf(context: ResolverContext): ReadonlySet<string> {
  const template = context.template;
  if (template === undefined) return EMPTY;
  const known = namesByTemplate.get(template);
  if (known !== undefined) return known;
  const names = new Set<string>();
  const declared = template.Parameters;
  if (declared !== null && typeof declared === 'object') {
    for (const [name, definition] of Object.entries(declared)) {
      if (declaresNoEcho(definition)) names.add(name);
    }
  }
  namesByTemplate.set(template, names);
  return names;
}

const EMPTY: ReadonlySet<string> = new Set();
const namesByTemplate = new WeakMap<object, ReadonlySet<string>>();
