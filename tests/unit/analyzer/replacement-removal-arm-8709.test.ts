import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8709: removing NodeToNodeEncryptionOptions, EncryptionAtRestOptions
// or VPCOptions from an `AWS::OpenSearchService::Domain` replaces the domain
// under CloudFormation, while Cloud Control refuses the in-place update
// (NotUpdatable). cdkd planned each removal in place, so the deploy failed.
// Removing a block that left its member unset changes nothing in AWS and stays
// in place.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-snapshot.generated.js')
  >('../../../src/provisioning/create-only-snapshot.generated.js');
  return {
    ...actual,
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

const TYPE = 'AWS::OpenSearchService::Domain';
const BASE: Bag = {
  EngineVersion: 'OpenSearch_2.17',
  ClusterConfig: { InstanceType: 't3.small.search', InstanceCount: 1 },
  EBSOptions: { EBSEnabled: true, VolumeType: 'gp3', VolumeSize: 10 },
};

async function change(key: string, before: Bag, after: Bag): Promise<boolean | undefined> {
  const state: StackState = {
    version: 1,
    stackName: 'OpenSearch8709',
    resources: { R: { physicalId: 'dom-1', resourceType: TYPE, properties: before, attributes: {} } },
    outputs: {},
    lastModified: 0,
  };
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: { R: { Type: TYPE, Properties: after } },
  });
  return changes.get('R')?.propertyChanges?.find((c) => c.path === key)?.requiresReplacement;
}

const VPC = { SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] };

describe('OpenSearch domain removals CloudFormation replaces (go-to-k/cdkd#8709)', () => {
  it.each([
    ['NodeToNodeEncryptionOptions', { Enabled: true }],
    ['NodeToNodeEncryptionOptions', { Enabled: 'true' }],
    ['EncryptionAtRestOptions', { Enabled: true }],
    ['EncryptionAtRestOptions', { Enabled: true, KmsKeyId: 'arn:aws:kms:us-east-1:111:key/k' }],
    ['VPCOptions', VPC],
  ])('replaces on removing %s %j', async (key, block) => {
    expect(await change(key, { ...BASE, [key]: block }, BASE)).toBe(true);
  });

  it.each([
    ['NodeToNodeEncryptionOptions', { Enabled: false }],
    ['NodeToNodeEncryptionOptions', {}],
    ['EncryptionAtRestOptions', { Enabled: 'false' }],
    ['VPCOptions', { SubnetIds: [] }],
    ['VPCOptions', {}],
  ])('keeps the domain on removing %s %j, which left the setting unset', async (key, block) => {
    expect(await change(key, { ...BASE, [key]: block }, BASE)).toBe(false);
  });

  it('keeps a changed block in place: only the removal replaces', async () => {
    const key = 'NodeToNodeEncryptionOptions';
    expect(
      await change(key, { ...BASE, [key]: { Enabled: false } }, { ...BASE, [key]: { Enabled: true } })
    ).toBe(false);
  });
});

describe('RDS DBCluster AvailabilityZones removal replaces, as CloudFormation does (go-to-k/cdkd#8709 sibling)', () => {
  const T = 'AWS::RDS::DBCluster';
  const base = { Engine: 'aurora-mysql', MasterUsername: 'admin' };
  const verdictFor = async (before: Bag, after: Bag) => {
    const state: StackState = {
      version: 1,
      stackName: 'Rds8709',
      resources: { R: { physicalId: 'c-1', resourceType: T, properties: before, attributes: {} } },
      outputs: {},
      lastModified: 0,
    };
    const changes = await new DiffCalculator().calculateDiff(state, { Resources: { R: { Type: T, Properties: after } } });
    return changes.get('R')?.propertyChanges?.find((c) => c.path === 'AvailabilityZones')?.requiresReplacement;
  };

  it('replaces on removing a declared zone list, and not on removing an empty one', async () => {
    expect(await verdictFor({ ...base, AvailabilityZones: ['us-east-1a', 'us-east-1b'] }, base)).toBe(true);
    expect(await verdictFor({ ...base, AvailabilityZones: [] }, base)).toBe(false);
  });
});

describe('a measured removal row applies to an updateable-classified key too (go-to-k/cdkd#8709)', () => {
  // Generated over every `updateableProperties` key of the registry: a row
  // there must replace on the removal (the updateable verdict judged a
  // change) and leave a change in place. Rows are added for the test only.
  it('replaces every such key on its removal once a row exists', async () => {
    const { ReplacementRulesRegistry } = await import('../../../src/analyzer/replacement-rules.js');
    const { MEASURED_REMOVAL_REPLACEMENTS } = await import('../../../src/analyzer/replacement-rules/removal-arm.js');
    const rows = MEASURED_REMOVAL_REPLACEMENTS as Map<string, { refs: number[]; measured: string }>;
    const keys = [...new ReplacementRulesRegistry().rules].flatMap(([type, rule]) =>
      [...(rule.updateableProperties ?? [])]
        .filter((key) => !rule.conditionalReplacements?.has(key) && !rows.has(`${type}#${key}`))
        .map((key) => ({ type, key }))
    );
    expect(keys.length).toBeGreaterThan(20);
    let checked = 0;
    for (const { type, key } of keys) {
      const row = `${type}#${key}`;
      rows.set(row, { refs: [8709], measured: 'test-only row' });
      try {
        const state = (props: Bag): StackState => ({
          version: 1,
          stackName: 'Upd8709',
          resources: { R: { physicalId: 'p', resourceType: type, properties: props, attributes: {} } },
          outputs: {},
          lastModified: 0,
        });
        const diff = async (before: Bag, after: Bag) =>
          (await new DiffCalculator().calculateDiff(state(before), { Resources: { R: { Type: type, Properties: after } } }))
            .get('R')
            ?.propertyChanges?.find((c) => c.path === key)?.requiresReplacement;
        const removal = await diff({ [key]: 'x' }, {});
        if (removal === undefined) continue;
        checked++;
        expect(removal, row).toBe(true);
        expect(await diff({ [key]: 'x' }, { [key]: 'y' }), row).not.toBe(true);
      } finally {
        rows.delete(row);
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});
