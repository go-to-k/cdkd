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
  let shownOutputChanges = outputChanges;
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
    const nameCorpus = printingCorpusOf(printing.maskCorpus());
    shownOutputChanges = outputChanges.map((change) =>
      maskOutputChangeForDisplay(change, mask, nameCorpus)
    );
  }

  if (maskLine) shownBlocking = shownBlocking.map(maskLine);

  return {
    changes: shownChanges,
    outputChanges: shownOutputChanges,
    blocking: shownBlocking,
    deployRefusals: shownDeployRefusals,
  };
}
