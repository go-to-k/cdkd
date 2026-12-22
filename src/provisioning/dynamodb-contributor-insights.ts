/**
 * CreateTable/UpdateTable ignore ContributorInsightsSpecification, per-index included (the SDK
 * serializer drops it); UpdateContributorInsights applies it.
 */
import { hasOwnKey } from '../utils/own-keys.js';
import { configBooleanRefusal, configStringRefusal, coerceCfnBoolean } from './config-shape.js';

export const CONTRIBUTOR_INSIGHTS_KEY = 'ContributorInsightsSpecification';

export type ContributorInsightsSpecRead =
  | { kind: 'absent' }
  | { kind: 'usable'; enabled: boolean; mode?: string }
  /**
   * Never coerce an unreadable value to a default: Boolean('false') is true, which would enable
   * what the template disabled.
   */
  | { kind: 'unusable'; reason: string };

export function readContributorInsightsSpec(
  value: unknown,
  path: string
): ContributorInsightsSpecRead {
  if (value === undefined || value === null) return { kind: 'absent' };
  const refusal =
    configBooleanRefusal(value, 'Enabled', path) ?? configStringRefusal(value, 'Mode', '', path);
  if (refusal !== undefined) return { kind: 'unusable', reason: refusal };
  const block = value as Record<string, unknown>;
  const enabled = coerceCfnBoolean(block['Enabled']) ?? false;
  const mode = block['Mode'];
  return typeof mode === 'string' && mode.length > 0
    ? { kind: 'usable', enabled, mode }
    : { kind: 'usable', enabled };
}

export interface ContributorInsightsOp {
  indexName?: string;
  action: 'ENABLE' | 'DISABLE';
  mode?: string;
}

export function planContributorInsightsOp(
  desired: ContributorInsightsSpecRead,
  previous: ContributorInsightsSpecRead,
  onUnusable: (reason: string) => void
): Omit<ContributorInsightsOp, 'indexName'> | undefined {
  if (desired.kind === 'unusable') {
    onUnusable(desired.reason);
    return undefined;
  }
  if (desired.kind === 'absent') {
    // A previous side already disabled needs no call: a strict re-read reads DISABLING as
    // disabled, and a second DISABLE would race the first.
    return previous.kind === 'absent' || (previous.kind === 'usable' && !previous.enabled)
      ? undefined
      : { action: 'DISABLE' };
  }
  if (
    previous.kind === 'usable' &&
    previous.enabled === desired.enabled &&
    (!desired.enabled || previous.mode === desired.mode)
  ) {
    return undefined;
  }
  if (!desired.enabled) return { action: 'DISABLE' };
  return desired.mode === undefined
    ? { action: 'ENABLE' }
    : { action: 'ENABLE', mode: desired.mode };
}

/**
 * No index name here: a resolved template value embedded in the path could escape masking when
 * short.
 */
export const INDEX_CONTRIBUTOR_INSIGHTS_PATH = `GlobalSecondaryIndexes[].${CONTRIBUTOR_INSIGHTS_KEY}`;

export function indexEntriesByName(value: unknown): Map<string, Record<string, unknown>> {
  const byName = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(value)) return byName;
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const name = (entry as Record<string, unknown>)['IndexName'];
    if (typeof name === 'string') byName.set(name, entry as Record<string, unknown>);
  }
  return byName;
}

/** Never address an index the update removed: the call fails with ResourceNotFoundException. */
export function planIndexContributorInsightsOps(
  desiredIndexes: unknown,
  previousIndexes: unknown,
  onUnusable: (indexName: string, reason: string) => void
): ContributorInsightsOp[] {
  const previousByName = indexEntriesByName(previousIndexes);
  const ops: ContributorInsightsOp[] = [];
  for (const [indexName, entry] of indexEntriesByName(desiredIndexes)) {
    const path = INDEX_CONTRIBUTOR_INSIGHTS_PATH;
    const op = planContributorInsightsOp(
      readContributorInsightsSpec(entry[CONTRIBUTOR_INSIGHTS_KEY], path),
      readContributorInsightsSpec(previousByName.get(indexName)?.[CONTRIBUTOR_INSIGHTS_KEY], path),
      (reason) => onUnusable(indexName, reason)
    );
    if (op !== undefined) ops.push({ indexName, ...op });
  }
  return ops;
}

