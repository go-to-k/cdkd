/**
 * go-to-k/cdkd#8797 (recurrence of #8048, #8240, #8718): a Cloud Control
 * `remove /<Property>` also removes every nested read-only member AWS holds
 * under it, and Cloud Control refuses any patch that changes a read-only path.
 *
 * The population is every (type, top-level property) of the committed
 * read-only snapshot with a read-only member outside an array, derived here
 * and never from the ledger or the helper under test. Each pair is delivered
 * by exactly one of:
 *
 * - the top-level required pre-flight, which refuses the removal first;
 * - a measured row that names no op (`kept-cfn-parity` + unconditional
 *   `omitRemoval`), driven through `ccKeptRemovalKeysToOmit`;
 * - a measured row written as its `REMOVED_OBJECT_CARRY` shape, driven
 *   through the patch helpers to a `replace` holding every live member;
 * - an unconditional measured refusal, driven through the plan-time finder;
 * - a reviewed exemption ({@link DELIVERED_OTHERWISE});
 * - unmeasured: the plan-time finder refuses it when the record's observed
 *   model holds a member, and leaves the `remove` alone when it does not.
 *
 * A member under an array (`*`) is left out: the measured rows with only
 * such members (IoT SiteWise asset hierarchies and properties, Glue UDF
 * `ResourceUris`, MediaPackage V2 manifests, Route 53 Resolver
 * `FirewallRules`) were applied as `reset` by Cloud Control with the members
 * present.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  ccKeptRemovalKeysToOmit,
  findCcTopLevelRemovalRefusals,
  topLevelRequiredDecides,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  confirmLateApplyRevert,
  showsRemoved,
} from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  REMOVED_OBJECT_CARRY,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovedObjects,
} from '../../../src/provisioning/cc-nested-create-only-patch.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

/**
 * Measured rows known not to drag a member, each with the verdict it holds
 * for. It applies only while the row keeps that verdict.
 */
const DELIVERED_OTHERWISE: Readonly<
  Record<string, { readonly verdict: CcRemovalMeasurement['verdict']; readonly why: string }>
> = {
  // Its only member, FunctionARN, is read-only: a declared value leaves both
  // sides of the patch (#8048), so no op names the property.
  'AWS::CloudFront::Function.FunctionMetadata': { verdict: 'kept-cfn-parity', why: '#8048' },
  // The EventBridge step takes the op out of the patch before Cloud Control
  // reads it (connection-connectivity-8874.test.ts).
  'AWS::Events::Connection.InvocationConnectivityParameters': { verdict: 'reset', why: '#8874' },
  // Omitted while CustomSecretConfig is undeclared; beside it, only the writable KmsKeyArn is
  // removed. datasync-secret-move-8907.test.ts sends both patches.
  'AWS::DataSync::LocationAzureBlob.CmkSecretConfig': { verdict: 'kept-cfn-parity', why: '#8907' },
  'AWS::DataSync::LocationFSxWindows.CmkSecretConfig': { verdict: 'kept-cfn-parity', why: '#8907' },
  'AWS::DataSync::LocationObjectStorage.CmkSecretConfig': { verdict: 'kept-cfn-parity', why: '#8907' },
  // A certain replacement in the measured ARGOCD shape (#8040 batch 11c):
  // cdkd refuses it at plan time as a stateful replacement, so no Cloud
  // Control patch ever carries the removal.
  'AWS::EKS::Capability.Configuration': { verdict: 'kept-cfn-parity', why: '#8040 batch 11c' },
};

/** The (type, property) pairs, each with its member paths below the property. */
function population(): Array<[type: string, property: string, members: string[][]]> {
  const out: Array<[string, string, string[][]]> = [];
  for (const [type, paths] of READ_ONLY_PATHS_SNAPSHOT) {
    const topLevel = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!));
    const byProperty = new Map<string, string[][]>();
    for (const path of paths) {
      if (path.length < 2 || path.includes('*') || topLevel.has(path[0]!)) continue;
      const members = byProperty.get(path[0]!) ?? [];
      members.push(path.slice(1));
      byProperty.set(path[0]!, members);
    }
    for (const property of [...byProperty.keys()].sort()) {
      out.push([type, property, byProperty.get(property)!]);
    }
  }
  return out;
}

/** Whether the row's verdict holds whatever the siblings hold. */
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

