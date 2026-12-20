/**
 * go-to-k/cdkd#8696, the class: a deprecated top-level key whose value Cloud
 * Control's read model reports under another key, so a removal or change of
 * it sent alone never reaches the handler.
 *
 * The population is every Cloud Control-routed type (`readCcRoutedTypes`) ×
 * every top-level property its schema lists in `deprecatedProperties`
 * (`tests/fixtures/cfn-registry-top-level-deprecated.json`), minus the
 * write-only ones (#8081's ledger decides their removal), the read-only ones
 * (never sent) and the create-only ones (a change replaces the resource).
 * Each remaining key is a measured alias of `CC_READ_MODEL_ALIASES`, or has
 * a verdict below saying why it is not one. A refresh adding a deprecated key
 * fails here until it is classified.
 *
 * Every alias row is driven through the deploy's removal finder and the patch
 * helper over the template transitions measured on the AutoScalingGroup: the
 * alias removed, changed, removed beside a declared read-back key, and kept
 * beside a changed read-back key.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { readCcRoutedTypes } from '../../../scripts/cc-update-population.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import {
  CC_READ_MODEL_ALIASES,
  withCcReadModelAliasOps,
} from '../../../src/provisioning/cc-read-model-aliases.js';
import {
  findCcWriteOnlyRemovalRefusals,
  snapshotWriteOnlyTopLevelKeys,
} from '../../../src/provisioning/cc-write-only-removals.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import type { ResourceChange } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');
const fixture = (file: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(join(ROOT, 'tests/fixtures', file), 'utf8')) as { types: Record<string, unknown> })
    .types;
const deprecated = fixture('cfn-registry-top-level-deprecated.json') as Record<string, string[]>;
type Paths = Record<string, ReadonlyArray<readonly string[]>>;
const topLevel = (paths: Paths, type: string): Set<string> =>
  new Set((paths[type] ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
const createOnly = fixture('cfn-registry-create-only-paths.json') as Paths;
const readOnly = fixture('cfn-registry-read-only-paths.json') as Paths;

/** Why each deprecated key of the population is NOT an alias of another key. */
const NOT_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Measured (us-east-1, #8696): a Cloud Control create with ElasticsearchConfig
  // reads it back under its own key, not under OpenSearchServiceConfig.
  'AWS::AppSync::DataSource': {
    ElasticsearchConfig: 'read back under its own key (measured, #8696)',
  },
  // An unmeasured alias keeps the read-model omission guard's refusal of a
  // proven removal (go-to-k/cdkd#8171), which is explicit. Measuring it needs
  // an IAM Identity Center instance, an account-level prerequisite.
  'AWS::SSO::InstanceAccessControlAttributeConfiguration': {
    InstanceAccessControlAttributeConfiguration:
      'unmeasured alias of AccessControlAttributes; needs an IAM Identity Center instance (#8696)',
  },
  'AWS::B2BI::Transformer': {
    EdiType: 'legacy trait replaced by InputConversion/OutputConversion, not one key',
    FileFormat: 'legacy trait replaced by InputConversion/OutputConversion, not one key',
    MappingTemplate: 'legacy trait replaced by Mapping inside a conversion, not one key',
    SampleDocument: 'legacy trait replaced by SampleDocuments, a different shape',
  },
  'AWS::EMR::Cluster': { VisibleToAllUsers: 'a setting of its own; no other key spells it' },
  'AWS::GameLift::Fleet': {
    DesiredEC2Instances: 'capacity setting of its own; no other key spells it',
    MaxSize: 'capacity setting of its own; no other key spells it',
    MinSize: 'capacity setting of its own; no other key spells it',
  },
  'AWS::Location::GeofenceCollection': {
    PricingPlan: 'retired setting; no other key spells it',
    PricingPlanDataSource: 'retired setting; no other key spells it',
  },
  'AWS::Location::Tracker': {
    PricingPlan: 'retired setting; no other key spells it',
    PricingPlanDataSource: 'retired setting; no other key spells it',
  },
  'AWS::MediaConnect::FlowSource': {
    EntitlementArn: 'a value of its own; no other key spells it',
    SenderControlPort: 'a value of its own; no other key spells it',
    SenderIpAddress: 'a value of its own; no other key spells it',
  },
  'AWS::NetworkFirewall::Firewall': {
    NatGatewayMappings: 'attaches existing NAT gateways; NatGatewayCreateMappings creates new ones',
  },
  'AWS::QuickSight::DataSet': {
    LogicalTableMap: 'replaced by DataPrepConfiguration, a different shape',
    RowLevelPermissionDataSet: 'replaced by a DataPrepConfiguration member, a different shape',
    RowLevelPermissionTagConfiguration: 'replaced by a DataPrepConfiguration member, a different shape',
  },
  'AWS::RDS::DBInstance': { TdeCredentialArn: 'a value of its own; no other key spells it' },
  'AWS::SageMaker::NotebookInstance': { AcceleratorTypes: 'retired setting; no other key spells it' },
  'AWS::WorkSpaces::WorkspacesPool': { Tags: 'deprecated tags; no other key spells them' },
  // Measured (us-east-1, #8696): the read model holds RuleName under its own
  // key; an `add /SamplingRuleUpdate` changing FixedRate left the rule as it
  // was under Cloud Control and CloudFormation alike, and a create from
  // SamplingRuleRecord alone failed.
  'AWS::XRay::SamplingRule': {
    RuleName: 'read back under its own key (measured, #8696)',
    SamplingRuleRecord: 'not applied by the handler; a create from it alone fails (measured, #8696)',
    SamplingRuleUpdate: 'ignored by the handler on both engines (measured, #8696)',
  },
};

