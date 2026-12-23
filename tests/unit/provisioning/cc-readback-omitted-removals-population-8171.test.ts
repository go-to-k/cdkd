/**
 * go-to-k/cdkd#8171: the removal of a top-level property Cloud Control's read
 * model omits is refused by PROVENANCE (the record holds it, the record's last
 * Cloud Control read-back lacks it), over the whole Cloud Control population,
 * not for the measured types alone.
 *
 * The population is derived from committed snapshots, as #8037's: every
 * Cloud Control-routed type (go-to-k/cdkd#8241: tier 2, region-limited types,
 * and SDK-provider types a record can route through Cloud Control, read by
 * `scripts/cc-update-population.ts`) × every top-level property its schema
 * declares (`TOP_LEVEL_PROPERTIES`), minus the top-level create-only and
 * read-only ones. Top level only: the patch writes whole top-level keys
 * (`JsonPatchGenerator.generatePatch` sends a changed key as an `add` of its
 * new value), so a member dropped from a key still declared reaches the
 * handler inside that value; only a top-level `remove` can meet a read model
 * that lacks the key. Each row is driven
 * through the deploy's finder (`findCcWriteOnlyRemovalRefusals`), which the
 * deploy plan check and `cdkd diff`'s preview both call.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  findCcWriteOnlyRemovalRefusals,
  renderCcWriteOnlyRemovalRefusal,
  snapshotWriteOnlyTopLevelKeys,
} from '../../../src/provisioning/cc-write-only-removals.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import {
  TOP_LEVEL_DEFAULTS,
  TOP_LEVEL_PROPERTIES,
} from '../../../src/provisioning/top-level-required.generated.js';
import {
  CC_READBACK_OMITTED_ACCEPTED,
  CC_READBACK_OMITTED_REMOVALS,
  decideCcReadbackOmittedRemoval,
  readModelOmits,
} from '../../../src/provisioning/cc-readback-omitted-removals.js';
import { readModelAliasTarget } from '../../../src/provisioning/cc-read-model-aliases.js';
import { readCcRoutedTypes } from '../../../scripts/cc-update-population.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
type Paths = Record<string, ReadonlyArray<readonly string[]>>;

/** Every Cloud Control-routed type (go-to-k/cdkd#8241): the reader #8244's update table uses. */
const ccRouted = readCcRoutedTypes(ROOT, PROPERTY_COVERAGE_BY_TYPE);
const pathSets = (file: string): Paths => readJson(`tests/fixtures/${file}`)['types'] as Paths;
const createOnly = pathSets('cfn-registry-create-only-paths.json');
const readOnly = pathSets('cfn-registry-read-only-paths.json');
const topLevelOnly = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));

/** Per Cloud Control type, its updatable top-level properties. */
const population: Array<{ type: string; property: string }> = [];
for (const type of ccRouted) {
  const fixed = new Set([...topLevelOnly(createOnly[type]), ...topLevelOnly(readOnly[type])]);
  for (const property of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
    if (!fixed.has(property)) population.push({ type, property });
  }
}

/** Which mechanism owns the row's removal, by the same rules as the module. */
function owner(
  type: string,
  property: string
): 'write-only' | 'alias' | 'ledger' | 'required' | 'accepted' | 'measured' | 'provenance' {
  if (snapshotWriteOnlyTopLevelKeys(type).has(property)) return 'write-only';
  // go-to-k/cdkd#8696: sent through the key its value reads back under.
  if (readModelAliasTarget(type, property) !== undefined) return 'alias';
  if (CC_TOP_LEVEL_REMOVALS.get(type)?.[property] !== undefined) return 'ledger';
  if (topLevelRequiredDecides(type, property)) return 'required';
  if (CC_READBACK_OMITTED_ACCEPTED.get(type)?.[property] !== undefined) return 'accepted';
  // #8874: a measured outcome needs no proof (cc-plan-refusal-lifted-8874.test.ts drives each).
  const cfn = CC_READBACK_OMITTED_REMOVALS.get(type)?.[property]?.cfn;
  if (cfn === 'completes' || cfn === 'fails') return 'measured';
  return 'provenance';
}

/** A recorded value no schema default spells. */
const VALUE = 'cdkd-8171-not-a-default';

function refusals(
  type: string,
  property: string,
  record: Partial<ResourceState> & { properties: Record<string, unknown> }
) {
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    propertyChanges: [
      {
        path: property,
        oldValue: record.properties[property],
        newValue: undefined,
        requiresReplacement: false,
      },
    ],
  };
  const warned: string[] = [];
  const refused = findCcWriteOnlyRemovalRefusals({
    changes: new Map([['R', change]]),
    stateResources: {
      R: { physicalId: 'p', resourceType: type, attributes: {}, dependencies: [], ...record },
    },
    routesToCloudControl: () => true,
    onUnprovenReadbackOmission: (row) => warned.push(row.property),
  });
  return Object.assign(refused, { warned });
}

