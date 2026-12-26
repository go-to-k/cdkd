/**
 * go-to-k/cdkd#9397 and #9407 class: under `UpdateReplacePolicy: Retain` (`retainOldOnReplace`),
 * every provider whose own `update()` replaces the resource sends no delete of the old one. A
 * create-first provider creates the copy and returns it, with no `beforeOldDelete`. A delete-first
 * provider either creates the copy first and returns it the same way, or, where the copy cannot sit
 * beside the kept resource, refuses before it sends anything. The populations are every provider
 * source asking `beforeReplace('create-first')` / `beforeReplace('delete-first')`; every other
 * source reporting `wasReplaced: true` is named below with why it keeps no old copy to delete.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateContext } from '../../../src/types/resource.js';
import { createFirst, deleteFirst, ROWS } from './_in-update-replace-rows.js';
import { DELETE_FIRST_ROWS } from './_in-update-delete-first-rows.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const root = join(import.meta.dirname, '../../../src/provisioning/providers');
const replacing = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .filter((file) =>
    /\bwasReplaced(: (?!false\b|boolean\b)|,|\s*\})/.test(readFileSync(join(root, file), 'utf8'))
  )
  .sort();

/** Replacements of a placeholder id, not a resource. */
const NEITHER: Record<string, string> = {
  [join('custom-resource', 'create-update.ts')]:
    "the handler decides; the old id is left to the engine's cleanup, which reads the policy",
  'wait-condition-handle-provider.ts': 'a legacy placeholder id, no resource to keep',
};

const deleteFirstCases = Object.entries(DELETE_FIRST_ROWS).flatMap(([file, cases]) =>
  cases.map((c) => [`${file}: ${c.name}`, c] as const)
);

describe('a provider replacing inside update() keeps the old resource under Retain (#9397, #9407 class)', () => {
  it('every provider source reporting a replacement is create-first, delete-first or named here', () => {
    expect(createFirst.length).toBeGreaterThanOrEqual(4);
    expect(deleteFirst.length).toBeGreaterThanOrEqual(4);
    expect(createFirst.filter((file) => deleteFirst.includes(file))).toEqual([]);
    expect(
      replacing.filter((file) => !createFirst.includes(file) && !deleteFirst.includes(file))
    ).toEqual(Object.keys(NEITHER).sort());
    expect(createFirst).toEqual(Object.keys(ROWS).sort());
    expect(deleteFirst).toEqual(Object.keys(DELETE_FIRST_ROWS).sort());
    for (const cases of Object.values(DELETE_FIRST_ROWS)) expect(cases.length).toBeGreaterThan(0);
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

  describe.each(deleteFirstCases)('delete-first %s', (_name, c) => {
    const run = async (context: UpdateContext) => {
      const order: string[] = [];
      const provider = await c.provider(order);
      const hooked: UpdateContext = {
        ...context,
        beforeReplace: async (o, change) => {
          order.push(`beforeReplace ${o}${change?.cfnUpdatesInPlace === true ? ' in-place' : ''}`);
        },
        beforeOldDelete: async () => {
          order.push('beforeOldDelete');
        },
      };
      const sent = provider.update('Res', c.physicalId, c.type, c.desired, c.previous, hooked);
      return { order, sent };
    };

    it('replaces delete-first without Retain', async () => {
      const { order, sent } = await run({});
      expect((await sent).wasReplaced).toBe(true);
      expect(order[0]).toBe('beforeReplace delete-first');
      expect(order.indexOf('delete')).toBeGreaterThan(0);
      expect(order.indexOf('create')).toBeGreaterThan(order.indexOf('delete'));
    });

    const verdict = {
      keeps: 'creates first and sends no delete',
      refuses: 'refuses before sending anything',
      'cfn-update': 'deletes first as without it, saying CloudFormation updates in place',
    }[c.underRetain];
    it(`under Retain ${verdict}`, async () => {
      const { order, sent } = await run({ retainOldOnReplace: true });
      if (c.underRetain === 'cfn-update') {
        expect((await sent).wasReplaced).toBe(true);
        expect(order[0]).toBe('beforeReplace delete-first in-place');
        expect(order.indexOf('create')).toBeGreaterThan(order.indexOf('delete'));
        expect(order.indexOf('delete')).toBeGreaterThan(0);
        return;
      }
      if (c.underRetain === 'refuses') {
        await expect(sent).rejects.toThrow(/UpdateReplacePolicy: Retain/);
        expect(order).toEqual([]);
        return;
      }
      const result = await sent;
      expect(order).toEqual(['beforeReplace create-first', 'create']);
      expect(result).toMatchObject({ wasReplaced: true });
      // Kept under the same id only when the result says so, or the engine reports nothing kept.
      if (result.physicalId === c.physicalId) expect(result.oldRetained).toBe(true);
      expect(result.outcome).toBeUndefined();
    });
  });
});
