import type { DeployEngine } from '../deploy-engine.js';
import { maskSecretsInText, hasMaskableValues } from '../secret-redaction.js';
import { maskEventTextWithBoundBags, ORPHAN_COMMAND_LABEL } from '../secret-name-needles.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { printingSecretsFor } from './masking.js';

/** Mask in ONE pass over all bags: sequential passes can leave fragments of overlapping secrets. */
export function maskSecretsInEvent<
  T extends {
    logicalId?: string;
    error?: { message?: string; ownLines?: boolean };
    reason?: string;
  },
>(this: DeployEngine, event: T): T {
  // Leave the event's physicalId field unmasked: cleanup needs it.
  const own = event.logicalId ? printingSecretsFor(this.secretsRun, event.logicalId) : undefined;
  if (own === undefined || !hasMaskableValues(own)) return maskEventTextWithBoundBags(event);
  const masked = withPrintingSecrets(own, () => maskEventTextWithBoundBags(event));
  const message = masked.error?.message;
  if (masked.error?.ownLines !== true || !message) return masked;
  const commandLines = message
    .split('\n')
    .map((line) => (line.startsWith(ORPHAN_COMMAND_LABEL) ? maskSecretsInText(line, own) : line))
    .join('\n');
  return { ...masked, error: { ...masked.error, message: commandLines } };
}
