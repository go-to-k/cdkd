import {
  maskedReadRunNote,
  type MaskedReadScope,
  runStacksForMaskedReads,
} from '../../../deployment/masked-read-runs.js';
import { childTemplateLoader } from '../../../deployment/nested-output-templates.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ComputeStackDiffOptions, StackDiffResult } from './types.js';

/** Plans the runs of nested stacks that the deploy makes for the masked outputs it reads. */
export async function planMaskedReadRuns(
  {
    changes,
    ...scope
  }: Pick<StackDiffResult, 'changes'> & Omit<MaskedReadScope, 'childTemplate' | 'stateOf'>,
  given: {
    conditions: Readonly<Record<string, boolean>> | undefined;
    options: ComputeStackDiffOptions;
    stateBackend: Pick<S3StateBackend, 'getState'>;
    region: string;
    logger: { info(line: string): void };
  }
): Promise<void> {
  const { options, stateBackend, region, conditions, logger } = given;
  const nestedChild = options.previewMaskedInputs !== true;
  // The deploy skips an unchanged row's stack.
  if (nestedChild && options.ssmNameHeal !== 'apply') return;
  const rows = await runStacksForMaskedReads(
    changes,
    {
      ...scope,
      childTemplate: childTemplateLoader(options.nestedTemplates),
      stateOf: async (child) =>
        (await stateBackend.getState(child, region, { readOnly: true }))?.state,
    },
    { conditions, nestedChild }
  );
  for (const row of rows) logger.info(maskedReadRunNote(row));
}
