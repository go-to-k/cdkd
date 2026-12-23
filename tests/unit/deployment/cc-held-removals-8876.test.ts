/**
 * go-to-k/cdkd#8876: a removal the Cloud Control handler reports as applied and never applied.
 * Generated over every `reset` row of the ledger: the read the deploy already makes names the
 * property while AWS still holds the old value, and names nothing once AWS moved.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();
type Bag = Record<string, unknown>;

async function deploy(u: {
  type: string;
  before: Bag;
  beforeRead?: Bag;
  after: Bag;
  read: Bag;
  route?: 'sdk' | 'cc-api';
  unsettled?: string[];
  secrets?: string[];
}): Promise<{ warns: string[]; record: ResourceState; reads: number }> {
  const warns: string[] = [];
  let reads = 0;
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: (m: string) => void warns.push(m) },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: realAws,
    printingSecretsFor: () => u.secrets && (new Set(u.secrets) as never),
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const base = {
    physicalId: 'p-1',
    resourceType: u.type,
    provisionedBy: u.route ?? ('cc-api' as const),
    attributes: {},
    dependencies: [],
  };
  const previous = {
    R: { ...base, properties: u.before, ...(u.beforeRead && { observedProperties: u.beforeRead }) },
  } as Record<string, ResourceState>;
  const next = {
    R: { ...base, properties: u.after, ...(u.unsettled && { unsettledProperties: u.unsettled }) },
  } as Record<string, ResourceState>;
  const provider = {
    readCurrentState: async () => {
      reads++;
      return structuredClone(u.read);
    },
  } as unknown as ResourceProvider;
  capture.kickOffObservedCapture(
    provider,
    'R',
    'p-1',
    u.type,
    u.after,
    { afterOwnWrite: true },
    undefined,
    undefined,
    { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures(next, previous);
  return { warns: warns.filter((w) => w.includes('no longer declares')), record: next['R']!, reads };
}

const resets = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
  Object.entries(rows)
    .filter(([property, row]) => row.verdict === 'reset' && property !== 'Tags')
    .map(([property]) => ({ type, property }))
);

describe('a removal AWS never applied is reported (#8876)', () => {
  it('names every ledger reset row while AWS still holds the old value, and none after a reset', async () => {
    expect(resets.length).toBeGreaterThan(500);
    const silent: string[] = [];
    const noisy: string[] = [];
    for (const { type, property } of resets) {
      const id = `${type}.${property}`;
      const before = { Kept: 'k', [property]: 'cdkd-8876-old' };
      const run = (read: Bag) =>
        deploy({ type, before, beforeRead: before, after: { Kept: 'k' }, read });
      const held = await run(before);
      if (!held.warns.join('\n').includes(property)) silent.push(id);
      expect(held.reads, id).toBe(1);
      for (const read of [{ Kept: 'k' }, { Kept: 'k', [property]: 'cdkd-8876-default' }]) {
        if ((await run(read)).warns.length > 0) noisy.push(id);
      }
    }
    expect(silent).toEqual([]);
    expect(noisy).toEqual([]);
  });

  it('reports a held object, a held nested object and a held tag', async () => {
    const phone = { PhoneConfig: { PhoneType: 'SOFT_PHONE', AutoAccept: true } };
    const user = await deploy({
      type: 'AWS::Connect::User',
      before: phone,
      beforeRead: { PhoneConfig: { ...phone.PhoneConfig, PersistentConnection: true } },
      after: {},
      read: { PhoneConfig: { ...phone.PhoneConfig, PersistentConnection: true } },
    });
    expect(user.warns).toHaveLength(1);
    expect(user.warns[0]).toContain('no longer declares PhoneConfig');
    expect(user.record.unsettledProperties).toBeUndefined();
    const hours = { CommunicationTimeConfig: { LocalTimeZoneConfig: { DefaultTimeZone: 'Asia/Tokyo' } } };
    const campaign = await deploy({
      type: 'AWS::ConnectCampaignsV2::Campaign',
      before: hours,
      beforeRead: hours,
      after: {},
      read: hours,
    });
    expect(campaign.warns[0]).toContain('CommunicationTimeConfig');
    const tags = [
      { Key: 'a', Value: 'b' },
      { Key: 'c', Value: 'd' },
    ];
    const cluster = await deploy({
      type: 'AWS::MSK::Cluster',
      before: { ClusterName: 'n', Tags: { a: 'b', c: 'd' } },
      after: { ClusterName: 'n', Tags: { c: 'd' } },
      read: { ClusterName: 'n', Tags: { a: 'b', c: 'd' } },
    });
    const list = await deploy({
      type: 'AWS::MSK::Replicator',
      before: { ReplicatorName: 'n', Tags: tags },
      after: { ReplicatorName: 'n', Tags: [tags[1]] },
      read: { ReplicatorName: 'n', Tags: tags },
    });
    expect(list.warns[0]).toContain('no longer declares Tags (a)');
    expect(cluster.warns[0]).toContain('no longer declares Tags (a)');
  });

  it('stays silent where CloudFormation keeps the value, on the SDK route, and for another tag', async () => {
    const kept = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
      Object.entries(rows)
        .filter(([, row]) => row.verdict === 'kept-cfn-parity')
        .map(([property]) => ({ type, property }))
    );
    for (const { type, property } of kept) {
      const before = { [property]: 'old' };
      const run = await deploy({ type, before, beforeRead: before, after: {}, read: before });
      expect(run.warns, `${type}.${property}`).toEqual([]);
    }
    const before = { Description: 'old' };
    const sdk = await deploy({
      type: 'AWS::SSM::Document',
      route: 'sdk',
      before,
      after: {},
      read: before,
    });
    expect(sdk.warns).toEqual([]);
    const foreign = await deploy({
      type: 'AWS::MSK::Cluster',
      before: { Tags: [{ Key: 'a', Value: 'b' }] },
      after: { Tags: [] },
      read: { Tags: [{ Key: 'aws:x', Value: 'y' }, { Key: 'a', Value: 'changed' }] },
    });
    expect(foreign.warns).toEqual([]);
  });

  it('stays silent when AWS changed a member the template never declared', async () => {
    const before = { PhoneConfig: { PhoneType: 'SOFT_PHONE' } };
    const phone = (AutoAccept: boolean) => ({ PhoneConfig: { ...before.PhoneConfig, AutoAccept } });
    const run = (read: Bag) =>
      deploy({ type: 'AWS::Connect::User', before, beforeRead: phone(true), after: {}, read });
    expect((await run(phone(false))).warns).toEqual([]);
    expect((await run(phone(true))).warns).toHaveLength(1);
  });

  const held = { type: 'AWS::Connect::User', before: { PhoneConfig: { PhoneType: 'SOFT_PHONE' } } };
  const stays = { ...held, beforeRead: held.before, after: {}, read: held.before };

  it('says nothing about a property the update itself reported as unsettled', async () => {
    expect((await deploy(stays)).warns).toHaveLength(1);
    expect((await deploy({ ...stays, unsettled: ['PhoneConfig'] })).warns).toEqual([]);
  });

  it('says nothing in a --no-wait deploy (CDKD_NO_WAIT)', async () => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    try {
      expect((await deploy(stays)).warns).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('masks a secret inside a tag key', async () => {
    const before = { Tags: [{ Key: 'team-hunter22', Value: 'b' }] };
    const run = await deploy({
      type: 'AWS::MSK::Replicator',
      before,
      beforeRead: before,
      after: { Tags: [] },
      read: before,
      secrets: ['hunter22'],
    });
    expect(run.warns).toHaveLength(1);
    expect(run.warns[0]).toContain('Tags (team-***)');
  });

  it('never prints a value', async () => {
    const before = { PhoneConfig: { DeskPhoneNumber: '+15555550100' } };
    const run = await deploy({
      type: 'AWS::Connect::User',
      before,
      beforeRead: before,
      after: {},
      read: before,
    });
    expect(run.warns).toHaveLength(1);
    expect(run.warns[0]).not.toContain('5555550100');
  });
});
