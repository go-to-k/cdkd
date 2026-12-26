/**
 * go-to-k/cdkd#9386 class: every provider whose own `update()` replaces the resource create-first
 * hands the copy it created to `beforeOldDelete`, before it sends the old resource's delete, as the
 * id and attributes its result then names. The population is every provider source asking
 * `beforeReplace('create-first')`; a new one fails here until it has a row.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { ReplacementCopy, UpdateContext } from '../../../src/types/resource.js';
import { createFirst, ROWS } from './_in-update-replace-rows.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

describe('a provider replacing inside update() hands its copy over before the old delete (#9386 class)', () => {
  it('every create-first provider has a row, and every row a provider', () => {
    expect(createFirst.length).toBeGreaterThanOrEqual(4);
    expect(createFirst).toEqual(Object.keys(ROWS).sort());
  });

  it.each(createFirst)('%s', async (file) => {
    const row = ROWS[file]!;
    const provider = await row.provider();
    const order: string[] = [];
    const made = { physicalId: 'copy-id', attributes: { Arn: 'copy-arn' } };
    const methods = provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    vi.spyOn(methods, row.create).mockImplementation(async () => {
      order.push('create');
      return made;
    });
    vi.spyOn(methods, row.delete).mockImplementation(async () => {
      order.push('delete');
      return undefined;
    });
    const handed: ReplacementCopy[] = [];
    const context: UpdateContext = {
      beforeReplace: async () => undefined,
      beforeOldDelete: async (copy) => {
        order.push('beforeOldDelete');
        handed.push(copy);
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
    expect(order).toEqual(['create', 'beforeOldDelete', 'delete']);
    expect(result.wasReplaced).toBe(true);
    expect(handed).toEqual([{ physicalId: result.physicalId, attributes: result.attributes }]);
    expect(handed[0]!.physicalId).toBe('copy-id');
  });
});
