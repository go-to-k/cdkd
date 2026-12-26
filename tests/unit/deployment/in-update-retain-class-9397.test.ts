/**
 * go-to-k/cdkd#9397 class: under `UpdateReplacePolicy: Retain` (`retainOldOnReplace`), every
 * provider whose own `update()` replaces the resource create-first creates the copy and returns it,
 * with no `beforeOldDelete` and no delete of the old resource. The population is every provider
 * source asking `beforeReplace('create-first')`; every other source reporting `wasReplaced: true`
 * is named below with why it keeps no old copy to delete.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateContext } from '../../../src/types/resource.js';
import { createFirst, ROWS } from './_in-update-replace-rows.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const root = join(import.meta.dirname, '../../../src/provisioning/providers');
const replacing = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .filter((file) => /wasReplaced: (true|identityChanged)/.test(readFileSync(join(root, file), 'utf8')))
  .sort();

/** Replacements that delete first (go-to-k/cdkd#9407) or replace a placeholder id, not a resource. */
const NOT_CREATE_FIRST: Record<string, string> = {
  [join('ec2', 'route.ts')]: 'delete-first',
  [join('ec2', 'sg-ingress-update.ts')]: 'delete-first',
  [join('route53', 'record-set.ts')]: 'delete-first',
  'sns-subscription-provider.ts': 'delete-first',
  'wait-condition-handle-provider.ts': 'a legacy placeholder id, no resource to keep',
};

describe('a provider replacing inside update() keeps the old resource under Retain (#9397 class)', () => {
  it('every provider source reporting a replacement is create-first or named here', () => {
    expect(replacing.length).toBeGreaterThanOrEqual(createFirst.length + 1);
    expect(replacing.filter((file) => !createFirst.includes(file))).toEqual(
      Object.keys(NOT_CREATE_FIRST).sort()
    );
    expect(createFirst).toEqual(Object.keys(ROWS).sort());
  });

  it.each(createFirst)('%s', async (file) => {
    const row = ROWS[file]!;
    const provider = await row.provider();
    const order: string[] = [];
    const methods = provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    vi.spyOn(methods, row.create).mockImplementation(async () => {
      order.push('create');
      return { physicalId: 'copy-id', attributes: { Arn: 'copy-arn' } };
    });
    vi.spyOn(methods, row.delete).mockImplementation(async () => {
      order.push('delete');
      return undefined;
    });
    const context: UpdateContext = {
      retainOldOnReplace: true,
      beforeReplace: async (o) => {
        order.push(`beforeReplace ${o}`);
      },
      beforeOldDelete: async () => {
        order.push('beforeOldDelete');
      },
    };
    const result = await provider.update(
      'Res',
      row.physicalId,
      row.type,
      row.desired,
      row.previous,
      context
    );
    expect(order).toEqual(['beforeReplace create-first', 'create']);
    expect(result).toMatchObject({ physicalId: 'copy-id', wasReplaced: true });
    expect(result.outcome).toBeUndefined();
  });
});
