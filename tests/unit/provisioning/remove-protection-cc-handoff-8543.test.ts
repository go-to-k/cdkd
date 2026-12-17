/**
 * go-to-k/cdkd#8543: a type whose `--remove-protection` flip only its SDK
 * provider owns (`SDK_REMOVE_PROTECTION_TYPES`) can also sit on the Cloud
 * Control route, where `DeleteResource` cannot lift the protection and the
 * Cloud Control registry (`cc-protection-properties.ts`) does not flip it. Each
 * such type is decided here: handed to its SDK provider
 * (`REMOVE_PROTECTION_SDK_DELETE_FAMILIES`), covered by another branch of the
 * Cloud Control delete, or a known gap with its reason. A type joining the SDK
 * list fails until it is decided.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: vi.fn(), config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

import { SDK_REMOVE_PROTECTION_TYPES } from '../../../src/provisioning/remove-protection-types.js';
import { ccProtectionRegistryTypes } from '../../../src/provisioning/cc-protection-properties.js';
import {
  REMOVE_PROTECTION_SDK_DELETE_FAMILIES,
  SDK_DELETE_FAMILIES,
} from '../../../src/provisioning/cloud-control/delete-guards.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const providerClasses = await loadProviderClasses();

/** Covered by another branch of `deleteInIdLogScope`, with the branch. */
const HANDLED_ELSEWHERE: ReadonlyMap<string, string> = new Map([
  ['AWS::AutoScaling::AutoScalingGroup', 'the ASGProvider delegation (#798)'],
  ['AWS::EMR::Cluster', 'the EMRClusterProvider delegation (#6975)'],
  ['AWS::EC2::Instance', 'the in-place DisableApiTermination flip'],
  ['AWS::RDS::DBCluster', 'SDK_DELETE_FAMILIES (#3993)'],
  ['AWS::RDS::DBInstance', 'SDK_DELETE_FAMILIES (#3993)'],
  ['AWS::Neptune::DBCluster', 'SDK_DELETE_FAMILIES (#4029)'],
]);

/**
 * Not handed off yet: the SDK provider builds its clients from the shared
 * `getAwsClients()`, so it cannot be pinned to the Cloud Control client's
 * region the pre-flight vetted. Shrink-only.
 */
const KNOWN_GAPS: ReadonlyMap<string, string> = new Map([
  ['AWS::DynamoDB::Table', 'clients from getAwsClients(), not pinnable to the Cloud Control region'],
  ['AWS::DynamoDB::GlobalTable', 'clients from getAwsClients(), not pinnable to the Cloud Control region'],
  ['AWS::Logs::LogGroup', 'clients from getAwsClients(), not pinnable to the Cloud Control region'],
]);

describe('--remove-protection on the Cloud Control route (#8543)', () => {
  it('decides every SDK remove-protection type exactly once', () => {
    for (const type of SDK_REMOVE_PROTECTION_TYPES) {
      const decided = [
        REMOVE_PROTECTION_SDK_DELETE_FAMILIES.has(type),
        HANDLED_ELSEWHERE.has(type),
        KNOWN_GAPS.has(type),
      ].filter(Boolean).length;
      expect(decided, type).toBe(1);
    }
    for (const type of [
      ...REMOVE_PROTECTION_SDK_DELETE_FAMILIES.keys(),
      ...HANDLED_ELSEWHERE.keys(),
      ...KNOWN_GAPS.keys(),
    ]) {
      expect(SDK_REMOVE_PROTECTION_TYPES, type).toContain(type);
    }
    expect(KNOWN_GAPS.size).toBeLessThanOrEqual(3);
  });

  it('hands off no type the Cloud Control registry flips, nor one an RDS-family hand-off owns', () => {
    const registry = new Set(ccProtectionRegistryTypes());
    for (const type of REMOVE_PROTECTION_SDK_DELETE_FAMILIES.keys()) {
      expect(registry.has(type), type).toBe(false);
      expect(SDK_DELETE_FAMILIES.has(type), type).toBe(false);
    }
  });

  it.each([...REMOVE_PROTECTION_SDK_DELETE_FAMILIES.keys()])(
    '%s goes to the SDK provider cdkd registers for it',
    async (type) => {
      const registry = new ProviderRegistry();
      registerAllProviders(registry, providerClasses);
      const delegate = await new CloudControlProvider().sdkDeleteDelegateInCcRegion(type, 'R', 'r-1');
      expect(delegate.constructor).toBe(registry.getProvider(type).constructor);
    }
  );
});