describe('Cloud Control read-back-omitted removal population (#8171)', () => {
  it('reads a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(ccRouted.length).toBeGreaterThanOrEqual(1800);
    expect(population.length).toBeGreaterThanOrEqual(7800);
    // A type the snapshot does not carry would add no row, silently (#8241).
    expect(ccRouted.filter((type) => !TOP_LEVEL_PROPERTIES.has(type))).toEqual([]);
    // go-to-k/cdkd#8241: an SDK-provider type a record can route through Cloud
    // Control, and a region-limited type the us-east-1 tiers never list.
    expect(population).toContainEqual({ type: 'AWS::S3::Bucket', property: 'LifecycleConfiguration' });
    expect(population).toContainEqual({ type: 'AWS::DeviceFarm::Project', property: 'VpcConfig' });
    const provenance = population.filter(({ type, property }) => owner(type, property) === 'provenance');
    // #8040 transfers rows from provenance to the measured ledger.
    const measured = population.filter(({ type, property }) => owner(type, property) === 'ledger');
    expect(provenance.length + measured.length).toBeGreaterThanOrEqual(5800);
    // The measured MFA site is in it; the provisioned product's Tags removal is
    // applied after the update instead (go-to-k/cdkd#8180).
    expect(owner('AWS::ServiceCatalog::CloudFormationProvisionedProduct', 'Tags')).toBe('accepted');
    expect(owner('AWS::IAM::VirtualMFADevice', 'Tags')).toBe('measured');
  });

  it('refuses every provenance row an own-write read-back proves omitted, warns on an unproven one, and passes a held key', () => {
    const missed: string[] = [];
    const wrong: string[] = [];
    const unwarned: string[] = [];
    for (const { type, property } of population) {
      if (owner(type, property) !== 'provenance') continue;
      const record = { provisionedBy: 'cc-api' as const, properties: { [property]: VALUE } };
      // Proven: cdkd sent the key and the read right after lacked it.
      const proven = refusals(type, property, {
        ...record,
        ccReadModelOmittedKeys: [property],
        observedProperties: { SomethingElse: 1 },
      });
      if (proven.length !== 1 || proven[0]!.readbackOmitted !== true || proven.warned.length > 0) {
        missed.push(`${type}.${property}`);
      }
      // Unproven: no proof names it (no list, or one an update that never sent
      // the key left without it), and only the observed bag lacks it.
      for (const proof of [undefined, [], ['SomethingElse']]) {
        const unproven = refusals(type, property, {
          ...record,
          ...(proof !== undefined && { ccReadModelOmittedKeys: proof }),
          observedProperties: { SomethingElse: 1 },
        });
        if (unproven.length !== 0 || unproven.warned.join() !== property) {
          unwarned.push(`${type}.${property} ${JSON.stringify(proof)}`);
        }
      }
      // Held: the observed bag holds it and no proof names it.
      for (const held of [
        refusals(type, property, { ...record, ccReadModelOmittedKeys: [], observedProperties: { [property]: VALUE } }),
        // A later read holding the key contradicts an older proof (#8171 review).
        refusals(type, property, {
          ...record,
          ccReadModelOmittedKeys: [property],
          observedProperties: { [property]: VALUE },
        }),
        refusals(type, property, { ...record, observedProperties: { [property]: VALUE } }),
      ]) {
        if (held.length !== 0 || held.warned.length !== 0) wrong.push(`${type}.${property}`);
      }
    }
    expect(missed, 'a removal the read model never saw sends nothing: refuse it').toEqual([]);
    expect(unwarned, 'an unproven omission deploys with a warning').toEqual([]);
    expect(wrong, 'a key the read model holds is removed by the plain patch').toEqual([]);
  });

  it('refuses nothing without a Cloud Control read-back to prove the omission', () => {
    const refused: string[] = [];
    for (const { type, property } of population) {
      if (owner(type, property) !== 'provenance') continue;
      const cases: Array<Partial<ResourceState>> = [
        { provisionedBy: 'sdk', observedProperties: {}, ccReadModelOmittedKeys: [property] },
        { provisionedBy: undefined, observedProperties: {}, ccReadModelOmittedKeys: [property] },
        { provisionedBy: 'cc-api' },
      ];
      for (const extra of cases) {
        const hit = refusals(type, property, { ...extra, properties: { [property]: VALUE } });
        if (hit.length > 0 || hit.warned.length > 0) {
          refused.push(`${type}.${property} ${JSON.stringify(extra)}`);
        }
      }
    }
    expect(refused).toEqual([]);
  });

  it('refuses no removal of a value equal to the schema default, spelled as JSON or as text', () => {
    let checked = 0;
    let provenance = 0;
    const refused: string[] = [];
    for (const { type, property } of population) {
      // #8040 moves defaults such as RoleAlias.CredentialDurationSeconds to
      // the ledger. Its early return bypasses the default check in the finder,
      // so exercise that check directly with a non-default control as well.
      const by = owner(type, property);
      if (by !== 'provenance' && by !== 'ledger') continue;
      const defaults = TOP_LEVEL_DEFAULTS.get(type);
      if (defaults === undefined || !Object.hasOwn(defaults, property)) continue;
      const fallback = defaults[property];
      const proof = {
        provisionedBy: 'cc-api' as const,
        observedProperties: {},
        ccReadModelOmittedKeys: [property],
      };
      const control = { ...proof, properties: { [property]: VALUE } };
      expect(readModelOmits(type, property, control), `${type}.${property}`).toBe('proven');
      const spellings = [fallback];
      if (['string', 'number', 'boolean'].includes(typeof fallback)) spellings.push(String(fallback));
      for (const value of spellings) {
        if (value === null || (Array.isArray(value) && value.length === 0)) continue;
        checked++;
        if (by === 'provenance') provenance++;
        const record = { ...proof, properties: { [property]: value } };
        expect(readModelOmits(type, property, record), `${type}.${property}=${JSON.stringify(value)}`).toBe(false);
        const hit = refusals(type, property, record);
        if (hit.length > 0 || hit.warned.length > 0) refused.push(`${type}.${property}=${JSON.stringify(value)}`);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(202);
    // Batch 15 left 38 spellings that still reach the check through the finder.
    expect(provenance).toBeGreaterThanOrEqual(38);
    expect(refused).toEqual([]);
  });

  it('leaves every row another mechanism owns to it: never a read-back-omitted refusal', () => {
    const counts = { 'write-only': 0, alias: 0, ledger: 0, required: 0, accepted: 0 };
    const taken: string[] = [];
    for (const { type, property } of population) {
      const by = owner(type, property);
      if (by === 'provenance' || by === 'measured') continue;
      // A shape-conditioned row owns only its measured shape (cc-removal-guards-defer-8672.test.ts).
      if (CC_TOP_LEVEL_REMOVALS.get(type)?.[property]?.onlyWhileValue !== undefined) continue;
      counts[by]++;
      const hit = refusals(type, property, {
        provisionedBy: 'cc-api',
        properties: { [property]: VALUE },
        observedProperties: {},
        ccReadModelOmittedKeys: [property],
      });
      if (hit.some((refusal) => refusal.readbackOmitted === true) || hit.warned.length > 0) taken.push(`${type}.${property}`);
    }
    expect(taken).toEqual([]);
    expect(counts['write-only']).toBeGreaterThanOrEqual(100);
    expect(counts.ledger).toBeGreaterThanOrEqual(500);
    expect(counts.required).toBeGreaterThanOrEqual(1);
    // #8040 batch 13 measured the #8740 CacheCluster topic, so the ledger owns it now.
    expect(counts.accepted).toBe(4); // three request-only arguments, the #8180-applied SC Tags
    expect(counts.alias).toBe(1); // the ASG's singular NotificationConfiguration (#8696)
  });

  it('never claims a schema write-only key, asked directly (the finder pre-filters them)', () => {
    const claimed = population
      .filter(({ type, property }) => owner(type, property) === 'write-only')
      .filter(
        ({ type, property }) =>
          decideCcReadbackOmittedRemoval(type, property, {
            provisionedBy: 'cc-api',
            properties: { [property]: VALUE },
            observedProperties: {},
            ccReadModelOmittedKeys: [property],
          }).refused
      )
      .map(({ type, property }) => `${type}.${property}`);
    expect(claimed).toEqual([]);
  });

  it('refuses no removal of an empty value a read model may leave out ({}, "", [], null)', () => {
    const refused: string[] = [];
    for (const { type, property } of population) {
      if (owner(type, property) !== 'provenance') continue;
      for (const value of [{}, '', [], null]) {
        const hit = refusals(type, property, {
          provisionedBy: 'cc-api',
          properties: { [property]: value },
          observedProperties: {},
          ccReadModelOmittedKeys: [property],
        });
        if (hit.length > 0 || hit.warned.length > 0) refused.push(`${type}.${property}=${JSON.stringify(value)}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('answers the exported decision on an empty or absent value directly, as the finder does', () => {
    const type = 'AWS::IAM::VirtualMFADevice';
    for (const value of [undefined, null, [], {}, '']) {
      expect(
        decideCcReadbackOmittedRemoval(type, 'Tags', {
          provisionedBy: 'cc-api',
          properties: value === undefined ? {} : { Tags: value },
          observedProperties: {},
          ccReadModelOmittedKeys: ['Tags'],
        }).refused
      ).toBe(false);
    }
    expect(
      decideCcReadbackOmittedRemoval(type, 'Tags', {
        provisionedBy: 'cc-api',
        properties: { Tags: [{ Key: 'k', Value: 'v' }] },
        observedProperties: {},
        ccReadModelOmittedKeys: ['Tags'],
      }).refused
    ).toBe(true);
  });

  it('renders a mixed refusal (write-only + read-back-omitted) with the general header and each row its own cause', () => {
    const changes = new Map<string, ResourceChange>([
      [
        'T',
        {
          logicalId: 'T',
          changeType: 'UPDATE',
          resourceType: 'AWS::Cassandra::Table',
          propertyChanges: [
            { path: 'ReplicaSpecifications', oldValue: [{}], newValue: undefined, requiresReplacement: false },
          ],
        },
      ],
      [
        'M',
        {
          logicalId: 'M',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::VirtualMFADevice',
          propertyChanges: [{ path: 'Tags', oldValue: [{}], newValue: undefined, requiresReplacement: false }],
        },
      ],
    ]);
    const base = { physicalId: 'p', attributes: {}, dependencies: [], provisionedBy: 'cc-api' as const };
    const found = findCcWriteOnlyRemovalRefusals({
      changes,
      stateResources: {
        T: { ...base, resourceType: 'AWS::Cassandra::Table', properties: { ReplicaSpecifications: [{ Region: 'r' }] } },
        M: {
          ...base,
          resourceType: 'AWS::IAM::VirtualMFADevice',
          properties: { Tags: [{ Key: 'k', Value: 'v' }] },
          observedProperties: { Path: '/' },
          ccReadModelOmittedKeys: ['Tags'],
        },
      },
      routesToCloudControl: () => true,
    });
    expect(found.map((r) => [r.logicalId, r.readbackOmitted === true])).toEqual([
      ['T', false],
      ['M', true],
    ]);
    const text = renderCcWriteOnlyRemovalRefusal(found, 'S');
    expect(text).toContain('Refusing to deploy S: 2 Cloud Control property removals cannot be applied.');
    expect(text).toContain('CloudFormation resets each replica region');
    expect(text).toContain('CloudFormation fails every Tags change of a virtual MFA device');
  });

  it('neither refuses nor warns when this deploy routes the update to an SDK provider', () => {
    const hits: string[] = [];
    for (const { type, property } of population) {
      if (owner(type, property) !== 'provenance') continue;
      for (const proof of [[property], undefined]) {
        const warned: string[] = [];
        const refused = findCcWriteOnlyRemovalRefusals({
          changes: new Map([
            [
              'R',
              {
                logicalId: 'R',
                changeType: 'UPDATE',
                resourceType: type,
                propertyChanges: [{ path: property, oldValue: VALUE, newValue: undefined, requiresReplacement: false }],
              },
            ],
          ]),
          stateResources: {
            R: {
              physicalId: 'p',
              resourceType: type,
              attributes: {},
              dependencies: [],
              provisionedBy: 'cc-api',
              properties: { [property]: VALUE },
              observedProperties: {},
              ...(proof !== undefined && { ccReadModelOmittedKeys: proof }),
            },
          },
          routesToCloudControl: () => false,
          onUnprovenReadbackOmission: (row) => warned.push(row.property),
        });
        if (refused.length > 0 || warned.length > 0) hits.push(`${type}.${property}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('neither refuses nor warns on a key outside the type registry schema (CloudFormation ignores it)', () => {
    const hits: string[] = [];
    let checked = 0;
    for (const type of new Set(population.map(({ type }) => type))) {
      const key = 'CdkdUndeclared8171';
      if ((TOP_LEVEL_PROPERTIES.get(type) ?? []).includes(key)) continue;
      checked++;
      const hit = refusals(type, key, {
        provisionedBy: 'cc-api',
        properties: { [key]: VALUE },
        observedProperties: {},
        ccReadModelOmittedKeys: [key],
      });
      if (hit.length > 0 || hit.warned.length > 0) hits.push(type);
    }
    expect(checked).toBeGreaterThanOrEqual(1200);
    expect(hits).toEqual([]);
  });
});
