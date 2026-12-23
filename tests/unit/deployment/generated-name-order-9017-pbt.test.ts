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
// where another resource may already hold the next generated name.
const nested = fallbackNameRuleTypes().filter((type) => fallbackNamePathFor(type)!.length > 1);
const topLevel = ['AWS::DynamoDB::Table', 'AWS::SQS::Queue', 'AWS::RDS::DBProxy'];

it('a refused create leaves the old un-named resource in place', () => {
  expect(nested.length).toBeGreaterThanOrEqual(4);
  fc.assert(
    fc.property(
      fc.constantFrom(...nested, ...topLevel),
      fc.boolean(),
      fc.constantFrom('sdk' as const, 'cc-api' as const),
      fc.nat({ max: 5 }),
      fc.boolean(),
      fc.stringMatching(/^[A-Z][A-Za-z0-9]{0,40}$/),
      (type, suffixed, createdVia, generation, holderExists, logicalId) => {
        const scope = {
          stackName: 'App',
          stackInstanceId: suffixed ? '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f' : undefined,
          nameGenerations: suffixed ? new Map([[logicalId, generation]]) : undefined,
        };
        const at = <T>(g: number, fn: () => T): T =>
          withStackScope(scope, () => withNameGeneration({ logicalId, generation: g }, fn));
        const name = (g: number): string => at(g, () => generatedNameFor(type, logicalId));
        const idOf = (n: string): string => (type === 'AWS::Glue::Table' ? `db|${n}` : n);
        const path = fallbackNamePathFor(type)!;
        const aws = new Set([idOf(name(generation))]);
        const next = idOf(name(generation + 1));
        // Nobody else can hold the old resource's own name.
        const taken = holderExists && !aws.has(next);
        const change = at(generation + 1, () =>
          replacementGeneratedNameMoves({
            oldResourceType: type,
            newResourceType: type,
            createdVia,
            desiredProperties: path.length > 1 ? { [path[0]!]: {} } : {},
            physicalId: idOf(name(generation)),
            logicalId,
          })
        );
        expect(change !== undefined).toBe(suffixed);
        if (change === undefined) aws.delete(idOf(name(generation)));
        else expect(idOf(change.desiredName)).toBe(next);
        if (taken) expect(aws.has(idOf(name(generation)))).toBe(true);
      }
    ),
    { numRuns: 500 }
  );
});
