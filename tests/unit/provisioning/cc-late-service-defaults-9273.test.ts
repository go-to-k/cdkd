/**
 * go-to-k/cdkd#9273: AWS sets an APS workspace's `OutOfOrderTimeWindowInSeconds` and
 * `RuleQueryOffsetInSeconds` from 0 to 60 some 20-30 s after the create, so the create's baseline
 * holds 0 for keys the template never declared. Drift must not report that move, nor
 * `--revert` send the 0 back, while a later change of the setting still reports.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

const TYPE = 'AWS::APS::Workspace';
const config = (outOfOrder: number, offset: number): Bag => ({
  Alias: 'ws',
  WorkspaceConfiguration: {
    RetentionPeriodInDays: 150,
    OutOfOrderTimeWindowInSeconds: outOfOrder,
    RuleQueryOffsetInSeconds: offset,
    LimitsPerLabelSets: [],
  },
});
const created = config(0, 0);

const changesOf = async (aws: Bag, properties: Bag = { Alias: 'ws' }) => {
  const resource: ResourceState = {
    physicalId: 'arn:aws:aps:us-east-1:111111111111:workspace/ws-1',
    resourceType: TYPE,
    properties,
    observedProperties: created,
    provisionedBy: 'cc-api',
  };
  const changes = await computeDriftChanges({
    resource,
    logicalId: 'Ws',
    provider: new CloudControlProvider(),
    comparisonBaseline: created,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map(({ path, stateValue, awsValue }) => ({ path, stateValue, awsValue }));
};

describe('APS workspace settings AWS applies after the create', () => {
  it('reports nothing once AWS holds its own default', async () => {
    expect(await changesOf(config(60, 60))).toEqual([]);
  });

  it('reports nothing while AWS still holds the interim value', async () => {
    expect(await changesOf(config(0, 0))).toEqual([]);
  });

  it('reports a later change against AWS default, so --revert sends 60, not 0', async () => {
    expect(await changesOf(config(120, 60))).toEqual([
      {
        path: 'WorkspaceConfiguration.OutOfOrderTimeWindowInSeconds',
        stateValue: 60,
        awsValue: 120,
      },
    ]);
  });

  it('compares a declared setting against the baseline as captured', async () => {
    const declared = {
      Alias: 'ws',
      WorkspaceConfiguration: { OutOfOrderTimeWindowInSeconds: 0 },
    };
    expect(await changesOf(config(60, 60), declared)).toEqual([
      {
        path: 'WorkspaceConfiguration.OutOfOrderTimeWindowInSeconds',
        stateValue: 0,
        awsValue: 60,
      },
    ]);
  });

  it("hands --revert's desired bag AWS default", async () => {
    const pair = await new CloudControlProvider().canonicalizeDriftPair(
      TYPE,
      created,
      config(120, 60),
      { Alias: 'ws' }
    );
    expect(pair.baseline).toEqual(config(60, 60));
    expect(pair.aws).toEqual(config(120, 60));
  });
});
