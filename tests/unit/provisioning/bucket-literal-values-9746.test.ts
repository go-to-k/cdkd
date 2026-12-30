import { readFileSync } from 'node:fs';
import { expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { savedListShowsWrite } from '../../../src/cli/commands/drift/saved-list-write.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { types } = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-scalar-types.json', import.meta.url), 'utf8')
);
const { realAws } = loadProviderRegistries();

function* strings(node: unknown, path: string[] = []): Generator<string[]> {
  if (node === 's') yield path;
  if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) yield* strings(child, [...path, key]);
  }
}

function sample(path: string[], value: string) {
  return path.reduceRight<unknown>(
    (child, key) => key === '[]' ? [child] : { [key]: child },
    value
  ) as Record<string, unknown>;
}

it('compares every bucket string literally, including nested configuration lists', () => {
  let typesChecked = 0;
  let lists = 0;
  for (const [resourceType, schema] of Object.entries(types)) {
    const paths = [...strings(schema)];
    const keyed = paths.filter(path => {
      if (path.at(-1) !== 'Id' || path.at(-2) !== '[]') return false;
      const parent = path.slice(0, -1).join('.') + '.';
      return paths.some(p => p.at(-1) === 'Prefix' && p.join('.').startsWith(parent));
    });
    if (!keyed.length) continue;
    typesChecked++;
    lists += keyed.length;
    for (const provisionedBy of ['sdk', 'cc-api'] as const) {
      if (provisionedBy === 'sdk' && !realAws.getRegisteredTypes().includes(resourceType)) continue;
      const route = realAws.getProviderFor({ resourceType, provisionedBy });
      const unorderedPaths = route.provider.getDriftUnorderedPaths?.(resourceType) ?? [];
      for (const path of paths) {
        const changes = calculateResourceDrift(sample(path, '[2024]'), sample(path, '[ 2024 ]'), {
          resourceType, unorderedPaths,
        });
        expect(changes.length, `${resourceType} ${provisionedBy} ${path.join('.')}`).toBeGreaterThan(0);
      }
    }
  }
  expect(typesChecked).toBeGreaterThanOrEqual(3);
  expect(lists).toBeGreaterThanOrEqual(10);
});

it.each(['AWS::S3::Bucket', 'AWS::S3Express::DirectoryBucket'])(
  '%s keeps nested inventory field order through both comparison routes',
  resourceType => {
    const list = (OptionalFields: string[]) => [
      { Id: 'one', OptionalFields }, { Id: 'two', Prefix: 'logs/' },
    ];
    const properties = { InventoryConfigurations: list(['Size', 'LastModifiedDate']) };
    const observedProperties = { InventoryConfigurations: list(['LastModifiedDate', 'Size']).reverse() };
    for (const provisionedBy of ['sdk', 'cc-api'] as const) {
      const { provider } = realAws.getProviderFor({ resourceType, provisionedBy });
      const unorderedPaths = provider.getDriftUnorderedPaths?.(resourceType) ?? [];
      const options = { resourceType, unorderedPaths };
      const reversed = { InventoryConfigurations: [...properties.InventoryConfigurations].reverse() };
      expect(calculateResourceDrift(properties, reversed, options)).toEqual([]);
      expect(calculateResourceDrift(properties, observedProperties, options)).toHaveLength(1);
      expect(savedListShowsWrite({
        physicalId: 'bucket', resourceType, provisionedBy, properties, observedProperties,
      }, 'InventoryConfigurations', provider)).toBe(false);
    }
  }
);

it('retains the tag-key comparison when verifying a saved bucket configuration', () => {
  const a = { Key: 'a', Value: '[2024]' };
  const b = { Key: 'b', Value: 'other' };
  const list = (TagFilters: typeof a[]) => [{ Id: 'one', TagFilters }, { Id: 'two', Prefix: 'logs/' }];
  const shows = (tags: typeof a[]) => savedListShowsWrite({
    resourceType: 'AWS::S3::Bucket', physicalId: 'bucket', provisionedBy: 'sdk',
    properties: { MetricsConfigurations: list([a, b]) },
    observedProperties: { MetricsConfigurations: list(tags).reverse() },
  }, 'MetricsConfigurations');
  expect(shows([b, a])).toBe(true);
  expect(shows([b, { ...a, Value: '[ 2024 ]' }])).toBe(false);
  expect(shows([b])).toBe(false);
});
