/**
 * go-to-k/cdkd#8458: `cdkd import` routes a resource as a deploy of the same
 * template does. Before, it routed by type alone, so a template declaring a
 * property its SDK provider leaves to Cloud Control (a Firehose Snowflake
 * destination) was imported and recorded `sdk`, and drift and revert then read
 * it through a provider that does not carry that property.
 *
 * Generated over every registered SDK type: a template declaring every schema
 * property, and one declaring none, import through the route
 * `getProviderFor({ resourceType, properties })` (a fresh deploy's routing)
 * picks, record its layer, and an unroutable template fails its row.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { importOne } from '../../../src/cli/commands/import/import-one.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

// No provider reaches AWS here: each `import` answers with a fixed id.
const importedBy = new Map<ResourceProvider, number>();
function stubImport(provider: ResourceProvider): void {
  provider.import = vi.fn(async () => {
    importedBy.set(provider, (importedBy.get(provider) ?? 0) + 1);
    return { physicalId: 'id-8458', attributes: {} };
  });
}
stubImport(registry.getCloudControlProvider() as unknown as ResourceProvider);

const SDK_TYPES = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk' && TOP_LEVEL_PROPERTIES.has(type))
  .sort();
for (const type of SDK_TYPES) {
  const provider = registry.getProvider(type);
  if (provider.import) stubImport(provider);
}

const everyKey = (type: string): Record<string, unknown> =>
  Object.fromEntries((TOP_LEVEL_PROPERTIES.get(type) ?? []).map((key) => [key, 'x']));

async function run(type: string, properties: Record<string, unknown>) {
  return importOne({
    logicalId: 'R',
    resource: { Type: type, Properties: properties },
    stackName: 'S',
    region: 'us-east-1',
    providerRegistry: registry,
    override: 'id-8458',
    overrides: new Map(),
  });
}

/** A fresh deploy's routing of the same template, or the error it refuses with. */
function deployRoute(type: string, properties: Record<string, unknown>) {
  try {
    return registry.getProviderFor({ resourceType: type, properties, quiet: true });
  } catch (error) {
    return error as Error;
  }
}

describe('cdkd import routes as a deploy of the template does (#8458)', () => {
  it('covers the SDK types, a Cloud Control route among them', () => {
    // Literal floors, so an emptied registry cannot pass vacuously.
    expect(SDK_TYPES.length).toBeGreaterThanOrEqual(150);
    const toCc = SDK_TYPES.filter((type) => {
      const route = deployRoute(type, everyKey(type));
      return !(route instanceof Error) && route.provisionedBy === 'cc-api';
    });
    expect(toCc.length).toBeGreaterThanOrEqual(20);
    expect(toCc).toContain('AWS::KinesisFirehose::DeliveryStream');
  });

  it.each(SDK_TYPES)('%s', async (type) => {
    for (const properties of [everyKey(type), {}]) {
      const route = deployRoute(type, properties);
      const row = await run(type, properties);
      if (route instanceof Error) {
        expect(row.outcome, `${type}: refused as a deploy refuses`).toBe('failed');
        continue;
      }
      if (!route.provider.import) {
        expect(row.outcome).toBe('skipped-no-impl');
        continue;
      }
      expect(row.outcome, `${type} ${JSON.stringify(row.reason)}`).toBe('imported');
      expect(row.provisionedBy, type).toBe(route.provisionedBy);
    }
  });

  it('imports a Snowflake stream through Cloud Control, recorded cc-api', async () => {
    const before = importedBy.get(registry.getCloudControlProvider() as unknown as ResourceProvider) ?? 0;
    const row = await run('AWS::KinesisFirehose::DeliveryStream', {
      DeliveryStreamName: 'stream',
      SnowflakeDestinationConfiguration: { AccountUrl: 'https://a.snowflakecomputing.com' },
    });
    expect(row.provisionedBy).toBe('cc-api');
    expect(importedBy.get(registry.getCloudControlProvider() as unknown as ResourceProvider)).toBe(
      before + 1
    );
  });
});