function setAt(root: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let node = root;
  for (const segment of path.slice(0, -1)) {
    node[segment] ??= {};
    node = node[segment] as Record<string, unknown>;
  }
  node[path[path.length - 1]!] = value;
}

function valueAt(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const segment of path) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/** The plan-time finder on one in-place removal of `property`. */
function refusalsFor(
  type: string,
  property: string,
  observed: Record<string, unknown> | undefined,
  recorded: unknown = { Writable: 'old' },
  viaCloudControl = true
) {
  const record = {
    physicalId: 'p',
    resourceType: type,
    properties: { [property]: recorded },
    ...(observed !== undefined && { observedProperties: observed }),
    attributes: {},
    dependencies: [],
  } as ResourceState;
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    propertyChanges: [
      { path: property, oldValue: { Writable: 'old' }, newValue: undefined, requiresReplacement: false },
    ],
  };
  return findCcTopLevelRemovalRefusals({
    changes: new Map([['R', change]]),
    stateResources: { R: record },
    routesToCloudControl: () => viaCloudControl,
  });
}

/** The members no other member lies above: a read-only object holds its read-only leaves. */
function topmost(members: readonly string[][]): string[][] {
  const above = (outer: readonly string[], inner: readonly string[]): boolean =>
    outer.length < inner.length && outer.every((segment, i) => inner[i] === segment);
  return members.filter((member) => !members.some((other) => above(other, member)));
}

/** A live model holding `property` with each member set and one writable member. */
function liveWith(property: string, members: readonly string[][]): Record<string, unknown> {
  const holder: Record<string, unknown> = { Writable: 'old' };
  for (const member of topmost(members)) setAt(holder, member, 'live');
  return { [property]: holder };
}

