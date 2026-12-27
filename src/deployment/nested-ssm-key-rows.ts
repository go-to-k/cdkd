import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { readsParameterStore } from '../utils/parameter-types.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';
import { childTemplateLoader } from './nested-output-templates.js';
import { markOutsideReadChildRuns } from './nested-outside-reads.js';
import { mayForceNestedRow } from './nested-ssm-name-check.js';
import { nestedRowParameterReadings } from './secret-redaction/nested-row-parameters.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedSsmKeyRows {
  forcedRows: Set<string>;
  /** Rows with an unexplained stored mask, whose update the redacted-read refusal would fail. */
  deferredRows: Set<string>;
}

/**
 * Recorded nested stack rows that pass, or hold a nested stack below them that passes, a key to an
 * SSM-typed parameter. CloudFormation reads such a parameter on every update of the stack, so the
 * child runs although its row is unchanged. `conditions`: the verdicts of this level's conditions;
 * one without a verdict is read both ways. Reads only templates.
 */
export function nestedRowsPassingSsmKey(args: {
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>> | undefined;
  nestedTemplates: Readonly<Record<string, string>> | undefined;
  conditions: Readonly<Record<string, boolean>> | undefined;
}): NestedSsmKeyRows {
  const out: NestedSsmKeyRows = { forcedRows: new Set(), deferredRows: new Set() };
  const loader = childTemplateLoader(args.nestedTemplates);
  if (loader === undefined) return out;
  for (const [logicalId, declared] of Object.entries(args.template.Resources ?? {})) {
    const row =
      args.resources && Object.hasOwn(args.resources, logicalId)
        ? args.resources[logicalId]
        : undefined;
    if (declared?.Type !== NESTED_STACK_TYPE || row?.resourceType !== NESTED_STACK_TYPE) continue;
    if (!passesSsmKey(declared, args.conditions, loader, logicalId, new Set())) continue;
    (mayForceNestedRow(row, declared) ? out.forcedRows : out.deferredRows).add(logicalId);
  }
  return out;
}

function passesSsmKey(
  declared: { Properties?: Record<string, unknown> },
  conditions: Readonly<Record<string, boolean>> | undefined,
  loader: ChildTemplateLoader,
  logicalId: string,
  chain: ReadonlySet<string>
): boolean {
  const child = loader(logicalId);
  if (child === undefined || chain.has(child.identity)) return false;
  const ssmTyped = Object.entries(child.template.Parameters ?? {})
    .filter(([, definition]) => readsParameterStore((definition as { Type?: unknown })?.Type))
    .map(([name]) => name);
  if (ssmTyped.length > 0) {
    const readings = nestedRowParameterReadings(declared.Properties?.['Parameters'], conditions);
    // A block no name can be read from may pass any of them.
    if (readings === undefined) return true;
    if (readings.some((reading) => ssmTyped.some((name) => Object.hasOwn(reading, name)))) {
      return true;
    }
  }
  const below = new Set(chain).add(child.identity);
  return Object.entries(child.template.Resources ?? {}).some(
    ([id, resource]) =>
      resource?.Type === NESTED_STACK_TYPE &&
      passesSsmKey(resource, undefined, child.childTemplate, id, below)
  );
}

/** Marks the rows an SSM-typed key runs and no other check forces, so what is shown names that cause. */
export function markSsmKeyChildRuns(
  changes: ReadonlyMap<string, ResourceChange>,
  ssmKeyRows: ReadonlySet<string> | undefined,
  otherwiseForced: ReadonlySet<string>
): void {
  for (const logicalId of ssmKeyRows ?? []) {
    const change = changes.get(logicalId);
    if (otherwiseForced.has(logicalId) || change?.nestedChildHeal !== true) continue;
    change.nestedChildSsmKey = true;
  }
}

/** For a caller that unions the forced rows itself: every row to run, and how to mark them. */
export function ssmKeyChildRunsFor(
  args: Parameters<typeof nestedRowsPassingSsmKey>[0] & {
    otherwiseForced: ReadonlySet<string>;
    outsideReadRows: ReadonlySet<string> | undefined;
    info: (line: string) => void;
  }
): { all: ReadonlySet<string>; mark: (changes: ReadonlyMap<string, ResourceChange>) => void } {
  const { forcedRows, deferredRows } = nestedRowsPassingSsmKey(args);
  for (const row of deferredRows) args.info(nestedSsmKeyDeferredNote(row));
  return {
    all: new Set([...args.otherwiseForced, ...forcedRows, ...(args.outsideReadRows ?? [])]),
    mark: (changes) => {
      markSsmKeyChildRuns(changes, forcedRows, args.otherwiseForced);
      markOutsideReadChildRuns(changes, args.outsideReadRows, args.otherwiseForced);
    },
  };
}

export function nestedSsmKeyDeferredNote(logicalId: string): string {
  return safeMsg`Nested stack ${logicalId}: it passes a key to an SSM-typed parameter below it, which CloudFormation reads again on every update, but its record holds a value cdkd stores masked, so this deploy does not run it to read that parameter again; the next deploy that changes the nested stack does`;
}
