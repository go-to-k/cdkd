import { holdsMaskLeaf, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import type { ResolverContext } from './context.js';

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
          ([name, value]) => mentionsMask(value) && isRead(name)
        ) ||
        Object.entries(context.resources).some(
          ([name, record]) => isRead(name) && holdsMaskLeaf(record.properties)
        )
      );
    },
  };
}
