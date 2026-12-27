import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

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

function settled(sent: Record<string, unknown>, read: Record<string, unknown>): boolean | undefined {
  const live = { GlobalSecondaryIndexes: [{ IndexName: 'idx' }], Replicas: [read] };
  return new DynamoDBGlobalTableProvider().unsettledValueSettled(
    TYPE,
    'Replicas',
    { Replicas: [sent] },
    live.Replicas,
    live
  );
}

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

  it.each(leaves)('%s: shown when held, unshown when moved or absent', (path) => {
    const sent = replicaWith(path, 'sent-value');
    expect(settled(sent, readOf(sent))).toBe(true);
    expect(settled(sent, readOf(replicaWith(path, 'other-value')))).toBe(false);
    const absent = readOf(replicaWith(path, undefined));
    expect(settled(sent, absent)).toBe(false);
  });

  it.each(Object.keys(AWS_FILLED))('%s unsent: shown only at its AWS default', (member) => {
    const sent = { Region: 'us-east-1' };
    expect(settled(sent, readOf(sent))).toBe(true);
    const moved = { ...readOf(sent), [member]: member === 'Tags' ? [{ Key: 'k', Value: 'v' }] : { x: 1 } };
    expect(settled(sent, moved)).toBe(false);
  });
});
