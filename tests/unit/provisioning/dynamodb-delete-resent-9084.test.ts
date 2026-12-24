import { describe, it, expect, vi } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ResourceInUseException } from '@aws-sdk/client-dynamodb';
import { acceptResentTableDelete } from '../../../src/provisioning/dynamodb-index-busy-delete.js';

const inUse = (message: string): ResourceInUseException =>
  new ResourceInUseException({ message, $metadata: {} });
const refusing = (error: unknown) => vi.fn().mockRejectedValue(error);

describe('a DeleteTable the SDK sent again after its answer was lost (#9084)', () => {
  it('is accepted when AWS says the table is being deleted', async () => {
    const send = refusing(
      inUse('Attempt to change a resource which is still in use: Table is being deleted: t')
    );
    await expect(acceptResentTableDelete(send)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    inUse('Attempt to change a resource which is still in use: Table is being updated: t'),
    inUse('Attempt to change a resource which is still in use: Table is being created: t'),
    Object.assign(new Error('Table is being deleted'), { name: 'AccessDeniedException' }),
  ])('passes any other refusal on: $message', async (error) => {
    await expect(acceptResentTableDelete(refusing(error))).rejects.toBe(error);
  });

  it('covers every DeleteTable a DynamoDB provider sends', () => {
    const root = join(import.meta.dirname, '../../../src/provisioning/providers');
    const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => /dynamodb/.test(f) && f.endsWith('.ts'))
      .map((f) => readFileSync(join(root, f), 'utf8'))
      .join('\n');
    const sends = sources.match(/new DeleteTableCommand\(/g) ?? [];
    const covered =
      sources.match(
        /acceptResentTableDelete\(\(\) =>\s*this\.dynamoDBClient\.send\(new DeleteTableCommand\(/g
      ) ?? [];
    expect(sends).toHaveLength(4);
    expect(covered).toHaveLength(4);
  });
});
