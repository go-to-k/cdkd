import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';

// Deletes come from list diffs, so a malformed list must never read as empty: refuse it if
// desired, apply add-only if recorded.

export type BudgetListKind = 'NotificationsWithSubscribers' | 'ResourceTags';
type BudgetListSide = 'desired' | 'recorded';

type BudgetListRead =
  | { kind: 'list'; items: Record<string, unknown>[] }
  | { kind: 'malformed'; onlySecret: boolean };

export const BUDGET_LIST_WHAT: Record<BudgetListKind, string> = {
  NotificationsWithSubscribers:
    'entries with a Notification (NotificationType, ComparisonOperator, numeric Threshold) ' +
    'and Subscribers (SubscriptionType, Address)',
  ResourceTags: 'tags with a string Key',
};

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isThreshold(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

function isWellFormedBudgetEntry(
  kind: BudgetListKind,
  entry: unknown,
  side: BudgetListSide,
  ignoreSecrets = false
): boolean {
  if (!isPlainRecord(entry)) return false;
  const checkSecret = side === 'desired' && !ignoreSecrets;
  if (kind === 'ResourceTags') {
    if (!isNonEmptyString(entry['Key'])) return false;
    return !(checkSecret && holdsSecretDerivedEntry(entry['Key']));
  }
  const notification = entry['Notification'];
  if (
    !isPlainRecord(notification) ||
    !isNonEmptyString(notification['NotificationType']) ||
    !isNonEmptyString(notification['ComparisonOperator']) ||
    !isThreshold(notification['Threshold']) ||
    (notification['ThresholdType'] != null && !isNonEmptyString(notification['ThresholdType']))
  ) {
    return false;
  }
  if (checkSecret && holdsSecretDerivedEntry(notification)) return false;
  const subscribers = entry['Subscribers'];
  if (subscribers == null) return true;
  return (
    Array.isArray(subscribers) &&
    subscribers.every(
      (s) =>
        isPlainRecord(s) &&
        isNonEmptyString(s['SubscriptionType']) &&
        isNonEmptyString(s['Address']) &&
        !(checkSecret && holdsSecretDerivedEntry(s['Address']))
    )
  );
}

export function readBudgetList(
  kind: BudgetListKind,
  value: unknown,
  side: BudgetListSide
): BudgetListRead {
  if (value === undefined || value === null) return { kind: 'list', items: [] };
  if (Array.isArray(value) && value.every((e) => isWellFormedBudgetEntry(kind, e, side))) {
    return { kind: 'list', items: value as Record<string, unknown>[] };
  }
  return {
    kind: 'malformed',
    onlySecret:
      Array.isArray(value) && value.every((e) => isWellFormedBudgetEntry(kind, e, side, true)),
  };
}

export function removableRecorded(
  kind: BudgetListKind,
  items: Record<string, unknown>[]
): Record<string, unknown>[] {
  if (kind === 'ResourceTags') return items.filter((t) => !holdsSecretDerivedEntry(t['Key']));
  return items
    .filter((e) => !holdsSecretDerivedEntry(e['Notification']))
    .map((e) =>
      Array.isArray(e['Subscribers'])
        ? {
            ...e,
            Subscribers: (e['Subscribers'] as Record<string, unknown>[]).filter(
              (s) => !holdsSecretDerivedEntry(s['Address'])
            ),
          }
        : e
    );
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function isoDate(value: unknown): string | undefined {
  let date: Date;
  if (typeof value === 'number') date = new Date(value < 1e12 ? value * 1000 : value);
  else if (typeof value === 'string' && /^\d+$/.test(value)) {
    const n = Number(value);
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else if (typeof value === 'string') date = parseCfnTimestamp(value);
  else if (value instanceof Date) date = value;
  else return undefined;
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function canonicalSpend(spend: unknown): unknown {
  if (!isPlainRecord(spend)) return spend;
  const amount = finiteNumber(spend['Amount']);
  return amount === undefined || amount === spend['Amount'] ? spend : { ...spend, Amount: amount };
}

/** Drift comparison bags only, never a desired bag bound for AWS. */
export function canonicalizeBudgetDriftBag(side: Record<string, unknown>): Record<string, unknown> {
  let out = side;
  const budget = side['Budget'];
  if (isPlainRecord(budget)) {
    let nextBudget = budget;
    const set = (key: string, value: unknown): void => {
      if (value === nextBudget[key]) return;
      if (nextBudget === budget) nextBudget = { ...budget };
      nextBudget[key] = value;
    };
    set('BudgetLimit', canonicalSpend(budget['BudgetLimit']));
    const planned = budget['PlannedBudgetLimits'];
    if (isPlainRecord(planned)) {
      const entries = Object.entries(planned).map(([key, spend]) => [key, canonicalSpend(spend)]);
      if (entries.some(([key, spend]) => spend !== planned[key as string])) {
        set('PlannedBudgetLimits', Object.fromEntries(entries));
      }
    }
    const period = budget['TimePeriod'];
    if (isPlainRecord(period)) {
      let nextPeriod = period;
      for (const key of ['Start', 'End']) {
        if (period[key] === undefined) continue;
        const iso = isoDate(period[key]);
        if (iso === undefined || iso === period[key]) continue;
        if (nextPeriod === period) nextPeriod = { ...period };
        nextPeriod[key] = iso;
      }
      set('TimePeriod', nextPeriod);
    }
    if (nextBudget !== budget) out = { ...out, Budget: nextBudget };
  }
  const list = side['NotificationsWithSubscribers'];
  if (Array.isArray(list)) {
    let changed = false;
    const nextList = list.map((entry: unknown) => {
      if (!isPlainRecord(entry) || !isPlainRecord(entry['Notification'])) return entry;
      const notification = entry['Notification'];
      const threshold = finiteNumber(notification['Threshold']);
      const fillType = notification['ThresholdType'] == null;
      const fixThreshold = threshold !== undefined && threshold !== notification['Threshold'];
      if (!fillType && !fixThreshold) return entry;
      changed = true;
      return {
        ...entry,
        Notification: {
          ...notification,
          ...(fixThreshold && { Threshold: threshold }),
          ...(fillType && { ThresholdType: 'PERCENTAGE' }),
        },
      };
    });
    if (changed) out = { ...out, NotificationsWithSubscribers: nextList };
  }
  return out;
}

/** CloudFormation deploys an empty `And` / `Or` as an omitted one; the Budgets API refuses it. */
export function withoutEmptyOperands(expression: unknown): unknown {
  if (!isPlainRecord(expression)) return expression;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(expression)) {
    if (key === 'Not') out[key] = withoutEmptyOperands(value);
    else if ((key !== 'And' && key !== 'Or') || !Array.isArray(value)) out[key] = value;
    else if (value.length > 0) out[key] = value.map(withoutEmptyOperands);
  }
  return out;
}

export function declaresLegacyFilterShape(
  properties: Record<string, unknown> | undefined
): boolean {
  const budget = properties?.['Budget'];
  if (!isPlainRecord(budget)) return false;
  const legacy = budget['CostFilters'] != null || budget['CostTypes'] != null;
  const current = budget['FilterExpression'] != null || budget['Metrics'] != null;
  return legacy && !current;
}

export function dropElapsedPlannedLimits(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  nowMs: number
): Record<string, unknown> {
  const budget = baseline['Budget'];
  const awsBudget = aws['Budget'];
  if (!isPlainRecord(budget) || !isPlainRecord(awsBudget)) return baseline;
  const planned = budget['PlannedBudgetLimits'];
  if (!isPlainRecord(planned)) return baseline;
  const awsPlanned = isPlainRecord(awsBudget['PlannedBudgetLimits'])
    ? awsBudget['PlannedBudgetLimits']
    : {};
  const elapsed = (key: string): boolean =>
    !Object.hasOwn(awsPlanned, key) && /^\d+$/.test(key) && Number(key) * 1000 < nowMs;
  const kept = Object.entries(planned).filter(([key]) => !elapsed(key));
  if (kept.length === Object.keys(planned).length) return baseline;
  return { ...baseline, Budget: { ...budget, PlannedBudgetLimits: Object.fromEntries(kept) } };
}
