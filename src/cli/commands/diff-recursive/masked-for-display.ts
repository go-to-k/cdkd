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

interface Shown {
  changes: Map<string, ResourceChange>;
  outputChanges: OutputChange[];
  blocking: string[];
  deployRefusals: string[];
}

export function maskedOutputChanges(
  outputChanges: OutputChange[],
  printing: ReturnType<typeof createDiffPrintingMasker>
): OutputChange[] {
  if (!hasMaskableValues(printing.maskCorpus())) return outputChanges;
  const nameCorpus = printingCorpusOf(printing.maskCorpus());
  return outputChanges.map((change) =>
    maskOutputChangeForDisplay(change, printing.mask, nameCorpus)
  );
}

export function maskedForDisplay({
  changes,
  outputChanges,
  blocking,
  deployRefusals,
  printing,
  maskLine,
  holdsSecret,
}: Shown & {
  printing: ReturnType<typeof createDiffPrintingMasker>;
  maskLine: MaskerFn | undefined;
  holdsSecret: Parameters<typeof maskResourceChangeForDisplay>[2];
}): Shown {
  let shownChanges = changes;
  let shownBlocking = blocking;
  let shownDeployRefusals = deployRefusals;
  // Before the sanitizing below, which can break a needle, and again after it.
  if (maskLine) shownBlocking = shownBlocking.map(maskLine);
  if (hasMaskableValues(printing.maskCorpus())) {
    const mask: MaskerFn = printing.mask;
    // Mask after each sanitizing step: stripping can assemble a secret that was not matchable
    // before.
    const maskReason = (reason: string): string =>
      mask(stripForDisplay(mask(stripControlChars(mask(reason)))));
    shownBlocking = shownBlocking.map(maskReason);
    shownDeployRefusals = deployRefusals.map(maskReason);
    shownChanges = new Map(
      [...changes].map(([logicalId, change]) => [
        logicalId,
        maskResourceChangeForDisplay(change, mask, holdsSecret),
      ])
    );
  }

  if (maskLine) shownBlocking = shownBlocking.map(maskLine);

  return {
    changes: shownChanges,
    outputChanges: maskedOutputChanges(outputChanges, printing),
    blocking: shownBlocking,
    deployRefusals: shownDeployRefusals,
  };
}