export function contributorInsightsRefusals(tableBlock: unknown, indexes: unknown): string[] {
  const refusals: string[] = [];
  const table = readContributorInsightsSpec(tableBlock, CONTRIBUTOR_INSIGHTS_KEY);
  if (table.kind === 'unusable') refusals.push(table.reason);
  if (!Array.isArray(indexes)) return refusals;
  (indexes as unknown[]).forEach((entry, position) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return;
    const read = readContributorInsightsSpec(
      (entry as Record<string, unknown>)[CONTRIBUTOR_INSIGHTS_KEY],
      `GlobalSecondaryIndexes[${position}].${CONTRIBUTOR_INSIGHTS_KEY}`
    );
    if (read.kind === 'unusable') refusals.push(read.reason);
  });
  return refusals;
}

export function stripIndexContributorInsights<T>(entry: T): T {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
  if (!(CONTRIBUTOR_INSIGHTS_KEY in entry)) return entry;
  const { [CONTRIBUTOR_INSIGHTS_KEY]: _stripped, ...rest } = entry as Record<string, unknown>;
  return rest as T;
}

export function indexDeclaresContributorInsights(
  desiredEntry: Record<string, unknown> | undefined
): boolean {
  return (
    readContributorInsightsSpec(desiredEntry?.[CONTRIBUTOR_INSIGHTS_KEY], '').kind === 'usable'
  );
}

function enabledForStatus(
  status: string | undefined,
  transientAsTarget: boolean
): boolean | undefined {
  if (status === 'ENABLED' || (transientAsTarget && status === 'ENABLING')) return true;
  if (status === 'DISABLED' || (transientAsTarget && status === 'DISABLING')) return false;
  return undefined;
}

/**
 * ENABLING/DISABLING read as their target: the deploy does not wait for the toggle, so the
 * post-deploy capture usually sees them.
 */
export function reverseMapTableContributorInsights(
  status: string | undefined,
  mode: string | undefined
): Record<string, unknown> | undefined {
  const enabled = enabledForStatus(status, true);
  if (enabled === undefined) return undefined;
  const block: Record<string, unknown> = { Enabled: enabled };
  if (enabled && mode !== undefined) block['Mode'] = mode;
  return block;
}

export function completeTableContributorInsightsBaseline(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (hasOwnKey(baseline, CONTRIBUTOR_INSIGHTS_KEY)) return undefined;
  const live = aws[CONTRIBUTOR_INSIGHTS_KEY];
  if (typeof live !== 'object' || live === null || Array.isArray(live)) return undefined;
  const declared = readContributorInsightsSpec(
    properties[CONTRIBUTOR_INSIGHTS_KEY],
    CONTRIBUTOR_INSIGHTS_KEY
  );
  if (declared.kind !== 'usable') return undefined;
  const block: Record<string, unknown> = { Enabled: declared.enabled };
  if (!declared.enabled) return block;
  const liveBlock = live as Record<string, unknown>;
  const mode =
    declared.mode ??
    (liveBlock['Enabled'] === true && typeof liveBlock['Mode'] === 'string'
      ? liveBlock['Mode']
      : undefined);
  if (mode !== undefined) block['Mode'] = mode;
  return block;
}

export function reverseMapIndexContributorInsights(
  status: string | undefined,
  mode: string | undefined,
  declaredBlock: unknown
): Record<string, unknown> | undefined {
  const declared = readContributorInsightsSpec(declaredBlock, INDEX_CONTRIBUTOR_INSIGHTS_PATH);
  if (declared.kind !== 'usable') return undefined;
  const enabled = enabledForStatus(status, true);
  if (enabled === undefined) return undefined;
  const declaredEnabled = (declaredBlock as Record<string, unknown>)['Enabled'];
  const block: Record<string, unknown> = {
    Enabled:
      typeof declaredEnabled !== 'string'
        ? enabled
        : declared.enabled === enabled
          ? declaredEnabled
          : String(enabled),
  };
  if (enabled && declared.mode !== undefined) {
    const liveMode = mode ?? (status === 'ENABLING' ? declared.mode : undefined);
    if (liveMode !== undefined) block['Mode'] = liveMode;
  }
  return block;
}
