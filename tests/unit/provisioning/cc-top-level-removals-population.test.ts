/**
 * The population of Cloud Control top-level removals (go-to-k/cdkd#8037):
 * every Cloud Control-routed type's updatable top-level property, each either
 * a measured row of `CC_TOP_LEVEL_REMOVALS` or UNMEASURED.
 *
 * - The population is derived from committed snapshots, never from the
 *   ledger. It includes tier 2, region-limited registry types outside
 *   the us-east-1 tiers and tier 1 with Cloud Control handlers:
 *   an SDK-backed type can route to Cloud Control on an unwired property
 *   or stay there on a record marked `cc-api`. Use every top-level schema
 *   name, including free-form JSON without a scalar leaf. Exclude read-only
 *   and create-only roots and keys owned by the write-only ledger.
 * - Every population row is decided exactly once: a measured row, a removal
 *   the top-level required pre-flight refuses ({@link gateDecided},
 *   go-to-k/cdkd#8100), or a property named in {@link BASELINE_FILE}; every
 *   name there is an unmeasured population row. No measured row duplicates a
 *   gate-decided one. A measurement drops its name; a row the snapshots stop
 *   yielding fails until its name is removed; a row a snapshot refresh adds
 *   fails, naming the exact `<Type>.<Property>` to add, until it is added (or
 *   measured). The
 *   file is sorted and is re-rendered byte for byte, so it stays deterministic.
 * - Every `refuse-cfn-fails` row is refused through the deploy's finder, on
 *   every row, and only on a removal.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
  measuredTable,
  refusesRemoval,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_2 } from '../../../src/provisioning/cc-top-level-removals-batch-2.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_3 } from '../../../src/provisioning/cc-top-level-removals-batch-3.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_4 } from '../../../src/provisioning/cc-top-level-removals-batch-4.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_5 } from '../../../src/provisioning/cc-top-level-removals-batch-5.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_6 } from '../../../src/provisioning/cc-top-level-removals-batch-6.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_7 } from '../../../src/provisioning/cc-top-level-removals-batch-7.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_8 } from '../../../src/provisioning/cc-top-level-removals-batch-8.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_9 } from '../../../src/provisioning/cc-top-level-removals-batch-9.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_10 } from '../../../src/provisioning/cc-top-level-removals-batch-10.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_11 } from '../../../src/provisioning/cc-top-level-removals-batch-11.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_11B } from '../../../src/provisioning/cc-top-level-removals-batch-11b.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_12 } from '../../../src/provisioning/cc-top-level-removals-batch-12.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_13 } from '../../../src/provisioning/cc-top-level-removals-batch-13.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_14 } from '../../../src/provisioning/cc-top-level-removals-batch-14.js';
import { withoutInPlaceTags } from '../../../src/provisioning/in-place-tag-types.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_14B } from '../../../src/provisioning/cc-top-level-removals-batch-14b.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_15 } from '../../../src/provisioning/cc-top-level-removals-batch-15.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_16 } from '../../../src/provisioning/cc-top-level-removals-batch-16.js';
import { removalMeasuredToReplace } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { CFN_VERDICTS } from '../../../scripts/cfn-verdicts.js';
import { ccRoutedTypes } from '../../../scripts/cc-update-population.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';
import {
  TOP_LEVEL_PROPERTIES,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import { validateTopLevelRequiredProperties } from '../../../src/provisioning/provider-registry/validate.js';
import { previewTemplatePreflightRefusals } from '../../../src/cli/commands/diff-recursive/preflight-refusals.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';
import { ccWriteOnlyRemovalLedgerOwns } from '../../../src/provisioning/cc-write-only-removals.js';
import { SDK_PROVIDER_NON_PROVISIONABLE_TYPES } from '../../../src/provisioning/unsupported-types.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');
/** The unmeasured rows by name: `<Type> <Property> <Property> ...` per line. */
const BASELINE_FILE = 'scripts/cc-top-level-removal-unmeasured-baseline.txt';

/** The baseline's fixed header: exactly these leading `#` lines. */
const BASELINE_HEADER = [
  '# Cloud Control top-level removals no one has measured (go-to-k/cdkd#8037), one line per',
  '# resource type: `<Type> <Property> <Property> ...`, types and properties sorted.',
  '# Checked by tests/unit/provisioning/cc-top-level-removals-population.test.ts: every',
  '# population row is a measured row of CC_TOP_LEVEL_REMOVALS',
  '# (src/provisioning/cc-top-level-removals.ts), a removal the top-level required pre-flight',
  '# refuses (#8100), or a property here. A measurement drops its property here; a row the',
  '# snapshots stop yielding is removed; a row a refresh adds is named until it is measured.',
];

/** Parse the baseline into `Type.Property` keys, refusing any shape it would not render. */
function parseBaseline(text: string): { keys: Set<string>; header: string[]; body: string[] } {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const headerLength = lines.findIndex((line) => !line.startsWith('#'));
  const header = lines.slice(0, headerLength === -1 ? lines.length : headerLength);
  const body = lines.slice(header.length);
  const keys = new Set<string>();
  body.forEach((line, i) => {
    const where = `${BASELINE_FILE}:${header.length + i + 1}`;
    const [type, ...props] = line.split(' ');
    if (!/^[A-Za-z0-9]+(?:::[A-Za-z0-9]+)+$/.test(type ?? '') || props.length === 0) {
      throw new Error(`${where} is malformed: ${line}`);
    }
    for (const prop of props) {
      if (!/^[A-Za-z0-9_]+$/.test(prop)) throw new Error(`${where}: bad property ${type}.${prop}`);
      keys.add(`${type}.${prop}`);
    }
  });
  return { keys, header, body };
}

/** Render `Type.Property` keys as baseline body lines: types and properties sorted. */
function renderBaselineBody(keys: Iterable<string>): string[] {
  const byType = new Map<string, string[]>();
  for (const key of [...new Set(keys)].sort()) {
    const dot = key.lastIndexOf('.');
    const type = key.slice(0, dot);
    byType.set(type, [...(byType.get(type) ?? []), key.slice(dot + 1)]);
  }
  return [...byType.keys()].sort().map((type) => `${type} ${byType.get(type)!.sort().join(' ')}`);
}
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;

