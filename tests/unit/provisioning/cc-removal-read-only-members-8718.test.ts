/**
 * go-to-k/cdkd#8718: a Cloud Control `remove /<Property>` also removes every
 * nested read-only member AWS holds under it, and Cloud Control refuses any
 * patch that changes a read-only path (`Invalid patch update:
 * readOnlyProperties [/properties/MasterUserSecret/SecretArn] cannot be
 * updated`). So a MEASURED removal of a property with a nested read-only
 * member outside an array must say how the route delivers it, in a form the
 * update applies whatever the siblings hold:
 *
 * - `kept-cfn-parity` with `omitRemoval` and no `onlyWhileUndeclared`
 *   (`ccKeptRemovalKeysToOmit`: no op names it);
 * - a `REMOVED_TOP_LEVEL_AS_EMPTY` entry whose read-only members sit right
 *   under the property (`nestedReadOnlyGaps` carries a depth-2 leaf into the
 *   `{}`; a deeper one needs `REMOVED_BLOCK_LEAF_CARRY`);
 * - an unconditional refusal.
 *
 * A plain `reset` / `kept-cfn-parity` row sends the `remove`.
 *
 * The population is every (type, top-level property) of the committed
 * read-only snapshot with such a member, never the ledger. A member under an
 * array (`*`) is left out: the measured rows with only such members (IoT
 * SiteWise asset hierarchies and properties, Glue UDF `ResourceUris`,
 * MediaPackage V2 manifests, Route 53 Resolver `FirewallRules`) were applied
 * as `reset` by Cloud Control with the members present.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { REMOVED_TOP_LEVEL_AS_EMPTY } from '../../../src/provisioning/cc-nested-create-only-patch.js';

/**
 * Plain measured rows known not to drag a member, each with the verdict it
 * holds for. It applies only while the row keeps that verdict, so a row
 * moved to a refusal or `omitRemoval` passes on its own.
 */
const DELIVERED_OTHERWISE: Readonly<
  Record<string, { readonly verdict: CcRemovalMeasurement['verdict']; readonly why: string }>
> = {
  // Its only member, FunctionARN, is read-only: a declared value leaves both
  // sides of the patch (#8048), so no op names the property.
  'AWS::CloudFront::Function.FunctionMetadata': { verdict: 'kept-cfn-parity', why: '#8048' },
  // A certain replacement in the measured ARGOCD shape (#8040 batch 11c):
  // cdkd refuses it at plan time as a stateful replacement, so no Cloud
  // Control patch ever carries the removal.
  'AWS::EKS::Capability.Configuration': { verdict: 'kept-cfn-parity', why: '#8040 batch 11c' },
};

/** The (type, property) pairs, each with its nested read-only member paths. */
function population(): Array<[type: string, property: string, members: string[][]]> {
  const out: Array<[string, string, string[][]]> = [];
  for (const [type, paths] of READ_ONLY_PATHS_SNAPSHOT) {
    const topLevel = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!));
    const byProperty = new Map<string, string[][]>();
    for (const path of paths) {
      if (path.length < 2 || path.includes('*') || topLevel.has(path[0]!)) continue;
      const members = byProperty.get(path[0]!) ?? [];
      members.push([...path]);
      byProperty.set(path[0]!, members);
    }
    for (const property of [...byProperty.keys()].sort()) {
      out.push([type, property, byProperty.get(property)!]);
    }
  }
  return out;
}

/** Whether the row's removal goes out whatever the siblings hold. */
function unconditional(row: CcRemovalMeasurement): boolean {
  return (
    row.onlyWhileDeclared === undefined &&
    row.onlyWhileUndeclared === undefined &&
    row.onlyWhileSetUnchanged === undefined &&
    row.onlyViaCloudControl === undefined &&
    row.onlyWhileMemberDeclared === undefined &&
    row.onlyWhileValue === undefined
  );
}

describe('a measured Cloud Control removal never drags a nested read-only member (go-to-k/cdkd#8718)', () => {
  const rows = population();

  it('derives the population from the snapshot', () => {
    expect(rows.length).toBeGreaterThanOrEqual(90);
    const pairs = rows.map(([type, property]) => `${type}.${property}`);
    expect(pairs).toContain('AWS::RDS::DBCluster.MasterUserSecret');
    expect(pairs).toContain('AWS::RDS::DBInstance.MasterUserSecret');
    expect(pairs).toContain('AWS::Route53::HostedZone.HostedZoneFeatures');
  });

  it.each(rows)('%s %s', (type, property, members) => {
    const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
    if (row === undefined) return; // unmeasured: the #8037 population ratchet owns it
    const omitted =
      row.verdict === 'kept-cfn-parity' &&
      row.omitRemoval !== undefined &&
      row.onlyWhileUndeclared === undefined;
    const refused =
      (row.verdict === 'refuse-cfn-fails' || row.verdict === 'refuse-cc-cannot') &&
      unconditional(row);
    const asEmpty =
      (REMOVED_TOP_LEVEL_AS_EMPTY[type] ?? []).includes(property) &&
      members.every((path) => path.length === 2);
    const exemption = DELIVERED_OTHERWISE[`${type}.${property}`];
    const exempt = exemption !== undefined && exemption.verdict === row.verdict;
    expect(
      omitted || refused || asEmpty || exempt,
      `${type}.${property} is measured '${row.verdict}' but its Cloud Control remove drops ${members
        .map((p) => p.join('.'))
        .join(', ')}`
    ).toBe(true);
  });

  it('lists no exemption the population does not hold', () => {
    const keys = new Set(rows.map(([t, p]) => `${t}.${p}`));
    expect(Object.keys(DELIVERED_OTHERWISE).filter((k) => !keys.has(k))).toEqual([]);
  });
});
