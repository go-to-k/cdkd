import { holdsMaskLeaf, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import type { ResolverContext } from './context.js';
import { noEchoParametersOf } from './cross-stack/derived-name.js';

/**
 * A run that sends the value has the real one, and only a `NoEcho` parameter or one that a parent
 * stack passes is ever hidden in a comparison: asterisks elsewhere are the user's own.
 */
const mayHideParameter = (name: string, value: unknown, context: ResolverContext): boolean =>
  context.skipDynamicReferences === true &&
  ((context.inheritedSecrets?.size ?? 0) > 0
    ? mentionsMask(value)
    : noEchoParametersOf(context).has(name) && holdsMaskLeaf(value));

/**
 * Tells whether what a call resolves in `context` reads a value the records hide. The user's own
 * text may hold the same asterisks as the mask.
 */
export function openHiddenReads(context: ResolverContext): {
  context: ResolverContext;
  isHidden: (operand: unknown, text: string) => boolean;
} {
  let hidden = false;
  return {
    context: {
      ...context,
      onHiddenRead: () => {
        hidden = true;
        context.onHiddenRead?.();
      },
    },
    isHidden: (operand, text) => {
      if (!mentionsMask(text)) return false;
      if (hidden) return true;
      const spelled = JSON.stringify(operand);
      const isRead = (name: string): boolean =>
        spelled.includes(`"Ref":${JSON.stringify(name)}`) || spelled.includes(`\${${name}}`);
      return (
        Object.entries(context.parameters ?? {}).some(
          ([name, value]) => mayHideParameter(name, value, context) && isRead(name)
        ) ||
        Object.entries(context.resources).some(
          ([name, record]) =>
            isRead(name) && holdsMaskLeaf(record.properties) && !mentionsMask(record.physicalId)
        )
      );
    },
  };
}