type Paths = Record<string, ReadonlyArray<readonly string[]>>;

const coverage = readJson('docs/_generated/provider-coverage.json');
const typeNames = (key: string): string[] =>
  (coverage[key] as unknown[]).map((t) => typeof t === 'string' ? t : (t as { type: string }).type);
const tiers = { tier1: typeNames('tier1'), tier2: typeNames('tier2'), tier3: typeNames('tier3') };
// A type kept on its SDK provider although AWS gave it handlers
// (SDK_PROVIDER_NON_PROVISIONABLE_TYPES, e.g. AWS::CloudWatch::AnomalyDetector) never routes
// through Cloud Control either, so no cc-api record of it exists.
const noHandlers = new Set([...typeNames('tier1NonProvisionable'), ...SDK_PROVIDER_NON_PROVISIONABLE_TYPES]);
// Keep the full handler-backed SDK audit, including existing cc-api records.
// ccRouteUnavailable for unrecognized keys does not decide all routing paths.
const tier1WithHandlers = tiers.tier1.filter((type) => !noHandlers.has(type));
const ccOnly = new Set(ccRoutedTypes(tiers, [...TOP_LEVEL_PROPERTIES.keys()], []));
const ccTypes = [...ccOnly, ...tier1WithHandlers];
const pathSets = (file: string): Paths => readJson(`tests/fixtures/${file}`)['types'] as Paths;
const createOnly = pathSets('cfn-registry-create-only-paths.json');
const readOnly = pathSets('cfn-registry-read-only-paths.json');
const secret = readJson('tests/fixtures/cfn-registry-secret-paths.json')['types'] as Record<
  string,
  { writeOnly?: ReadonlyArray<readonly string[]> }
>;

const topLevelOnly = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));

const replacementRules = new ReplacementRulesRegistry();
/**
 * Whether every removal of `key` is planned as a replacement: a measured
 * removal row (`removal-arm.ts`) that no conditional predicate decides.
 */
function alwaysReplacedOnRemoval(type: string, key: string): boolean {
  // The diff consults the removal arm for every key but one a conditional
  // predicate decides (`analyzer/diff-calculator/compare.ts`, #8709).
  const rule = replacementRules.rules.get(type);
  return removalMeasuredToReplace(type, [key]) && rule?.conditionalReplacements?.has(key) !== true;
}

/** Per Cloud Control type, its updatable top-level properties. */
const population = new Map<string, Set<string>>();
for (const type of ccTypes) {
  const keys = TOP_LEVEL_PROPERTIES.get(type) ?? [];
  const fixed = new Set([
    ...topLevelOnly(withoutInPlaceTags(type, createOnly[type] ?? [])),
    ...topLevelOnly(readOnly[type]),
  ]);
  // A write-only key the #8081 ledger owns is decided there, never here.
  // A removal measured to replace never sends an update patch, on any route
  // (#8040 batch 10). A conditional predicate keeps some removals in place,
  // so those keys stay in the audit.
  const updatable = new Set(
    keys.filter((k) => !fixed.has(k) && !ccWriteOnlyRemovalLedgerOwns(type, k) &&
      !alwaysReplacedOnRemoval(type, k))
  );
  if (updatable.size > 0) population.set(type, updatable);
}

/**
 * The properties of `type` whose removal the top-level required pre-flight
 * refuses (go-to-k/cdkd#8082): the deploy refuses it before this table is
 * read, so such a removal is decided there, never by a row (go-to-k/cdkd#8100).
 * Read through the pre-flight's own finder, so a generated name or an
 * unchecked type stays out.
 */
function gateDecided(type: string): ReadonlySet<string> {
  return new Set(findTopLevelRequiredViolation(type, {}, undefined)?.missing ?? []);
}

const rows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
  Object.entries(props).map(([property, measurement]) => ({ type, property, measurement }))
);

