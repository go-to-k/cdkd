import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { REPLICA_DRIFT_DEFAULTS } from '../../../src/provisioning/providers/dynamodb-globaltable/replica-shape.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../src/deployment/unsettled-convergence.js';

/**
 * go-to-k/cdkd#9512 (recurrence of #7453): over every `Replicas` member the registry schema
 * declares, a sent value counts as shown when the read holds it beside AWS's own defaults, and
 * never when the read holds another value or none.
 */
const TYPE = 'AWS::DynamoDB::GlobalTable';
const schema = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-schemas/AWS-DynamoDB-GlobalTable.json', import.meta.url), 'utf8')
) as { nestedPropertyPaths: Record<string, string[]> };
const ARRAY_SEGMENTS = new Set(['GlobalSecondaryIndexes', 'Tags']);
const IDENTITY_MEMBERS = new Set(['IndexName', 'Key']);

const paths = schema.nestedPropertyPaths['Replicas']!;
const leaves = paths.filter(
  (path) =>
    !paths.some((other) => other.startsWith(`${path}.`)) &&
    !path.endsWith('SeedCapacity') &&
    !IDENTITY_MEMBERS.has(path.split('.').pop()!)
);

/** A replica holding `value` at `path`, with each array element carrying its identity member. */
function replicaWith(path: string, value: unknown): Record<string, unknown> {
  const replica: Record<string, unknown> = { Region: 'us-east-1' };
  let node: Record<string, unknown> = replica;
  const segments = path.split('.');
  segments.forEach((segment, i) => {
    if (i === segments.length - 1) {
      node[segment] = value;
    } else if (ARRAY_SEGMENTS.has(segment)) {
      const element: Record<string, unknown> =
        segment === 'Tags' ? { Key: 'k' } : { IndexName: 'idx' };
      node[segment] = [element];
      node = element;
    } else {
      const child: Record<string, unknown> = {};
      node[segment] = child;
      node = child;
    }
  });
  return replica;
}

/** The verdict the post-write check, the unsettled convergence and `drift --revert` share. */
async function settled(sent: Record<string, unknown>, read: Record<string, unknown>): Promise<boolean> {
  const desired = { GlobalSecondaryIndexes: [{ IndexName: 'idx' }], Replicas: [sent] };
  const live = { GlobalSecondaryIndexes: [{ IndexName: 'idx' }], Replicas: [read] };
  const provider = new DynamoDBGlobalTableProvider();
  const cmp = await sentValueComparator(provider, TYPE, 'table', desired);
  return !sentValueUnheld(cmp, 'Replicas', desired, sentDesiredOf(cmp, desired), live);
}

/** What the read fills in for a replica whose template leaves these out (measured, #9512). */
const AWS_FILLED: Record<string, unknown> = {
  TableClass: 'STANDARD',
  DeletionProtectionEnabled: false,
  ContributorInsightsSpecification: { Enabled: false },
  PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
  Tags: [],
};

/** The read: what was sent, plus AWS's default for every top-level member the sent replica lacks. */
function readOf(sent: Record<string, unknown>): Record<string, unknown> {
  const read = structuredClone(sent);
  for (const [key, value] of Object.entries(AWS_FILLED)) {
    if (read[key] === undefined) read[key] = structuredClone(value);
  }
  return read;
}

describe('every Replicas member the schema declares (#9512)', () => {
  it('covers the schema population', () => {
    expect(leaves.length).toBeGreaterThanOrEqual(25);
    expect(leaves).toContain('DeletionProtectionEnabled');
    expect(leaves).toContain('GlobalSecondaryIndexes.ReadOnDemandThroughputSettings.MaxReadRequestUnits');
  });

  it('fills in every member the drift comparison knows a default of', () => {
    expect(Object.keys(AWS_FILLED).sort()).toEqual(
      REPLICA_DRIFT_DEFAULTS.map(([member]) => member).sort()
    );
  });

  it.each(leaves)('%s: shown when held, unshown when moved or absent', async (path) => {
    const sent = replicaWith(path, 'sent-value');
    expect(await settled(sent, readOf(sent))).toBe(true);
    expect(await settled(sent, readOf(replicaWith(path, 'other-value')))).toBe(false);
    expect(await settled(sent, readOf(replicaWith(path, undefined)))).toBe(false);
  });

  it.each(Object.keys(AWS_FILLED))('%s unsent: shown only at its AWS default', async (member) => {
    const sent = { Region: 'us-east-1' };
    expect(await settled(sent, readOf(sent))).toBe(true);
    const moved = { ...readOf(sent), [member]: member === 'Tags' ? [{ Key: 'k', Value: 'v' }] : { x: 1 } };
    expect(await settled(sent, moved)).toBe(false);
  });

  const switches: [string, (on: unknown) => unknown][] = [
    ['DeletionProtectionEnabled', (on) => on],
    ['ContributorInsightsSpecification', (on) => ({ Enabled: on })],
    ['PointInTimeRecoverySpecification', (on) => ({ PointInTimeRecoveryEnabled: on })],
  ];

  it.each(switches)('%s: shown only when the read holds the sent state', async (member, of) => {
    for (const sent of [true, false, 'false']) {
      for (const live of [true, false]) {
        const verdict = await settled(
          { Region: 'us-east-1', [member]: of(sent) },
          readOf({ Region: 'us-east-1', [member]: of(live) })
        );
        expect(verdict, `sent ${JSON.stringify(sent)}, read ${live}`).toBe(
          String(sent) === String(live)
        );
      }
    }
    // Sent as nothing, a setting AWS still holds on is not shown.
    const on = readOf({ Region: 'us-east-1', [member]: of(true) });
    expect(await settled({ Region: 'us-east-1' }, on)).toBe(false);
  });

  it('recovery sent off with a period: shown when the read holds it off', async () => {
    const sent = {
      Region: 'us-east-1',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false, RecoveryPeriodInDays: 35 },
    };
    expect(await settled(sent, readOf({ Region: 'us-east-1' }))).toBe(true);
    const on = { PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 } };
    expect(await settled(sent, readOf({ Region: 'us-east-1', ...on }))).toBe(false);
  });

  it('a bare index entry the read omits: shown only beside nothing else', async () => {
    const sent = { Region: 'us-east-1', GlobalSecondaryIndexes: [{ IndexName: 'idx' }] };
    expect(await settled(sent, readOf({ Region: 'us-east-1' }))).toBe(true);
    const withSettings = readOf({
      Region: 'us-east-1',
      GlobalSecondaryIndexes: [{ IndexName: 'idx', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 5 } }],
    });
    expect(await settled(sent, withSettings)).toBe(false);
  });
});
