import { describe, expect, it } from 'vite-plus/test';
import {
  REFUSED_EMPTY_LISTS,
  withoutRefusedEmptyLists,
} from '../../../src/provisioning/refused-empty-lists.js';
import { EMPTY_LIST_SENDS } from './sdk-wire-empty-lists.js';

type Bag = Record<string, unknown>;

/** `{ A: [{ B: leaf }] }` for `A[].B`, with a sibling beside every step. */
function bagFor(path: string, leaf: unknown): Bag {
  const [head, ...rest] = path.split('.');
  const key = head!.replace('[]', '');
  const inner = rest.length === 0 ? leaf : bagFor(rest.join('.'), leaf);
  return { Sibling: 'kept', [key]: head!.endsWith('[]') ? [inner, { Other: [] }] : inner };
}

const ROWS = Object.entries(REFUSED_EMPTY_LISTS).flatMap(([type, operations]) =>
  (['create', 'update'] as const).flatMap((operation) =>
    (operations[operation] ?? []).map((path) => ({ type, operation, path }))
  )
);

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
});
