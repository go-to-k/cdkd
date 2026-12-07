import { markNonRetryable } from '../../retryable-errors.js';
import { declaresNoEcho } from '../../noecho-declared.js';
import { valueCarriesSecretText } from '../../secret-redaction/derived-secret-leaves.js';
import type { ResolverContext } from '../support.js';

/**
 * go-to-k/cdkd#7844: refuse a cross-stack read whose NAME operand carries a
 * secret's text (`valueCarriesSecretText`): a `Fn::Split` piece / `Fn::Base64`
 * encoding of a `{{resolve:...}}` value, decided by the resolver's provenance
 * stamps, or a `NoEcho` parameter. A public-domain lookup over either (an
 * `Fn::FindInMap` key, `Fn::GetAZs`, `Fn::Cidr`) and an `Fn::If` branch the
 * verdict did not select are not. The name is recorded in state (`imports[].exportName`,
 * `outputReads[]`) for the producer's delete guard, where no needle can
 * spell a piece; a name that IS a whole secret is redacted by its value as
 * before. A name READING a `NoEcho` parameter (whole or embedded) is refused
 * too, by the template's own declaration: the state writers mask a `NoEcho`
 * value by position, and a read's name has no position.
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

/** The `NoEcho` parameters `context.template` declares, memoized per template. */
function noEchoParametersOf(context: ResolverContext): ReadonlySet<string> {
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