describe('a Cloud Control removal never drags a read-only member (go-to-k/cdkd#8797)', () => {
  const rows = population();

  it('derives the population from the snapshot', () => {
    expect(rows.length).toBeGreaterThanOrEqual(90);
    const pairs = rows.map(([type, property]) => `${type}.${property}`);
    for (const pair of [
      'AWS::RDS::DBCluster.MasterUserSecret',
      'AWS::Route53::HostedZone.HostedZoneFeatures',
      'AWS::Lightsail::Instance.Networking',
      'AWS::Lightsail::Instance.Hardware',
      'AWS::Lightsail::Container.PrivateRegistryAccess',
      'AWS::CustomerProfiles::Domain.RuleBasedMatching',
      'AWS::CustomerProfiles::Domain.DataStore',
      'AWS::BedrockAgentCore::Harness.Environment',
    ]) {
      expect(pairs).toContain(pair);
    }
  });

  it.each(rows)('%s %s', (type, property, members) => {
    if (topLevelRequiredDecides(type, property)) return;
    const live = liveWith(property, members);
    const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
    if (row === undefined) {
      // A write-only key: the update drops it from the previous side, so no
      // `remove` goes out, and the write-only ledger decides the removal.
      if (WRITE_ONLY_PATHS_SNAPSHOT.get(type)?.some((path) => path[0] === property)) {
        expect(refusalsFor(type, property, live)).toEqual([]);
        return;
      }
      // Unmeasured: refused on proof only.
      const refused = refusalsFor(type, property, live);
      expect(refused.map((r) => r.property)).toEqual([property]);
      expect(refused[0]!.measurement.cause).toContain(`${property}.`);
      expect(refusalsFor(type, property, { [property]: { Writable: 'old' } })).toEqual([]);
      // No read model at all, and the SDK route: nothing proves the member.
      expect(refusalsFor(type, property, undefined)).toEqual([]);
      expect(refusalsFor(type, property, live, undefined, false)).toEqual([]);
      // Any one read-only member proves it, the last as well as the first.
      const last = topmost(members).at(-1)!;
      expect(refusalsFor(type, property, liveWith(property, [last])).map((r) => r.property)).toEqual([property]);
      return;
    }
    const previous = { [property]: { Writable: 'old' } };
    if (Object.hasOwn(REMOVED_OBJECT_CARRY[type] ?? {}, property)) {
      const written = withMeasuredRemovedObjects(
        [{ op: 'remove', path: `/${property}` }],
        previous,
        type
      );
      const paths = READ_ONLY_PATHS_SNAPSHOT.get(type)!;
      const result = withCarriedCreateOnlyMembers(
        written,
        nestedReadOnlyGaps(written, paths, previous),
        live
      );
      expect(result).toHaveLength(1);
      expect(result[0]!.op).toBe('replace');
      // The measured writable defaults go out with the members.
      expect(result[0]!.value).toMatchObject(REMOVED_OBJECT_CARRY[type]![property]!);
      for (const member of topmost(members)) expect(valueAt(result[0]!.value, member)).toBe('live');
      expect(refusalsFor(type, property, live)).toEqual([]);
      return;
    }
    if (row.verdict === 'kept-cfn-parity' && row.omitRemoval !== undefined && unconditional(row)) {
      expect([...ccKeptRemovalKeysToOmit(type, {}, previous)]).toContain(property);
      return;
    }
    if ((row.verdict === 'refuse-cfn-fails' || row.verdict === 'refuse-cc-cannot') && unconditional(row)) {
      expect(refusalsFor(type, property, live).map((r) => r.property)).toEqual([property]);
      return;
    }
    const exemption = DELIVERED_OTHERWISE[`${type}.${property}`];
    expect(
      exemption !== undefined && exemption.verdict === row.verdict,
      `${type}.${property} is measured '${row.verdict}' but its Cloud Control remove drops ${members
        .map((p) => p.join('.'))
        .join(', ')}`
    ).toBe(true);
  });

  it('writes every measured removal shape only for a measured row that sends it', () => {
    for (const [type, entries] of Object.entries(REMOVED_OBJECT_CARRY)) {
      for (const object of Object.keys(entries).filter((key) => !key.includes('.'))) {
        // A kept row names no op; a carry entry would turn it into a write.
        const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[object];
        expect(row, `${type}.${object}`).toBeDefined();
        if (row!.verdict !== 'reset') expect(row!.omitRemoval, `${type}.${object}`).toBeUndefined();
      }
    }
  });

  it('sends the measured Lightsail shapes (#8797)', () => {
    const send = (type: string, property: string, live: Record<string, unknown>) => {
      const previous = { [property]: { Writable: 'old' } };
      const written = withMeasuredRemovedObjects([{ op: 'remove', path: `/${property}` }], previous, type);
      const paths = READ_ONLY_PATHS_SNAPSHOT.get(type)!;
      return withCarriedCreateOnlyMembers(written, nestedReadOnlyGaps(written, paths, previous), live);
    };
    expect(
      send('AWS::Lightsail::Instance', 'Hardware', { Hardware: { CpuCount: 2, RamSizeInGb: 1, Disks: [{}] } })
    ).toEqual([{ op: 'replace', path: '/Hardware', value: { CpuCount: 2, RamSizeInGb: 1, Disks: [] } }]);
    expect(
      send('AWS::Lightsail::Container', 'PrivateRegistryAccess', {
        PrivateRegistryAccess: { EcrImagePullerRole: { PrincipalArn: 'arn', IsActive: true } },
      })
    ).toEqual([
      {
        op: 'replace',
        path: '/PrivateRegistryAccess',
        value: { EcrImagePullerRole: { IsActive: false, PrincipalArn: 'arn' } },
      },
    ]);
  });

  it('refuses no removal whose recorded value holds only read-only members (no remove is sent)', () => {
    const type = 'AWS::Lightsail::Instance';
    const live = { Location: { AvailabilityZone: 'us-east-1a', RegionName: 'us-east-1' } };
    expect(CC_TOP_LEVEL_REMOVALS.get(type)?.['Location']).toBeUndefined();
    expect(refusalsFor(type, 'Location', live, { RegionName: 'us-east-1' })).toEqual([]);
    expect(refusalsFor(type, 'Location', live, { RegionName: 'us-east-1', X: 1 })).toHaveLength(1);
  });

  it('confirms a late-applied measured removal by its written shape', () => {
    const shown = (type: string, name: string, live: unknown) =>
      showsRemoved(type, name, live, undefined);
    const instance = 'AWS::Lightsail::Instance';
    expect(shown(instance, 'Hardware', { CpuCount: 2, RamSizeInGb: 1, Disks: [] })).toBe(true);
    // A read omitting the empty Disks shows the same removal.
    expect(shown(instance, 'Hardware', { CpuCount: 2, RamSizeInGb: 1 })).toBe(true);
    expect(
      shown(instance, 'Hardware', { CpuCount: 2, RamSizeInGb: 1, Disks: [{ DiskName: 'd' }] })
    ).toBe(false);
    const container = 'AWS::Lightsail::Container';
    expect(
      shown(container, 'PrivateRegistryAccess', {
        EcrImagePullerRole: { PrincipalArn: '', IsActive: false },
      })
    ).toBe(true);
    expect(
      shown(container, 'PrivateRegistryAccess', {
        EcrImagePullerRole: { PrincipalArn: 'arn', IsActive: true },
      })
    ).toBe(false);
    expect(shown(instance, 'Networking', { Ports: [] })).toBe(false);
  });

  it.each([
    ['a deploy', false],
    ['a rollback revert', true],
  ])('%s re-adding a removed measured block is not confirmed by a read at the removed shape', async (_arm, replaying) => {
    const type = 'AWS::Lightsail::Instance';
    const sent = { Disks: [{ DiskName: 'd', Path: '/dev/xvdf', AttachedTo: 'i' }] };
    let clock = 0;
    const input = {
      logicalId: 'I',
      resourceType: type,
      physicalId: 'i',
      desired: { InstanceName: 'i', Hardware: sent },
      previous: { InstanceName: 'i' },
      context: { replayingState: replaying, unsettledProperties: new Set(['Hardware']) },
      first: { physicalId: 'i', wasReplaced: false },
      // The read omits the emptied Disks: the removed shape, not the re-add.
      read: async () => ({ InstanceName: 'i', Hardware: { CpuCount: 2, RamSizeInGb: 1 } }),
      resend: vi.fn(async () => ({ physicalId: 'i', wasReplaced: false })),
      sleep: async () => undefined,
      pause: async (ms: number) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug: vi.fn(),
      warn: vi.fn(),
    } as Parameters<typeof confirmLateApplyRevert>[0];
    const outcome = await confirmLateApplyRevert(input).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) })
    );
    expect(input.resend).toHaveBeenCalled();
    if (replaying) expect('error' in outcome && outcome.error).toMatch(/did not hold the sent Hardware/);
    else expect(input.warn).toHaveBeenCalled();
    // The same read confirms a sent value of the removed shape, its declared
    // read-only members aside (the patch drops them).
    const removedShape = {
      ...input,
      desired: { InstanceName: 'i', Hardware: { Disks: [], CpuCount: 8 } },
      resend: vi.fn(),
    };
    await expect(confirmLateApplyRevert(removedShape)).resolves.toBeDefined();
    expect(removedShape.resend).not.toHaveBeenCalled();
  });

  it('a revert whose restored snapshot shows the removed shape does not confirm a re-add of another shape', async () => {
    const type = 'AWS::Lightsail::Instance';
    const removed = { CpuCount: 2, RamSizeInGb: 1 };
    let clock = 0;
    const input = {
      logicalId: 'I',
      resourceType: type,
      physicalId: 'i',
      desired: { InstanceName: 'i', Hardware: { Disks: [{ DiskName: 'd', Path: '/dev/xvdf', AttachedTo: 'i' }] } },
      previous: { InstanceName: 'i' },
      context: {
        replayingState: true,
        unsettledProperties: new Set(['Hardware']),
        restoredReadModelKeys: new Set(['Hardware']),
        restoredObservedProperties: { InstanceName: 'i', Hardware: removed },
      },
      first: { physicalId: 'i', wasReplaced: false },
      read: async () => ({ InstanceName: 'i', Hardware: removed }),
      resend: vi.fn(async () => ({ physicalId: 'i', wasReplaced: false })),
      sleep: async () => undefined,
      pause: async (ms: number) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug: vi.fn(),
      warn: vi.fn(),
    } as Parameters<typeof confirmLateApplyRevert>[0];
    await expect(confirmLateApplyRevert(input)).rejects.toThrow(/did not hold the sent Hardware/);
    expect(input.resend).toHaveBeenCalled();
  });

  it('lists no exemption the population does not hold', () => {
    const keys = new Set(rows.map(([t, p]) => `${t}.${p}`));
    expect(Object.keys(DELIVERED_OTHERWISE).filter((k) => !keys.has(k))).toEqual([]);
  });
});
