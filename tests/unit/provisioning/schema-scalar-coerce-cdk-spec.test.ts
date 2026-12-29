/**
 * go-to-k/cdkd#7896: what the scalar conversion could change for an ordinary
 * CDK app. CDK's typed L1 classes emit each property in the type its service
 * spec (`@aws-cdk/aws-service-spec`) gives it; where that type differs from
 * the registry schema's, every L1 user's value would be converted. Each such
 * path must be a reviewed decision: listed in `NOT_COERCED` (the conversion
 * would only manufacture a difference), or in `CONVERTED_ON_PURPOSE` below
 * with the reason the conversion is wanted. A spec bump that adds one fails
 * here until someone decides.
 */
import { describe, it, expect } from 'vite-plus/test';
import { createRequire } from 'node:module';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { NOT_COERCED, type ScalarTypeTree } from '../../../src/provisioning/schema-scalar-coerce.js';

/** `Type path` -> why converting a CDK-typed value there is right. Empty today. */
const CONVERTED_ON_PURPOSE: ReadonlyMap<string, string> = new Map();

interface SpecPropertyType {
  type: string;
  element?: SpecPropertyType;
  reference?: { $ref: string };
}
interface SpecDb {
  all(kind: 'resource'): Array<{
    cloudFormationType: string;
    properties: Record<string, { type: SpecPropertyType }>;
  }>;
  get(kind: 'typeDefinition', id: string): { properties: Record<string, { type: SpecPropertyType }> };
}

const KIND: Record<string, string> = { string: 's', integer: 'i', number: 'n', boolean: 'b' };

describe('CDK L1 types against the shipped scalar table', () => {
  it('every disagreement is a reviewed decision', () => {
    const require = createRequire(import.meta.url);
    const { loadAwsServiceSpecSync } = require('@aws-cdk/aws-service-spec') as {
      loadAwsServiceSpecSync: () => SpecDb;
    };
    const db = loadAwsServiceSpecSync();

    const disagreements: string[] = [];
    const missing: string[] = [];
    let compared = 0;
    let maps = 0;
    const walk = (
      type: SpecPropertyType,
      tree: ScalarTypeTree | string | undefined,
      path: string,
      resourceType: string,
      depth: number
    ): void => {
      if (depth > 10) return;
      if (type.type === 'map' && type.element?.type === 'string') {
        maps++;
        if (typeof tree !== 'object' || tree['{}'] !== 's') missing.push(`${resourceType} ${path}`);
      }
      if (tree === undefined) return;
      if (type.type in KIND) {
        if (typeof tree !== 'string') return;
        compared++;
        if (tree !== KIND[type.type]) disagreements.push(`${resourceType} ${path}`);
        return;
      }
      if (typeof tree === 'string') return;
      if (type.type === 'array' && type.element) {
        walk(type.element, tree['[]'], `${path}[]`, resourceType, depth + 1);
      } else if (type.type === 'map' && type.element) {
        walk(type.element, tree['{}'], `${path}.{}`, resourceType, depth + 1);
      } else if (type.type === 'ref' && type.reference) {
        const def = db.get('typeDefinition', type.reference.$ref);
        for (const [name, prop] of Object.entries(def.properties)) {
          walk(prop.type, tree[name], `${path}.${name}`, resourceType, depth + 1);
        }
      }
    };
    for (const resource of db.all('resource')) {
      const json = PROPERTY_SCALAR_TYPES.get(resource.cloudFormationType);
      if (json === undefined) continue;
      const tree = JSON.parse(json) as ScalarTypeTree;
      for (const [name, prop] of Object.entries(resource.properties)) {
        walk(prop.type, tree[name], name, resource.cloudFormationType, 0);
      }
    }

    expect(maps).toBeGreaterThan(400);
    expect(missing.sort(), 'a map CDK types as strings, which the table lacks').toEqual([]);
    // Floor: the walk must reach the population, or "no disagreement" is vacuous.
    expect(compared).toBeGreaterThan(25_000);
    const reviewed = new Set([
      ...[...NOT_COERCED].flatMap(([type, paths]) => [...paths].map((p) => `${type} ${p}`)),
      ...CONVERTED_ON_PURPOSE.keys(),
    ]);
    expect(disagreements.filter((d) => !reviewed.has(d)).sort()).toEqual([]);
    // ...and no reviewed entry outlives the disagreement it was written for.
    // The nested stack's map agrees; its caller converts it.
    expect([...reviewed].filter((r) => !disagreements.includes(r)).sort()).toEqual([
      'AWS::CloudFormation::Stack Parameters.{}',
    ]);
  });
});