describe('Cloud Control top-level removal population (#8037)', () => {
  it('reads a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(tiers.tier2.length).toBeGreaterThanOrEqual(1500);
    expect(population.size).toBeGreaterThanOrEqual(1200);
    const total = [...population.values()].reduce((n, s) => n + s.size, 0);
    expect(total).toBeGreaterThanOrEqual(5000);
    // The #8037 row is in it: an array property with no single-scalar root.
    expect(population.get('AWS::VpcLattice::ServiceNetworkVpcAssociation')).toContain(
      'SecurityGroupIds'
    );
  });

  it('covers free-form documents, region-limited types and SDK types with handlers (#8040)', () => {
    expect(ccTypes.filter((type) => !TOP_LEVEL_PROPERTIES.has(type))).toEqual([]);
    expect(population.get('AWS::IoT::Policy')).toContain('PolicyDocument');
    expect(population.get('AWS::Cognito::ManagedLoginBranding')).toContain('Settings');
    expect(tier1WithHandlers.length).toBeGreaterThanOrEqual(130);
    expect(population.get('AWS::Lambda::Function')).toContain('MemorySize');
    expect(population.get('AWS::SSM::Document')).toContain('Content');
    expect(population.get('AWS::DeviceFarm::Project')).toContain('DefaultJobTimeoutMinutes');
    expect(population.get('AWS::EC2::NetworkInterface')).not.toContain('ConnectionTrackingSpecification');
    expect(population.get('AWS::SageMaker::ModelPackage')).not.toContain('SourceUri');
    expect(population.get('AWS::SageMaker::ModelPackage')).not.toContain('ModelCard');
    expect(noHandlers.size).toBeGreaterThan(0);
    expect([...noHandlers].filter((type) => population.has(type))).toEqual([]);
  });

  it('names only real top-level properties of the type as a row condition (#8040)', () => {
    // Every schema key a template can declare: a free-form JSON one such as
    // Cognito ManagedLoginBranding `Settings` (#8040 batch 3) included, a
    // read-only one never (a condition on it would never, or always, hold).
    const known = (type: string): Set<string> => {
      const declarable = new Set(TOP_LEVEL_PROPERTIES.get(type));
      for (const key of topLevelOnly(readOnly[type])) declarable.delete(key);
      return declarable;
    };
    const conditioned = rows.filter(
      ({ property, measurement }) =>
        measurement.onlyWhileDeclared !== undefined ||
        measurement.onlyWhileUndeclared !== undefined ||
        measurement.onlyWhileMemberDeclared !== undefined ||
        measurement.onlyWhileSiblingValue !== undefined ||
        measurement.unlessSiblingChanges !== undefined ||
        (measurement.onlyWhileRecordedMember !== undefined &&
          measurement.onlyWhileRecordedMember.property !== property) ||
        measurement.onlyWhileSetUnchanged !== undefined
    );
    // Batch 1's four sibling-conditioned rows, the Lattice row (#8037),
    // batch 2's and batch 3's (#8040): a floor, so a batch whose conditions
    // all vanish fails.
    expect(conditioned.length).toBeGreaterThanOrEqual(43);
    const unknown = conditioned.flatMap(({ type, property, measurement }) =>
      [...(measurement.onlyWhileDeclared ?? []), ...(measurement.onlyWhileUndeclared ?? []),
        ...(measurement.onlyWhileSetUnchanged ? [measurement.onlyWhileSetUnchanged] : []),
        ...(measurement.onlyWhileMemberDeclared ? [measurement.onlyWhileMemberDeclared.property] : []),
        ...(measurement.onlyWhileSiblingValue ? [measurement.onlyWhileSiblingValue.property] : []),
        ...(measurement.unlessSiblingChanges ?? []),
        ...(measurement.liftNeedsUnchanged ? [measurement.liftNeedsUnchanged] : []),
        ...(measurement.onlyWhileRecordedMember && measurement.onlyWhileRecordedMember.property !== property
          ? [measurement.onlyWhileRecordedMember.property] : [])]
        .filter((sibling) => sibling === property || !known(type).has(sibling))
        .map((sibling) => `${type} ${property}: ${sibling}`)
    );
    expect(unknown, 'a condition naming no property of the type never holds').toEqual([]);
    for (const { measurement } of conditioned) {
      if (measurement.verdict === 'kept-cfn-parity') {
        expect(measurement.onlyWhileUndeclared?.length).toBeGreaterThan(0);
        expect(measurement.omitRemoval).toBeTruthy();
        expect(measurement.onlyWhileDeclared).toBeUndefined();
      } else {
        expect(measurement.verdict).toBe('refuse-cfn-fails');
      }
    }
  });

  it('decides each (type, property) in exactly one ledger (#8081)', () => {
    // A write-only key is #8040's only when measured kept or refused here; a
    // `reset` row would rest on a \`remove\` cdkd never sends for it.
    const both = rows
      .filter(({ type, property }) => ccWriteOnlyRemovalLedgerOwns(type, property))
      .map(({ type, property, measurement }) => `${type} ${property} ${measurement.verdict}`);
    expect(both).toEqual([]);
    const writeOnlyHere = rows.filter(
      ({ type, property }) =>
        (secret[type]?.writeOnly ?? []).some((path) => path[0] === property)
    );
    expect(writeOnlyHere.length).toBeGreaterThanOrEqual(17);
  });

  // The Cloud Control update alone reads an omission (`ccKeptRemovalKeysToOmit`),
  // so on an SDK-backed type it is route-specific by construction. Each was
  // re-deployed with the omission (#8040 batch 10), or measured failing
  // through Cloud Control where CloudFormation kept the value (batch 11, #8718),
  // or refused by cdkd's read-back guard where CloudFormation changed nothing.
  const SDK_OMISSIONS = new Map<string, readonly string[] | undefined>([
    ['AWS::AppSync::GraphQLApi.MergedApiExecutionRoleArn', undefined],
    ['AWS::Cognito::UserPool.WebAuthnRelyingPartyID', ['EnabledMfas', 'WebAuthnFactorConfiguration', 'WebAuthnUserVerification']],
    ['AWS::DLM::LifecyclePolicy.PolicyDetails', undefined],
    ['AWS::EC2::VPCEndpoint.DnsOptions', undefined],
    ['AWS::RDS::DBCluster.MasterUserSecret', undefined],
    ['AWS::RDS::DBCluster.StorageType', ['AllocatedStorage', 'Iops']],
    ['AWS::RDS::DBInstance.DBClusterSnapshotIdentifier', undefined],
    ['AWS::RDS::DBInstance.MasterUserSecret', undefined],
    ['AWS::S3::Bucket.ObjectLockEnabled', undefined],
    ['AWS::SSM::Document.VersionName', undefined],
  ]);

  it('limits SDK-backed types to observations, route-specific refusals and the measured omissions (#8040)', () => {
    const shared = rows.filter(({ type }) => !ccOnly.has(type));
    expect(shared.length).toBeGreaterThanOrEqual(15);
    for (const { type, property, measurement } of shared) {
      const label = `${type}.${property}`;
      expect(tier1WithHandlers, label).toContain(type);
      if (refusesRemoval(measurement)) {
        expect(measurement.onlyViaCloudControl, label).toBe(true);
      } else if (label === 'AWS::Cognito::UserPool.WebAuthnUserVerification') {
        expect(measurement.verdict).toBe('kept-cfn-parity');
        expect(measurement.omitRemoval).toBeTruthy();
        expect(measurement.onlyWhileUndeclared).toEqual([
          'EnabledMfas', 'WebAuthnRelyingPartyID', 'WebAuthnFactorConfiguration',
        ]);
        expect(Object.keys(measurement).sort()).toEqual(['evidence', 'measuredOn', 'omitRemoval', 'onlyWhileUndeclared', 'verdict']);
      } else if (SDK_OMISSIONS.has(label)) {
        expect(measurement.verdict, label).toBe('kept-cfn-parity');
        expect(measurement.omitRemoval, label).toBeTruthy();
        expect(measurement.onlyWhileUndeclared, label).toEqual(SDK_OMISSIONS.get(label));
      } else {
        // A read-back group only shapes the Cloud Control patch (#8643).
        const { removeReadBack, onlyWhileValue, ...rest } = measurement;
        if (removeReadBack !== undefined) expect(measurement.verdict, label).toBe('reset');
        // A shape-conditioned completing row (#8672) is a reset only.
        if (onlyWhileValue !== undefined) expect(measurement.verdict, label).toBe('reset');
        expect(Object.keys(rest).sort(), label).toEqual(['evidence', 'measuredOn', 'verdict']);
      }
      expect(secret[type]?.writeOnly?.some(([key]) => key === property), label).not.toBe(true);
    }
  });

  it('holds every measured row inside the population', () => {
    const outside = rows
      .filter(({ type, property }) => population.get(type)?.has(property) !== true)
      .map(({ type, property }) => `${type} ${property}`);
    expect(
      outside,
      'a measured row must be a Cloud Control-routed type and an updatable top-level property'
    ).toEqual([]);
  });

  it('names every unmeasured row in the baseline, and nothing else', () => {
    const measured = new Set(rows.map(({ type, property }) => `${type}.${property}`));
    const unmeasured = new Set<string>();
    for (const [type, props] of population) {
      const decided = gateDecided(type);
      for (const property of props) {
        if (measured.has(`${type}.${property}`) || decided.has(property)) continue;
        unmeasured.add(`${type}.${property}`);
      }
    }
    const { keys } = parseBaseline(readFileSync(join(ROOT, BASELINE_FILE), 'utf8'));
    const missing = [...unmeasured].filter((key) => !keys.has(key)).sort();
    const stale = [...keys].filter((key) => !unmeasured.has(key)).sort();
    expect(
      missing,
      `Unmeasured Cloud Control removals the baseline does not name. Measure each and add a row to ` +
        `CC_TOP_LEVEL_REMOVALS (src/provisioning/cc-top-level-removals.ts), or add it by name to ` +
        `${BASELINE_FILE} (on its type's line):`
    ).toEqual([]);
    expect(
      stale,
      `${BASELINE_FILE} names rows that are measured or that the snapshots no longer yield; ` +
        `remove them:`
    ).toEqual([]);
  });

  it('lists no row the top-level required pre-flight already refuses (#8100)', () => {
    const duplicates = rows
      .filter(({ type, property }) => gateDecided(type).has(property))
      .map(({ type, property }) => `${type} ${property}`);
    expect(
      duplicates,
      'the top-level required pre-flight (src/provisioning/top-level-required.ts) refuses these ' +
        'removals before CC_TOP_LEVEL_REMOVALS is read; drop the row'
    ).toEqual([]);
  });

  it('decides each gate-decided removal in exactly one place: the pre-flight, never a ledger (#8100)', () => {
    // Over every registry type, write-only keys included (the population above
    // leaves the write-only ledger's rows out).
    const wrong: string[] = [];
    let seen = 0;
    for (const type of ccTypes) {
      for (const property of gateDecided(type)) {
        seen++;
        if (!topLevelRequiredDecides(type, property)) wrong.push(`${type} ${property}: predicate`);
        if (CC_TOP_LEVEL_REMOVALS.get(type)?.[property] !== undefined) {
          wrong.push(`${type} ${property}: #8040 row`);
        }
        if (ccWriteOnlyRemovalLedgerOwns(type, property)) wrong.push(`${type} ${property}: #8081`);
      }
    }
    // 3,277 on 2026-12-12 (a literal, not read from the gate).
    expect(seen).toBeGreaterThanOrEqual(3277);
    expect(wrong).toEqual([]);
  });

  it('refuses every gate-decided population row through the deploy pre-flight and the diff preview (#8100)', async () => {
    const previewRegistry = new ProviderRegistry();
    registerAllProviders(previewRegistry, providerClasses);
    const decided = [...population].flatMap(([type, props]) =>
      [...props].filter((p) => gateDecided(type).has(p)).map((property) => ({ type, property }))
    );
    // A literal floor, not read from the gate: #8100 folded 92 ledger rows
    // into this set, and the Cloud Control population held 1,261 such
    // removals on 2026-12-12.
    expect(decided.length).toBeGreaterThanOrEqual(1261);
    const wrong: string[] = [];
    for (const { type, property } of decided) {
      // Every other required property declared, this one removed.
      const others = Object.fromEntries(
        [...gateDecided(type)].filter((p) => p !== property).map((p) => [p, 'x'])
      );
      let message = '';
      try {
        validateTopLevelRequiredProperties([{ logicalId: 'R', resourceType: type, properties: others }]);
      } catch (error) {
        message = (error as Error).message;
      }
      if (!message.includes(`R (${type}): missing required property ${property}`)) {
        wrong.push(`${type} ${property}: deploy`);
      }
      // `cdkd diff` previews the same removal as a blocking reason, through
      // the deploy's own pre-flight list (go-to-k/cdkd#8796).
      const previewed = await previewTemplatePreflightRefusals(
        { Resources: { R: { Type: type, Properties: others } } },
        {},
        previewRegistry,
        undefined,
        (text) => text
      );
      if (
        !previewed.blocking.some((reason) =>
          reason.includes(`R (${type}): missing required property ${property}`)
        )
      ) {
        wrong.push(`${type} ${property}: diff preview`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('flags schemaRequired on exactly the kept-cfn-parity rows of a schema-required property, each omitted from the patch (#8169)', () => {
    // Cloud Control's model validation rejects a `remove` of a schema-required
    // key, so a KEPT row on one is only reachable when the update leaves the
    // key out of its patch (`omitRemoval`), and a RESET row on one cannot
    // exist: a measured reset would contradict the rejection.
    const omitted: string[] = [];
    for (const { type, property, measurement } of rows) {
      const label = `${type} ${property}`;
      const required = TOP_LEVEL_REQUIRED.get(type)?.includes(property) === true;
      if (measurement.omitRemoval !== undefined) omitted.push(label);
      if (measurement.verdict === 'kept-cfn-parity') {
        expect(measurement.schemaRequired === true, label).toBe(required);
        if (required) expect(measurement.omitRemoval, label).toBeTruthy();
      } else {
        expect(measurement.schemaRequired, label).toBeUndefined();
        expect(measurement.omitRemoval, label).toBeUndefined();
        expect(measurement.verdict === 'reset' && required, label).toBe(false);
      }
      if (measurement.refusedWhenEmptied === true) {
        expect(['refuse-cfn-fails', 'refuse-cc-cannot'], label).toContain(measurement.verdict);
      }
    }
    expect(omitted).toEqual(
      expect.arrayContaining([
        'AWS::SSM::Association Name',
        'AWS::CustomerProfiles::SegmentDefinition Description',
        'AWS::CustomerProfiles::SegmentDefinition SegmentSort',
        'AWS::EKS::Cluster KubernetesNetworkConfig',
        'AWS::EKS::Nodegroup ReleaseVersion',
        'AWS::EKS::Nodegroup ScalingConfig',
        'AWS::EKS::Nodegroup UpdateConfig',
        'AWS::EKS::Nodegroup WarmPoolConfig',
      ])
    );
  });

  it('keeps the baseline sorted and rendered byte for byte', () => {
    const text = readFileSync(join(ROOT, BASELINE_FILE), 'utf8');
    const { keys, header, body } = parseBaseline(text);
    expect(header).toEqual(BASELINE_HEADER);
    // Each measurement moves one key out of the baseline and into the ledger.
    expect(keys.size + rows.length).toBeGreaterThanOrEqual(5900);
    expect(body).toEqual(renderBaselineBody(keys));
    expect(text.endsWith('\n')).toBe(true);
  });

  it('dates each row and gives a refused row its cause and next step', () => {
    for (const { type, property, measurement } of rows) {
      const label = `${type} ${property}`;
      expect(measurement.measuredOn, label).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(measurement.evidence, label).toMatch(/^#\d+$/);
      if (measurement.verdict === 'refuse-cfn-fails' || measurement.verdict === 'refuse-cc-cannot') {
        expect(measurement.cause, label).toBeTruthy();
        expect(measurement.nextStep, label).toBeTruthy();
      }
    }
  });

  const batches = [
    { number: 2, entries: CC_TOP_LEVEL_REMOVALS_BATCH_2, minTypes: 70, minRefused: 20 },
    { number: 3, entries: CC_TOP_LEVEL_REMOVALS_BATCH_3, minTypes: 100, minRefused: 40 },
    { number: 4, entries: CC_TOP_LEVEL_REMOVALS_BATCH_4, minTypes: 10, minRefused: 4 },
    { number: 5, entries: CC_TOP_LEVEL_REMOVALS_BATCH_5, minTypes: 23, minRefused: 4 },
    { number: 6, entries: CC_TOP_LEVEL_REMOVALS_BATCH_6, minTypes: 18, minRefused: 6 },
    { number: 7, entries: CC_TOP_LEVEL_REMOVALS_BATCH_7, minTypes: 65, minRefused: 4 },
    { number: 8, entries: CC_TOP_LEVEL_REMOVALS_BATCH_8, minTypes: 67, minRefused: 10 },
    { number: 9, entries: CC_TOP_LEVEL_REMOVALS_BATCH_9, minTypes: 44, minRefused: 3 },
    { number: 10, entries: CC_TOP_LEVEL_REMOVALS_BATCH_10, minTypes: 43, minRefused: 15 },
    { number: '11', entries: CC_TOP_LEVEL_REMOVALS_BATCH_11, minTypes: 52, minRefused: 16 },
    { number: '11b', entries: CC_TOP_LEVEL_REMOVALS_BATCH_11B, minTypes: 45, minRefused: 36 },
    { number: 12, entries: CC_TOP_LEVEL_REMOVALS_BATCH_12, minTypes: 63, minRefused: 11 },
    { number: 13, entries: CC_TOP_LEVEL_REMOVALS_BATCH_13, minTypes: 120, minRefused: 35 },
    { number: '14', entries: CC_TOP_LEVEL_REMOVALS_BATCH_14, minTypes: 115, minRefused: 15 },
    { number: '14b', entries: CC_TOP_LEVEL_REMOVALS_BATCH_14B, minTypes: 100, minRefused: 5 },
    { number: 15, entries: CC_TOP_LEVEL_REMOVALS_BATCH_15, minTypes: 1, minRefused: 1 },
    { number: 16, entries: CC_TOP_LEVEL_REMOVALS_BATCH_16, minTypes: 30, minRefused: 20 },
  ];
  const laterBatches = batches.flatMap(({ entries }) => entries);

  it('dates the first cfn-verdicts row by its oldest refused measurement', () => {
    const laterTypes = new Set(laterBatches.map(([type]) => type));
    const refused = rows.filter(
      (r) => r.measurement.verdict === 'refuse-cfn-fails' && !laterTypes.has(r.type)
    );
    const oldest = refused.map((r) => r.measurement.measuredOn).sort()[0];
    const row = CFN_VERDICTS.find((v) => v.id === 'cc-top-level-removal-refusals');
    expect(row?.file).toBe('src/provisioning/cc-top-level-removals.ts');
    expect(row?.measuredOn).toBe(oldest);
  });

  it.each(batches)('dates batch $number by its oldest refused measurement', ({ number, entries, minTypes, minRefused }) => {
    expect(entries.length).toBeGreaterThanOrEqual(minTypes);
    const refused = entries.flatMap(([, props]) =>
      Object.values(props).filter((m) => m.verdict === 'refuse-cfn-fails')
    );
    expect(refused.length).toBeGreaterThanOrEqual(minRefused);
    const oldest = refused.map((m) => m.measuredOn).sort()[0];
    const row = CFN_VERDICTS.find((v) => v.id === `cc-top-level-removal-refusals-batch-${number}`);
    if (minRefused === 0) {
      expect(refused).toHaveLength(0);
      expect(row).toBeUndefined();
      return;
    }
    expect(row?.file).toBe(`src/provisioning/cc-top-level-removals-batch-${number}.ts`);
    expect(row?.measuredOn).toBe(oldest);
  });

  it('serves every later batch from the merged table (#8040)', () => {
    for (const [type, props] of laterBatches) {
      expect(CC_TOP_LEVEL_REMOVALS.get(type), type).toBe(props);
    }
  });
});

describe('measuredTable (#8040)', () => {
  const reset = { verdict: 'reset', measuredOn: '2026-12-11', evidence: '#8040' } as const;

  it('merges batches that measure disjoint types', () => {
    const table = measuredTable([['AWS::A::A', { P: reset }]], [['AWS::B::B', { Q: reset }]]);
    expect([...table.keys()]).toEqual(['AWS::A::A', 'AWS::B::B']);
  });

  it('throws on a type two batches both list, rather than letting one replace the other', () => {
    expect(() =>
      measuredTable([['AWS::A::A', { P: reset }]], [['AWS::A::A', { Q: reset }]])
    ).toThrow(/AWS::A::A is listed in two batches/);
  });
});

describe('every refusal row is refused, and only on a removal (#8037, #8169)', () => {
  const refusedRows = rows.filter((r) => refusesRemoval(r.measurement));

  // A row refused only beside a declared sibling (or a sibling's member,
  // #8673) is judged with that sibling recorded.
  const siblingsOf = (type: string, property: string): Record<string, unknown> => {
    const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
    const nested = row?.onlyWhileMemberDeclared;
    const byValue = row?.onlyWhileSiblingValue;
    return {
      ...Object.fromEntries((row?.onlyWhileDeclared ?? []).map((s) => [s, 's'])),
      ...(nested ? { [nested.property]: { [nested.member]: 's' } } : {}),
      ...(byValue ? { [byValue.property]: byValue.values[0] } : {}),
    };
  };

  const record = (type: string, property: string, value: unknown): Record<string, ResourceState> => ({
    R: {
      physicalId: 'p',
      resourceType: type,
      properties: { Kept: 'k', ...siblingsOf(type, property), [property]: value },
      attributes: {},
      dependencies: [],
    } as ResourceState,
  });

  const change = (
    type: string,
    property: string,
    newValue: unknown,
    extra: Partial<ResourceChange> = {}
  ): ReadonlyMap<string, ResourceChange> =>
    new Map([
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: type,
          propertyChanges: [{ path: property, oldValue: ['x'], newValue, requiresReplacement: false }],
          ...extra,
        },
      ],
    ]);

  it('has at least the #8037 row', () => {
    expect(refusedRows.length).toBeGreaterThanOrEqual(1);
  });

  // Keep the controls independent of the ledger: losing a condition must not
  // also remove the test case that would have caught the broader refusal.
  it('allows each archive removal beside either remaining setting on Cloud Control (#8040)', () => {
    const type = 'AWS::Events::Archive';
    const settings = { Description: 'before', EventPattern: '{"source":["example"]}', RetentionDays: 3 };
    for (const [property, value] of Object.entries(settings)) {
      const find = (remaining: Record<string, unknown>) => findCcTopLevelRemovalRefusals({
        stateResources: { R: { ...record(type, property, value)['R']!, properties: {
          SourceArn: 'arn:aws:events:us-east-1:<ACCOUNT_ID>:event-bus/bus', [property]: value, ...remaining,
        } } },
        changes: change(type, property, undefined),
        routesToCloudControl: () => true,
      });
      expect(find({}).map(r => r.property)).toEqual([property]);
      for (const [key, other] of Object.entries(settings)) {
        if (key !== property) expect(find({ [key]: other })).toEqual([]);
      }
    }
  });

  it('distinguishes transit gateway modify options from tags and unchanged CIDRs (#8040)', () => {
    const type = 'AWS::EC2::TransitGateway';
    const property = 'DefaultRouteTableAssociation';
    const find = (remaining: Record<string, unknown>) => findCcTopLevelRemovalRefusals({
      stateResources: { R: { ...record(type, property, 'disable')['R']!, properties: {
        [property]: 'disable', ...remaining,
      } } },
      changes: change(type, property, undefined),
      routesToCloudControl: () => true,
    });
    for (const other of [{}, { Tags: [{ Key: 'k', Value: 'v' }] }, { TransitGatewayCidrBlocks: ['10.0.0.0/24'] }]) {
      expect(find(other).map(r => r.property)).toEqual([property]);
    }
    for (const [key, value] of Object.entries({
      Description: '', DnsSupport: 'enable', VpnEcmpSupport: 'enable', EncryptionSupport: 'disable',
      SecurityGroupReferencingSupport: 'disable', AutoAcceptSharedAttachments: 'disable',
      DefaultRouteTablePropagation: 'enable',
    })) {
      expect(find({ [key]: value })).toEqual([]);
    }
  });

  it('accepts a transit gateway removal alongside a real CIDR change (#8040)', () => {
    const type = 'AWS::EC2::TransitGateway';
    const property = 'DefaultRouteTableAssociation';
    const key = 'TransitGatewayCidrBlocks';
    const a = '10.29.0.0/24';
    const b = '10.30.0.0/24';
    const find = (oldValue: unknown, newValue: unknown) => findCcTopLevelRemovalRefusals({
      stateResources: { R: { ...record(type, property, 'disable')['R']!, properties: {
        [property]: 'disable', [key]: oldValue,
      } } },
      changes: change(type, property, undefined, { propertyChanges: [
        { path: property, oldValue: 'disable', newValue: undefined, requiresReplacement: false },
        { path: key, oldValue, newValue, requiresReplacement: false },
      ] }),
      routesToCloudControl: () => true,
    });
    expect(find(undefined, [a])).toEqual([]);
    expect(find([a], undefined)).toEqual([]);
    expect(find([a], [b])).toEqual([]);
    expect(find([a], [a, b])).toEqual([]);
    expect(find([a], { Ref: 'NextCidrs' })).toEqual([]);
    expect(find({ Ref: 'PreviousCidrs' }, [a])).toEqual([]);
    expect(find([a, b], [b, a])).toHaveLength(1);
    expect(find([], undefined)).toHaveLength(1);
  });

  it('allows removing the only tag from a room with no settings (#8040)', () => {
    const type = 'AWS::IVSChat::Room';
    expect(findCcTopLevelRemovalRefusals({
      stateResources: record(type, 'Tags', [{ Key: 'k', Value: 'v' }]),
      changes: change(type, 'Tags', undefined),
    })).toEqual([]);
  });

  it('requires a room setting after the update, even when tags remain (#8040)', () => {
    const type = 'AWS::IVSChat::Room';
    const settings = { Name: 'room', MaximumMessageLength: 320 };
    const before = { ...settings, Tags: [{ Key: 'k', Value: 'v' }] };
    const removals = Object.entries(settings).map(([path, oldValue]) => ({
      path, oldValue, newValue: undefined, requiresReplacement: false,
    }));
    const find = (propertyChanges: PropertyChange[]) => findCcTopLevelRemovalRefusals({
      stateResources: { R: { ...record(type, 'Name', 'room')['R']!, properties: before } },
      changes: change(type, 'Name', undefined, { propertyChanges }),
    });
    expect(find(removals).map(r => r.property)).toEqual(['Name', 'MaximumMessageLength']);
    for (const [path, newValue] of Object.entries({
      MaximumMessageRatePerSecond: 7,
      LoggingConfigurationIdentifiers: [],
      MessageReviewHandler: { FallbackResult: 'DENY' },
    })) {
      expect(find([...removals, {
        path, oldValue: undefined, newValue, requiresReplacement: false,
      }])).toEqual([]);
    }
  });

  it('refuses each row on a removal, and not on a change, an empty record, a replacement or a recreate target', () => {
    const wrong: string[] = [];
    for (const { type, property } of refusedRows) {
      const byValue = CC_TOP_LEVEL_REMOVALS.get(type)![property]!.onlyWhileRecordedMember;
      const held = byValue ? { [byValue.member]: byValue.value } : ['x'];
      const find = (
        changes: ReadonlyMap<string, ResourceChange>,
        recorded: { value: unknown } = { value: held },
        recreate?: ReadonlySet<string>
      ) =>
        findCcTopLevelRemovalRefusals({
          changes,
          stateResources: record(type, property, recorded.value),
          routesToCloudControl: () => true,
          recreateTargetIds: recreate,
        });
      const removal = find(change(type, property, undefined));
      expect(find(change(type, property, null)), `${type} ${property}: null override`).toEqual(removal);
      if (removal.length !== 1 || removal[0]!.property !== property) {
        wrong.push(`${type} ${property}: removal not refused`);
      }
      // A sibling-conditioned row is not refused once its condition fails.
      const measurement = CC_TOP_LEVEL_REMOVALS.get(type)![property]!;
      if (measurement.onlyViaCloudControl) {
        const sdk = findCcTopLevelRemovalRefusals({
          changes: change(type, property, undefined),
          stateResources: record(type, property, held),
          routesToCloudControl: () => false,
        });
        if (sdk.length) wrong.push(`${type} ${property}: refused on SDK route`);
      }
      for (const sibling of measurement.onlyWhileDeclared ?? []) {
        const gone = findCcTopLevelRemovalRefusals({
          routesToCloudControl: () => true,
          changes: change(type, property, undefined, {
            propertyChanges: [
              { path: property, oldValue: ['x'], newValue: undefined, requiresReplacement: false },
              ...(measurement.onlyWhileDeclared ?? []).map((s) => ({
                path: s,
                oldValue: 's',
                newValue: undefined,
                requiresReplacement: false,
              })),
            ],
          }),
          stateResources: record(type, property, ['x']),
        });
        // Removing the sibling may be refused on its own row (AppSync Runtime).
        if (gone.some((r) => r.property === property)) {
          wrong.push(`${type} ${property}: refused without ${sibling}`);
        }
      }
      for (const sibling of measurement.onlyWhileUndeclared ?? []) {
        const beside = findCcTopLevelRemovalRefusals({
          routesToCloudControl: () => true,
          changes: change(type, property, undefined),
          stateResources: {
            R: { ...record(type, property, ['x'])['R']!, properties: { [property]: held, [sibling]: true } },
          },
        });
        if (beside.length !== 0) wrong.push(`${type} ${property}: refused beside ${sibling}`);
      }
      if (find(change(type, property, ['y'])).length !== 0) wrong.push(`${type} ${property}: change refused`);
      for (const empty of [[], null, undefined]) {
        if (find(change(type, property, undefined), { value: empty }).length !== 0) {
          wrong.push(`${type} ${property}: empty record ${JSON.stringify(empty)} refused`);
        }
      }
      const replaced = change(type, property, undefined, {
        propertyChanges: [
          { path: property, oldValue: ['x'], newValue: undefined, requiresReplacement: false },
          { path: 'Other', oldValue: 'a', newValue: 'b', requiresReplacement: true },
        ],
      });
      if (find(replaced).length !== 0) wrong.push(`${type} ${property}: replacement refused`);
      if (find(change(type, property, undefined), { value: held }, new Set(['R'])).length !== 0) {
        wrong.push(`${type} ${property}: recreate target refused`);
      }
      if (find(change(type, property, undefined, { changeType: 'CREATE' })).length !== 0) {
        wrong.push(`${type} ${property}: CREATE refused`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('never refuses a type with no row, nor a record of another type', () => {
    const removal = (type: string, recordType: string) =>
      findCcTopLevelRemovalRefusals({
        changes: change(type, 'SecurityGroupIds', undefined),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: recordType,
            properties: { SecurityGroupIds: ['x'] },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      });
    expect(removal('AWS::EC2::Instance', 'AWS::EC2::Instance')).toEqual([]);
    expect(
      removal('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'AWS::EC2::Instance')
    ).toEqual([]);
    expect(
      removal('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'AWS::VpcLattice::ServiceNetworkVpcAssociation')
    ).toHaveLength(1);
  });

  it('refuses under a replacement CEILING, which may still update in place', () => {
    for (const flag of ['inPlacePropagated', 'replacementPropagated', 'noEchoPromoted'] as const) {
      const refused = findCcTopLevelRemovalRefusals({
        changes: change('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'SecurityGroupIds', undefined, {
          propertyChanges: [
            { path: 'SecurityGroupIds', oldValue: ['x'], newValue: undefined, requiresReplacement: false },
            { path: 'VpcIdentifier', oldValue: 'a', newValue: 'a', requiresReplacement: true, [flag]: true },
          ],
        }),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
            properties: { SecurityGroupIds: ['x'] },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      });
      expect(refused, flag).toHaveLength(1);
    }
  });

  it('refuses only refusal rows of a table', () => {
    const table = new Map([
      [
        'AWS::Test::Type',
        {
          Kept: { verdict: 'kept-cfn-parity' as const, measuredOn: '2026-12-11', evidence: '#1' },
          Reset: { verdict: 'reset' as const, measuredOn: '2026-12-11', evidence: '#1' },
          Refused: {
            verdict: 'refuse-cfn-fails' as const,
            measuredOn: '2026-12-11',
            evidence: '#1',
            cause: 'c',
            nextStep: 'n',
          },
        },
      ],
    ]);
    const found = findCcTopLevelRemovalRefusals({
      table,
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: 'AWS::Test::Type',
            propertyChanges: ['Kept', 'Reset', 'Refused'].map((path) => ({
              path,
              oldValue: 'x',
              newValue: undefined,
              requiresReplacement: false,
            })),
          },
        ],
      ]),
      stateResources: {
        R: {
          physicalId: 'p',
          resourceType: 'AWS::Test::Type',
          properties: { Kept: 'x', Reset: 'x', Refused: 'x' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
    });
    expect(found.map((f) => f.property)).toEqual(['Refused']);
  });

  describe('a row refused only beside, or only without, a sibling (#8040)', () => {
    const table = new Map([
      [
        'AWS::Test::Type',
        {
          WhileDeclared: {
            verdict: 'refuse-cfn-fails' as const,
            measuredOn: '2026-12-11',
            evidence: '#1',
            cause: 'c',
            nextStep: 'n',
            onlyWhileDeclared: ['A', 'B'],
          },
          WhileUndeclared: {
            verdict: 'refuse-cfn-fails' as const,
            measuredOn: '2026-12-11',
            evidence: '#1',
            cause: 'c',
            nextStep: 'n',
            onlyWhileUndeclared: ['A'],
          },
        },
      ],
    ]);
    const find = (
      property: string,
      recorded: Record<string, unknown>,
      siblingChanges: Array<{ path: string; newValue: unknown }> = []
    ) =>
      findCcTopLevelRemovalRefusals({
        table,
        changes: new Map([
          [
            'R',
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: 'AWS::Test::Type',
              propertyChanges: [
                { path: property, oldValue: 'x', newValue: undefined, requiresReplacement: false },
                ...siblingChanges.map(({ path, newValue }) => ({
                  path,
                  oldValue: recorded[path],
                  newValue,
                  requiresReplacement: false,
                })),
              ],
            },
          ],
        ]),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: 'AWS::Test::Type',
            properties: { [property]: 'x', ...recorded },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      }).map((f) => f.property);

    it('refuses an onlyWhileDeclared row while any listed sibling stays declared', () => {
      expect(find('WhileDeclared', { A: 'a' })).toEqual(['WhileDeclared']);
      expect(find('WhileDeclared', { B: 'b' })).toEqual(['WhileDeclared']);
      expect(find('WhileDeclared', {}, [{ path: 'B', newValue: 'new' }])).toEqual(['WhileDeclared']);
    });

    it('does not refuse an onlyWhileDeclared row once every listed sibling goes too', () => {
      expect(find('WhileDeclared', {})).toEqual([]);
      expect(find('WhileDeclared', { Other: 'o' })).toEqual([]);
      expect(
        find('WhileDeclared', { A: 'a', B: 'b' }, [
          { path: 'A', newValue: undefined },
          { path: 'B', newValue: undefined },
        ])
      ).toEqual([]);
      expect(find('WhileDeclared', { A: 'a' }, [{ path: 'A', newValue: undefined }])).toEqual([]);
    });

    it('refuses an onlyWhileUndeclared row only while the listed sibling is absent', () => {
      expect(find('WhileUndeclared', {})).toEqual(['WhileUndeclared']);
      expect(find('WhileUndeclared', { A: 'a' }, [{ path: 'A', newValue: undefined }])).toEqual([
        'WhileUndeclared',
      ]);
      expect(find('WhileUndeclared', { A: true })).toEqual([]);
      expect(find('WhileUndeclared', { A: false })).toEqual([]);
      expect(find('WhileUndeclared', { A: null })).toEqual(['WhileUndeclared']);
      expect(find('WhileUndeclared', {}, [{ path: 'A', newValue: true }])).toEqual([]);
    });

    it('keeps the Lattice association row (#8037) refused only without PrivateDnsEnabled', () => {
      const lattice = (properties: Record<string, unknown>) =>
        findCcTopLevelRemovalRefusals({
          changes: change('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'SecurityGroupIds', undefined),
          stateResources: {
            R: {
              physicalId: 'p',
              resourceType: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
              properties: { SecurityGroupIds: ['sg'], ...properties },
              attributes: {},
              dependencies: [],
            } as ResourceState,
          },
        });
      expect(lattice({})).toHaveLength(1);
      expect(lattice({ PrivateDnsEnabled: true })).toEqual([]);
    });
  });

  it('never refuses a property with no refused row', () => {
    expect(
      findCcTopLevelRemovalRefusals({
        changes: change('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'PrivateDnsEnabled', undefined),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
            properties: { PrivateDnsEnabled: true },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      })
    ).toEqual([]);
  });
});
