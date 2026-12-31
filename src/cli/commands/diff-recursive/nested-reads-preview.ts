import { ssmWriteLookup, type SsmWrites } from '../../../analyzer/run-ssm-writes.js';
import type { CrossStackPreview } from '../../../analyzer/cross-stack-preview.js';
import { childTemplateLoader } from '../../../deployment/nested-output-templates.js';
import {
  type NestedOutsideReadRows,
  nestedOutsideReadDeferredNote,
  nestedOutsideReadUnprovenNote,
  nestedRowsHoldingUnsentProperties,
  nestedRowsWithMovedOutsideReads,
  outsideReadResolver,
} from '../../../deployment/nested-outside-reads.js';
import {
  nestedUnsentPropertyDeferredNote,
  nestedUnsentPropertyNote,
  nestedUnsentPropertyUnprovenNote,
} from '../../../deployment/nested-unsent-properties.js';
import type { ResourceChange } from '../../../types/state.js';
import { logger } from './logger.js';
import { childRowRunsEngine } from './node-refusals.js';

type RowCheck = Parameters<typeof nestedRowsWithMovedOutsideReads>[0];
type ResolverInput = Parameters<typeof outsideReadResolver>[0];

/** The nested stack rows a deploy runs for what is below them, as `cdkd diff` previews it. */
export async function previewNestedReads(
  args: Omit<
    RowCheck,
    'loader' | 'readRecord' | 'resolver' | 'crossStack' | 'subject' | 'contexts'
  > &
    Omit<ResolverInput, 'region' | 'previewedSsm'> & {
      nestedTemplates: Readonly<Record<string, string>> | undefined;
      ssmWritesBefore: SsmWrites;
      crossStackPreview: CrossStackPreview | undefined;
    }
): Promise<{
  outsideReads: NestedOutsideReadRows;
  unsentProperties: NestedOutsideReadRows;
  /** Names the rows this deploy would leave alone, once the changes are known. */
  noteRowsLeft: (changes: ReadonlyMap<string, ResourceChange>) => void;
}> {
  const { region, stateBackend, consumerAccount, crossStackPreview } = args;
  const check: RowCheck = {
    ...args,
    contexts: new Map(),
    loader: childTemplateLoader(args.nestedTemplates),
    readRecord: async (name, childRegion) =>
      (await stateBackend.getState(name, childRegion, { readOnly: true }))?.state,
    resolver: outsideReadResolver({
      region,
      cfnFallback: args.cfnFallback,
      producerLookup: args.producerLookup,
      consumerAccount,
      previewedSsm: ssmWriteLookup({ region, account: consumerAccount }, args.ssmWritesBefore),
    }),
    crossStack: crossStackPreview ? { crossStackPreview } : {},
  };
  // As a deploy without --prefer-sdk-route, which this command does not take.
  const [outsideReads, unsentProperties] = await Promise.all([
    nestedRowsWithMovedOutsideReads(check),
    nestedRowsHoldingUnsentProperties(check),
  ]);
  for (const row of unsentProperties.forcedRows) logger.info(nestedUnsentPropertyNote(row));
  const noteRowsLeft = (changes: ReadonlyMap<string, ResourceChange>): void => {
    const note = (rows: ReadonlySet<string>, text: (row: string) => string): void => {
      for (const row of rows) {
        const change = changes.get(row);
        if (change === undefined || change.changeType === 'DELETE') continue;
        if (!childRowRunsEngine(change)) logger.info(text(row));
      }
    };
    note(unsentProperties.deferredRows, nestedUnsentPropertyDeferredNote);
    note(unsentProperties.unprovenRows, nestedUnsentPropertyUnprovenNote);
    note(outsideReads.deferredRows, nestedOutsideReadDeferredNote);
    note(outsideReads.unprovenRows, nestedOutsideReadUnprovenNote);
  };
  return { outsideReads, unsentProperties, noteRowsLeft };
}
