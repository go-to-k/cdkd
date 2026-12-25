import { stringifyJsonPayload } from '../../../utils/display-safe.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import {
  unsettledPropertiesOf,
  withUnsettledProperties,
  withUnsettledReplacedKeysOf,
  withoutUnsettledProperties,
  unsettledItemsField,
  owedItemsOf,
  unsettledItemsTopKey,
} from '../../../state/unsettled-properties.js';
import {
  type NotComparedCause,
  type StackDriftReport,
  matchOutcome,
  notComparedOutcomes,
  ANY_OF_IT_COMPARED,
} from './outcome.js';
import { displayDriftPath, displayDriftValue } from './report.js';
import { withGuardReadRetry } from '../../../deployment/guard-read-retry.js';

/**
 * Stable contract for tooling: an uncompared resource appears only under `notCompared`, never in
 * `clean`.
 */
interface StackDriftJson {
  stack: string;
  region: string;
  drifted: Array<{
    logicalId: string;
    type: string;
    changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }>;
    referencesUnresolved: boolean;
  }>;
  clean: Array<{ logicalId: string; type: string; referencesUnresolved: false }>;
  deleted: Array<{ logicalId: string; type: string; nestedStackRecordMissing?: true }>;
  notSupported: Array<{ logicalId: string; type: string }>;
  warnings?: string[];
  unsettled?: Array<{ logicalId: string; type: string; properties: string[] }>;
  skipped: Array<{ logicalId: string; type: string }>;
  notCompared: Array<{
    logicalId: string;
    type: string;
    referencesUnresolved: boolean;
    cause: NotComparedCause;
  }>;
}

export async function settleUnsettled(
  record: ResourceState,
  logicalId: string,
  providerOf: () => ResourceProvider | undefined
): Promise<ResourceState> {
  const names = unsettledPropertiesOf(record);
  if (names.size === 0) return record;
  let kept: ReadonlySet<string> = new Set();
  try {
    const provider = providerOf();
    if (provider?.unsettledInTransition !== undefined) {
      const inTransition = provider.unsettledInTransition.bind(provider);
      kept = await withGuardReadRetry(
        () =>
          inTransition(record.physicalId, logicalId, record.resourceType, names, record.properties),
        logicalId
      );
    }
  } catch {
    kept = names;
  }
  const owed = new Set([...owedItemsOf(record).keys()].map(unsettledItemsTopKey));
  const keep = [...names].filter((name) => kept.has(name) || owed.has(name));
  if (keep.length === names.size) return record;
  return {
    ...withUnsettledReplacedKeysOf(
      withUnsettledProperties(withoutUnsettledProperties(record), keep),
      record
    ),
    ...unsettledItemsField(record, keep),
  };
}

export function unsettledRowsOf(
  report: StackDriftReport
): Array<{ logicalId: string; type: string; properties: string[] }> {
  const rows: Array<{ logicalId: string; type: string; properties: string[] }> = [];
  const resources = report.state.resources ?? {};
  for (const logicalId of Object.keys(resources).sort()) {
    const record = resources[logicalId];
    const names = unsettledPropertiesOf(record);
    if (names.size === 0) continue;
    rows.push({
      logicalId,
      type: typeof record?.resourceType === 'string' ? record.resourceType : 'unknown',
      properties: [...names].sort(),
    });
  }
  return rows;
}

export function writeJsonReport(reports: StackDriftReport[]): void {
  const payload: StackDriftJson[] = reports.map((r) => {
    const unsettled = unsettledRowsOf(r);
    const drifted: StackDriftJson['drifted'] = [];
    const clean: StackDriftJson['clean'] = [];
    const deleted: StackDriftJson['deleted'] = [];
    const notSupported: StackDriftJson['notSupported'] = [];
    const skipped: StackDriftJson['skipped'] = [];
    for (const o of r.outcomes) {
      matchOutcome<void>(o, {
        drifted: (d) => {
          drifted.push({
            logicalId: d.logicalId,
            type: d.resourceType,
            changes: d.changes.map(({ keys: _keys, ...change }) => ({
              ...change,
              path: displayDriftPath(d, change.path),
              stateValue: displayDriftValue(d, change.stateValue),
              awsValue: displayDriftValue(d, change.awsValue),
            })),
            referencesUnresolved: d.notComparedCause !== undefined,
          });
        },
        clean: (c) => {
          clean.push({ logicalId: c.logicalId, type: c.resourceType, referencesUnresolved: false });
        },
        notCompared: () => {},
        unsupported: (u) => {
          notSupported.push({ logicalId: u.logicalId, type: u.resourceType });
        },
        skipped: (sk) => {
          skipped.push({ logicalId: sk.logicalId, type: sk.resourceType });
        },
        deleted: (del) => {
          deleted.push({
            logicalId: del.logicalId,
            type: del.resourceType,
            ...(del.nestedStackRecordMissing === true && {
              nestedStackRecordMissing: true as const,
            }),
          });
        },
      });
    }
    const notCompared: StackDriftJson['notCompared'] = notComparedOutcomes(r).map(
      ({ outcome, cause }) => ({
        logicalId: outcome.logicalId,
        type: outcome.resourceType,
        referencesUnresolved: ANY_OF_IT_COMPARED[cause],
        cause,
      })
    );
    return {
      stack: r.stackName,
      region: r.region,
      ...(r.warnings.length > 0 && { warnings: r.warnings }),
      ...(unsettled.length > 0 && { unsettled }),
      drifted,
      deleted,
      clean,
      notSupported,
      skipped,
      notCompared,
    };
  });
  // Escaped, not sanitised: values must parse back unchanged while no raw control or bidi
  // character reaches the terminal.
  process.stdout.write(`${stringifyJsonPayload(payload)}\n`);
}
