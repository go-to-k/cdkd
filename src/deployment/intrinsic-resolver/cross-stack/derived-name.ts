import { markNonRetryable } from '../../retryable-errors.js';
import { declaresNoEcho } from '../../noecho-declared.js';
import { derivesTransformedSecret } from '../../secret-redaction/derived-secret-leaves.js';
import { readsNoEchoSource } from '../../secret-redaction/noecho-leaves.js';
import type { ResolverContext } from '../support.js';

/**
 * go-to-k/cdkd#7844: refuse a cross-stack read whose NAME operand an
 * intrinsic DERIVED from a secret (a `Fn::Split` piece, a `Fn::Base64`
 * encoding of a `{{resolve:...}}` value), decided by the resolver's
 * provenance stamps. The name is recorded in state (`imports[].exportName`,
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
  const secrets = context.recordedSecretValues;
  const derived = secrets !== undefined && derivesTransformedSecret(node, secrets);
  if (!derived && !readsNoEchoParameter(node, context)) return;
  throw markNonRetryable(
    new Error(
      `${intrinsic}: the ${operand} is derived from a secret (a NoEcho parameter, or an ` +
        'intrinsic such as Fn::Split or Fn::Base64 over a {{resolve:...}} reference). cdkd records the ' +
        `${operand} of every cross-stack read in its state, so it refuses one it would have ` +
        `to store in the clear. Spell the ${operand} without the secret.`
    )
  );
}

/** Does `node` read a `NoEcho` parameter the template declares? */
function readsNoEchoParameter(node: unknown, context: ResolverContext): boolean {
  const declared = context.template?.Parameters;
  if (declared === null || typeof declared !== 'object') return false;
  const parameters = new Set<string>();
  for (const [name, definition] of Object.entries(declared)) {
    if (declaresNoEcho(definition)) parameters.add(name);
  }
  return parameters.size > 0 && readsNoEchoSource(node, { parameters });
}
