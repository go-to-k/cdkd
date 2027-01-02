import { describe, expect, it } from 'vite-plus/test';
import {
  REFUSED_EMPTY_LISTS,
  withoutRefusedEmptyLists,
} from '../../../src/provisioning/refused-empty-lists.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { EMPTY_LIST_SENDS } from './sdk-wire-empty-lists.js';

type Bag = Record<string, unknown>;

/** `{ A: [{ B: leaf }] }` for `A[].B`, with a sibling beside every step. */
function bagFor(path: string, leaf: unknown): Bag {
  const [head, ...rest] = path.split('.');
  const key = head!.replace('[]', '');
  const inner = rest.length === 0 ? leaf : bagFor(rest.join('.'), leaf);
  return { Sibling: 'kept', [key]: head!.endsWith('[]') ? [inner, { Other: [] }] : inner };
}

const ROWS = Object.entries(REFUSED_EMPTY_LISTS).flatMap(([type, lists]) => [
  ...[...(lists.create ?? []), ...(lists.createAndUpdate ?? [])].map((path) => ({
    type,
    operation: 'create' as const,
    path,
  })),
  ...(lists.createAndUpdate ?? []).map((path) => ({ type, operation: 'update' as const, path })),
]);

describe('lists AWS refuses empty and CloudFormation deploys', () => {
  it.each(ROWS)('$type $operation drops an empty $path and nothing else', (row) => {
    const empty = bagFor(row.path, []);
    const before = structuredClone(empty);
    const sent = withoutRefusedEmptyLists(row.type, empty, row.operation);
    const key = row.path.split('.').pop()!;
    expect(JSON.stringify(sent)).toBe(JSON.stringify(before).replace(`,"${key}":[]`, ''));
    expect(JSON.stringify(sent)).not.toBe(JSON.stringify(before));
    expect(empty).toEqual(before);
  });

  it.each(ROWS)('$type $operation sends a filled $path untouched', (row) => {
    const filled = bagFor(row.path, ['x']);
    expect(withoutRefusedEmptyLists(row.type, filled, row.operation)).toBe(filled);
  });

  it.each(['x', null, 0, {}])('leaves a malformed value %j for the provider to refuse', (value) => {
    for (const row of ROWS) {
      const bag = bagFor(row.path, value);
      expect(withoutRefusedEmptyLists(row.type, bag, row.operation)).toBe(bag);
    }
  });

  it('keeps an empty list of a type or an operation without a row', () => {
    const glue = { DatabaseInput: { CreateTableDefaultPermissions: [] } };
    expect(withoutRefusedEmptyLists('AWS::Glue::Database', glue, 'create')).toBe(glue);
    const emptied = { GlobalSecondaryIndexes: [] };
    expect(withoutRefusedEmptyLists('AWS::DynamoDB::Table', emptied, 'update')).toBe(emptied);
  });

  it('never lists a send the wire ledger says still happens', () => {
    const stillSent = ROWS.filter(
      (row) => row.operation === 'create' && row.path in (EMPTY_LIST_SENDS[row.type] ?? {})
    );
    expect(stillSent).toEqual([]);
  });

  // CloudFormation kept the cache when `SnapshotArns: []` was removed.
  it.each(ROWS.filter((row) => row.path.split('.')[0] === row.path))(
    '$type: $path moving between absent and empty replaces nothing',
    async ({ type, path }) => {
      for (const [before, after] of [[{ [path]: [] }, {}], [{}, { [path]: [] }]]) {
        const [change] = await new DiffCalculator().compareProperties(type, before!, after!);
        expect(change).toMatchObject({ path, requiresReplacement: false });
      }
    }
  );

  it('keeps a table whose index gains or loses an empty NonKeyAttributes', async () => {
    const indexes = (projection: Bag) => ({
      LocalSecondaryIndexes: [{ IndexName: 'i', Projection: { ProjectionType: 'ALL', ...projection } }],
    });
    for (const [before, after] of [[{ NonKeyAttributes: [] }, {}], [{}, { NonKeyAttributes: [] }]]) {
      const [change] = await new DiffCalculator().compareProperties(
        'AWS::DynamoDB::Table',
        indexes(before!),
        indexes(after!)
      );
      expect(change).toMatchObject({ requiresReplacement: false });
    }
  });

  it('still replaces when a create-only list is filled or emptied', () => {
    const rules = new ReplacementRulesRegistry();
    const zones = [{ AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-1'] }];
    const NAT = 'AWS::EC2::NatGateway';
    expect(rules.requiresReplacement(NAT, 'AvailabilityZoneAddresses', [], zones)).toBe(true);
    expect(rules.requiresReplacement(NAT, 'AvailabilityZoneAddresses', undefined, zones)).toBe(true);
    const indexes = [{ IndexName: 'i' }];
    expect(rules.requiresReplacement('AWS::DynamoDB::Table', 'LocalSecondaryIndexes', indexes, [])).toBe(true);
  });
});
