import fc from 'fast-check';
import { expect, it } from 'vite-plus/test';
import { replacementGeneratedNameMoves } from '../../../src/deployment/replacement-name-holder.js';
import {
  fallbackNamePathFor,
  fallbackNameRuleTypes,
  generatedNameFor,
  withNameGeneration,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';

// RefusedCreateKeepsOld, CdkdGeneratedNameOrder.tla: replay the order cdkd picks against an AWS
// where the old resource has any name and another resource may hold the one the create asks for.
const nested = fallbackNameRuleTypes().filter((type) => fallbackNamePathFor(type)!.length > 1);

it('a refused create leaves the old un-named resource in place', () => {
  expect(nested.length).toBeGreaterThanOrEqual(4);
  fc.assert(
    fc.property(
      fc.constantFrom(...nested),
      fc.boolean(),
      fc.nat({ max: 5 }),
      fc.constantFrom('current', 'next', 'endsInNext', 'catalogThenNext', 'imported'),
      fc.boolean(),
      fc.boolean(),
      fc.stringMatching(/^[A-Z][A-Za-z0-9]{0,40}$/),
      (type, suffixed, generation, heldKind, ccMade, holderExists, logicalId) => {
        const scope = {
          stackName: 'App',
          stackInstanceId: suffixed ? '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f' : undefined,
          nameGenerations: suffixed ? new Map([[logicalId, generation]]) : undefined,
        };
        const at = <T>(g: number, fn: () => T): T =>
          withStackScope(scope, () => withNameGeneration({ logicalId, generation: g }, fn));
        const name = (g: number): string => at(g, () => generatedNameFor(type, logicalId));
        const next = name(generation + 1);
        const held = {
          current: name(generation),
          next,
          endsInNext: `archive|${next}`,
          catalogThenNext: `1|${next}`,
          imported: 'imported',
        }[heldKind];
        const table = type === 'AWS::Glue::Table';
        // A Cloud Control budget id does not show the name.
        fc.pre(!(ccMade && type === 'AWS::Budgets::Budget'));
        const catalog = ccMade && (table || type === 'AWS::Glue::Connection') ? '1|' : '';
        const idOf = (n: string): string =>
          `${catalog}${table ? 'db|' : ''}${n}`;
        const change = at(generation + 1, () =>
          replacementGeneratedNameMoves({
            oldResourceType: type,
            newResourceType: type,
            createdVia: 'sdk',
            oldVia: ccMade ? 'cc-api' : 'sdk',
            desiredProperties: {
              CatalogId: '1',
              ...(table && { DatabaseName: 'db' }),
              [fallbackNamePathFor(type)![0]!]: {},
            },
            physicalId: idOf(held),
            logicalId,
          })
        );
        // Nobody else can hold the old resource's own name.
        const refused = holderExists && held !== next;
        const oldDeletedFirst = change === undefined;
        expect(refused && oldDeletedFirst).toBe(false);
        // Delete-first is the only order that works when the name stays.
        expect(oldDeletedFirst).toBe(held === next);
      }
    ),
    { numRuns: 1000 }
  );
});
