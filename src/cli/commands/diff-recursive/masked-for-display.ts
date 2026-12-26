import type { OutputChange } from '../../../analyzer/outputs-diff.js';
import { hasMaskableValues, printingCorpusOf } from '../../../deployment/secret-redaction.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import type { ResourceChange } from '../../../types/state.js';
import { stripControlChars, stripForDisplay } from '../../../utils/regexp.js';
import {
  type createDiffPrintingMasker,
  maskOutputChangeForDisplay,
  maskResourceChangeForDisplay,
} from './printing.js';
import { readsNewSecret } from './secret-readers.js';

interface Shown {
  changes: Map<string, ResourceChange>;
  outputChanges: OutputChange[];
  blocking: string[];
  deployRefusals: string[];
}

export function maskedForDisplay({
  changes,
  outputChanges,
  blocking,
  deployRefusals,
  printing,
  maskLine,
  secretTokens,
  holdsSecret,
}: Shown & {
  printing: ReturnType<typeof createDiffPrintingMasker>;
  maskLine: MaskerFn | undefined;
  secretTokens: ReadonlySet<string>;
  holdsSecret: (value: unknown) => boolean;
}): Shown {
  let shownBlocking = blocking;
  let shownDeployRefusals = deployRefusals;
  // Before the sanitizing below, which can break a needle, and again after it.
  if (maskLine) shownBlocking = shownBlocking.map(maskLine);
  const mask: MaskerFn = printing.mask;
  const readsSecured = readsNewSecret(changes, secretTokens);
  const secret = (value: unknown): boolean => holdsSecret(value) || readsSecured(value);
  // Always: a record can hold a secret in the clear that this diff never looked up.
  const shownChanges = new Map(
    [...changes].map(([logicalId, change]) => [
      logicalId,
      maskResourceChangeForDisplay(change, mask, secretTokens, secret),
    ])
  );
  const nameCorpus = printingCorpusOf(printing.maskCorpus());
  const shownOutputChanges = outputChanges.map((change) =>
    maskOutputChangeForDisplay(change, mask, nameCorpus, secretTokens)
  );
  if (hasMaskableValues(printing.maskCorpus())) {
    // Mask after each sanitizing step: stripping can assemble a secret that was not matchable
    // before.
    const maskReason = (reason: string): string =>
      mask(stripForDisplay(mask(stripControlChars(mask(reason)))));
    shownBlocking = shownBlocking.map(maskReason);
    shownDeployRefusals = deployRefusals.map(maskReason);
  }

  if (maskLine) shownBlocking = shownBlocking.map(maskLine);

  return {
    changes: shownChanges,
    outputChanges: shownOutputChanges,
    blocking: shownBlocking,
    deployRefusals: shownDeployRefusals,
  };
}
