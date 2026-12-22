import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { WRITE_ONLY_DELETE_PARAMETERS } from '../../../src/provisioning/cloud-control/write-only-delete-parameters.js';
import {
  ccDeleteHandsOff,
  deletesThroughSdkProvider,
} from '../../../src/provisioning/cloud-control/delete-guards.js';
import { STICKY_CC_MIGRATION_EXEMPT } from '../../../src/provisioning/provider-registry/sticky-exempt.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

function deleteRoutesToSdk(resourceType: string): boolean {
  return [undefined, {}].every((previousProperties) => {
    const decision = registry.getProviderFor({
      resourceType,
      provisionedBy: 'cc-api',
      ...(previousProperties !== undefined && { previousProperties }),
      quiet: true,
    });
    return (
      decision.provisionedBy === 'sdk' && decision.provider !== registry.cloudControlProvider
    );
  });
}

const DELETING_CONTEXTS: readonly DeleteContext[] = [
  { deletionPolicy: 'Delete' },
  { deletionPolicy: 'Snapshot', finalSnapshotIdentifier: 'final-snap' },
];

function ccDeleteAlwaysHandsOff(resourceType: string): boolean {
  return DELETING_CONTEXTS.every(
    (context) =>
      (ccDeleteHandsOff('no-snapshot', resourceType, context) &&
        deletesThroughSdkProvider(resourceType, {})) ||
      ccDeleteHandsOff('final-snapshot', resourceType, context)
  );
}

const SDK_PROVIDER_ROWS = WRITE_ONLY_DELETE_PARAMETERS.filter(
  (row) => row.verdict.kind === 'sdk-provider'
);

describe('write-only delete parameters: an sdk-provider verdict reaches the SDK provider on delete (#8640)', () => {
  it('the population is non-empty and names each route the class has', () => {
    const types = SDK_PROVIDER_ROWS.map((row) => row.type);
    expect(types.length).toBeGreaterThanOrEqual(3);
    expect(types).toContain('AWS::AppConfig::Environment');
    expect(types).toContain('AWS::RDS::DBCluster');
  });

  it.each(SDK_PROVIDER_ROWS.map((row) => [`${row.type} ${row.path}`, row.type] as const))(
    '%s: every cc-api record reaches the SDK provider on a delete',
    (_key, resourceType) => {
      expect(
        deleteRoutesToSdk(resourceType) || ccDeleteAlwaysHandsOff(resourceType),
        `${resourceType}: a cc-api record is deleted by Cloud Control DeleteResource, which ` +
          `drops this write-only delete parameter. An 'sdk-coverage' sticky exemption never ` +
          `flips on a delete (no template bag); forward the parameter instead ` +
          `(src/provisioning/cloud-control/write-only-delete-parameters.ts)`
      ).toBe(true);
    }
  );

  it('the check discriminates: an sdk-coverage type stays on Cloud Control at delete, a cc-broken one leaves', () => {
    const coverage = [...STICKY_CC_MIGRATION_EXEMPT].filter(([, e]) => e.mode === 'sdk-coverage');
    const broken = [...STICKY_CC_MIGRATION_EXEMPT].filter(([, e]) => e.mode === 'cc-broken');
    expect(coverage.length).toBeGreaterThan(0);
    expect(broken.length).toBeGreaterThan(0);
    for (const [type] of coverage) {
      expect(deleteRoutesToSdk(type), type).toBe(false);
    }
    for (const [type] of broken) {
      expect(deleteRoutesToSdk(type), type).toBe(true);
    }
    expect(deleteRoutesToSdk('AWS::KMS::Key')).toBe(false);
    expect(ccDeleteAlwaysHandsOff('AWS::KMS::Key')).toBe(false);
  });
});