const ccRouted = readCcRoutedTypes(ROOT, PROPERTY_COVERAGE_BY_TYPE);
const population: Array<{ type: string; property: string }> = [];
for (const type of ccRouted) {
  const fixed = new Set([
    ...topLevel(createOnly, type),
    ...topLevel(readOnly, type),
    ...snapshotWriteOnlyTopLevelKeys(type),
  ]);
  for (const property of deprecated[type] ?? []) {
    if (!fixed.has(property)) population.push({ type, property });
  }
}

const aliasRows = [...CC_READ_MODEL_ALIASES].flatMap(([type, row]) =>
  Object.entries(row).map(([alias, readBack]) => ({ type, alias, readBack }))
);

describe('deprecated top-level keys read back under another key (go-to-k/cdkd#8696)', () => {
  it('reads a population of the size the capture carries (a floor, so a dead parser fails)', () => {
    expect(Object.keys(deprecated).length).toBeGreaterThanOrEqual(1900);
    expect(population.length).toBeGreaterThanOrEqual(28);
    expect(population).toContainEqual({
      type: 'AWS::AutoScaling::AutoScalingGroup',
      property: 'NotificationConfiguration',
    });
  });

  it('classifies every population key as a measured alias or a verdict, never both', () => {
    const unclassified: string[] = [];
    const both: string[] = [];
    for (const { type, property } of population) {
      const alias = CC_READ_MODEL_ALIASES.get(type)?.[property] !== undefined;
      const verdict = NOT_ALIASES[type]?.[property] !== undefined;
      if (!alias && !verdict) unclassified.push(`${type} ${property}`);
      if (alias && verdict) both.push(`${type} ${property}`);
    }
    expect(unclassified, 'a deprecated key a refresh added: measure it, or give it a verdict').toEqual([]);
    expect(both).toEqual([]);
  });

  it('carries no stale row: every alias and verdict is a population key', () => {
    const keys = new Set(population.map(({ type, property }) => `${type} ${property}`));
    const stale = [
      ...aliasRows.map(({ type, alias }) => `${type} ${alias}`),
      ...Object.entries(NOT_ALIASES).flatMap(([type, row]) => Object.keys(row).map((p) => `${type} ${p}`)),
    ].filter((key) => !keys.has(key));
    expect(stale).toEqual([]);
  });

  it('names a read-back key the schema declares and an update can write', () => {
    for (const { type, alias, readBack } of aliasRows) {
      expect(readBack, type).not.toBe(alias);
      expect(TOP_LEVEL_PROPERTIES.get(type), type).toContain(readBack);
      expect(topLevel(readOnly, type).has(readBack), `${type} ${readBack}`).toBe(false);
      expect(topLevel(createOnly, type).has(readBack), `${type} ${readBack}`).toBe(false);
      expect(snapshotWriteOnlyTopLevelKeys(type).has(readBack), `${type} ${readBack}`).toBe(false);
    }
  });

  it('neither refuses nor warns on any alias removal, proven or not', () => {
    const hit: string[] = [];
    for (const { type, alias } of aliasRows) {
      for (const proof of [[alias], undefined]) {
        const change: ResourceChange = {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: type,
          propertyChanges: [{ path: alias, oldValue: 'v', newValue: undefined, requiresReplacement: false }],
        };
        const warned: string[] = [];
        const refused = findCcWriteOnlyRemovalRefusals({
          changes: new Map([['R', change]]),
          stateResources: {
            R: {
              physicalId: 'p',
              resourceType: type,
              attributes: {},
              dependencies: [],
              provisionedBy: 'cc-api',
              properties: { [alias]: 'v' },
              observedProperties: { Other: 1 },
              ...(proof !== undefined && { ccReadModelOmittedKeys: proof }),
            },
          },
          routesToCloudControl: () => true,
          onUnprovenReadbackOmission: (row) => warned.push(row.property),
        });
        if (refused.length > 0 || warned.length > 0) hit.push(`${type} ${alias} ${JSON.stringify(proof)}`);
      }
    }
    expect(hit).toEqual([]);
  });

  it('re-states the read-back key on every measured transition of every alias', () => {
    for (const { type, alias, readBack } of aliasRows) {
      const readBackPath = `/${readBack}`;
      const removed = [{ op: 'remove' as const, path: `/${alias}` }];
      expect(withCcReadModelAliasOps(type, removed, { [alias]: 'old' }, {}), type).toEqual([
        ...removed,
        { op: 'remove', path: readBackPath },
      ]);
      const changed = [{ op: 'add' as const, path: `/${alias}`, value: 'new' }];
      expect(withCcReadModelAliasOps(type, changed, { [alias]: 'old' }, { [alias]: 'new' }), type).toEqual([
        ...changed,
        { op: 'remove', path: readBackPath },
      ]);
      expect(
        withCcReadModelAliasOps(type, removed, { [alias]: 'old', [readBack]: 'kept' }, { [readBack]: 'kept' }),
        type
      ).toEqual([...removed, { op: 'add', path: readBackPath, value: 'kept' }]);
      // An op on the read-back key alone carries the declared alias with it.
      const onReadBack = [{ op: 'add' as const, path: readBackPath, value: 'list' }];
      expect(
        withCcReadModelAliasOps(type, onReadBack, { [alias]: 'kept' }, { [alias]: 'kept', [readBack]: 'list' }),
        type
      ).toEqual([...onReadBack, { op: 'add', path: `/${alias}`, value: 'kept' }]);
      // A newly declared alias has no old copy under the read-back key.
      expect(withCcReadModelAliasOps(type, changed, {}, { [alias]: 'new' }), type).toBe(changed);
    }
  });
});
