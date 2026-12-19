/**
 * A value the Cloud Control read model spells under several top-level keys
 * (`removeReadBack`, go-to-k/cdkd#8643, #8660): a removal of one spelling
 * also removes every other live spelling, but only while the whole group is
 * undeclared. Generated over every row of the ledger that names a group, and
 * over the registry's count/list name pairs, so a new spelling joins a group
 * or is named here as measured without one.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { withCcRemovalReadBackResets } from '../../../src/provisioning/cc-eni-allocation-removals.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    return { ...log, child: () => log };
  },
}));

const ROOT = resolve(__dirname, '../../..');
const remove = (key: string): JsonPatchOp => ({ op: 'remove', path: `/${key}` });
const groups = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
  Object.entries(props).flatMap(([key, row]) =>
    row.removeReadBack ? [{ type, key, group: row.removeReadBack }] : []
  )
);
const subsets = <T>(items: readonly T[]): T[][] =>
  items.reduce<T[][]>((acc, item) => [...acc, ...acc.map((s) => [...s, item])], [[]]);

describe('Cloud Control removal read-back groups (#8643)', () => {
  it('reads the measured groups (a floor, so a lost row fails)', () => {
    const labels = groups.map(({ type, key }) => `${type}.${key}`);
    expect(labels).toEqual(
      expect.arrayContaining([
        'AWS::Glue::Job.MaxCapacity',
        'AWS::Glue::Job.AllocatedCapacity',
        'AWS::Glue::Job.WorkerType',
        'AWS::Glue::Job.NumberOfWorkers',
        'AWS::EC2::NatGateway.SecondaryAllocationIds',
        'AWS::EC2::NetworkInterface.Ipv4Prefixes',
      ])
    );
    expect(groups.length).toBeGreaterThanOrEqual(10);
  });

  it.each(groups)('names real, updatable, distinct keys for $type.$key', ({ type, key, group }) => {
    const known = new Set(TOP_LEVEL_PROPERTIES.get(type));
    expect(group.length).toBeGreaterThan(0);
    expect(new Set(group).size).toBe(group.length);
    expect(group).not.toContain(key);
    expect(group.filter((member) => !known.has(member))).toEqual([]);
    // A member that names its own group names the same spellings back.
    for (const member of group) {
      const back = CC_TOP_LEVEL_REMOVALS.get(type)?.[member]?.removeReadBack;
      if (back) expect([member, ...back].sort()).toEqual([key, ...group].sort());
    }
  });

  it.each(groups)(
    'removes every live spelling of $type.$key only while the whole group is undeclared',
    async ({ type, key, group }) => {
      const all = [key, ...group];
      for (const declared of subsets(all)) {
        for (const held of subsets(all)) {
          const read = vi.fn(async () => ({
            Name: 'n',
            ...Object.fromEntries(held.map((k) => [k, 1])),
          }));
          const patch = [remove(key)];
          const desired = Object.fromEntries(declared.map((k) => [k, 1]));
          const out = await withCcRemovalReadBackResets(type, patch, desired, read);
          const label = `declared=${declared.join(',')} live=${held.join(',')}`;
          if (declared.length > 0) {
            expect(out, label).toBe(patch);
            expect(read, label).not.toHaveBeenCalled();
            continue;
          }
          expect(out, label).toEqual(all.filter((k) => held.includes(k)).map(remove));
          expect(read, label).toHaveBeenCalledTimes(1);
        }
      }
    }
  );

  it.each(groups)('never repeats a spelling the patch already touches for $type.$key', async ({ type, key, group }) => {
    const live = Object.fromEntries([key, ...group].map((k) => [k, 1]));
    for (const touched of subsets(group)) {
      const patch = [remove(key), ...touched.map(remove)];
      const read = vi.fn(async () => live);
      const out = await withCcRemovalReadBackResets(type, patch, {}, read);
      const rest = group.filter((member) => !touched.includes(member));
      if (rest.length === 0) {
        expect(out).toBe(patch);
        expect(read).not.toHaveBeenCalled();
      } else {
        expect(out).toEqual([...patch, ...rest.map(remove)]);
      }
      expect(new Set(out.map((op) => op.path)).size).toBe(out.length);
    }
  });

  it('refuses to send a partial patch when the read returns nothing', async () => {
    await expect(
      withCcRemovalReadBackResets('AWS::Glue::Job', [remove('MaxCapacity')], {}, async () => ({}))
    ).rejects.toThrow(/GetResource did not return the current AWS::Glue::Job model/);
  });

  it('resets a Glue job group on a rollback replay too, without the ENI restore', async () => {
    const live = { MaxCapacity: 2, AllocatedCapacity: 2, WorkerType: 'G.1X', NumberOfWorkers: 2 };
    const out = await withCcRemovalReadBackResets(
      'AWS::Glue::Job',
      [remove('MaxCapacity')],
      {},
      async () => live,
      { replayingState: true }
    );
    expect(out).toEqual(['MaxCapacity', 'AllocatedCapacity', 'NumberOfWorkers', 'WorkerType'].map(remove));
  });
});

/**
 * The registry's count/list spellings of one value (`XCount` beside `Xs`),
 * both updatable: each pair is a measured group, or named here with the
 * measurement that needs none.
 */
describe('registry count/list spellings are each a group or measured without one (#8643)', () => {
  const paths = (file: string): Record<string, string[][]> =>
    (JSON.parse(readFileSync(join(ROOT, 'tests/fixtures', file), 'utf8')) as {
      types: Record<string, string[][]>;
    }).types;
  const createOnly = paths('cfn-registry-create-only-paths.json');
  const readOnly = paths('cfn-registry-read-only-paths.json');
  const topLevel = (list: string[][] | undefined): Set<string> =>
    new Set((list ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
  const derived: string[] = [];
  for (const [type, keys] of TOP_LEVEL_PROPERTIES) {
    const fixed = new Set([...topLevel(createOnly[type]), ...topLevel(readOnly[type])]);
    const updatable = keys.filter((k) => !fixed.has(k));
    for (const count of updatable.filter((k) => k.endsWith('Count'))) {
      const stem = count.slice(0, -'Count'.length);
      const plurals = [`${stem}s`, `${stem}es`, stem.replace(/y$/, 'ies')];
      for (const list of updatable.filter((k) => plurals.includes(k))) {
        derived.push(`${type} ${count} ${list}`);
      }
    }
  }
  /** Pairs whose removals were measured to need no group, with the evidence. */
  const MEASURED_WITHOUT_GROUP: Record<string, string> = {
    // A private NAT gateway's count resets on its own; the list is kept by
    // both engines (#8040 batch 10).
    'AWS::EC2::NatGateway SecondaryPrivateIpAddressCount SecondaryPrivateIpAddresses': '#8040',
    // Removing the count keeps the addresses under CloudFormation too (#8040).
    'AWS::EC2::NetworkInterface Ipv6AddressCount Ipv6Addresses': '#8040',
  };

  it('derives the known pairs (a floor, so a dead derivation fails)', () => {
    expect(derived).toEqual(
      expect.arrayContaining([
        'AWS::EC2::NetworkInterface Ipv4PrefixCount Ipv4Prefixes',
        'AWS::EC2::NatGateway SecondaryPrivateIpAddressCount SecondaryPrivateIpAddresses',
      ])
    );
    expect(derived.length).toBeGreaterThanOrEqual(4);
  });

  it('classifies every derived pair', () => {
    const grouped = (type: string, a: string, b: string): boolean =>
      CC_TOP_LEVEL_REMOVALS.get(type)?.[a]?.removeReadBack?.includes(b) === true ||
      CC_TOP_LEVEL_REMOVALS.get(type)?.[b]?.removeReadBack?.includes(a) === true;
    const unclassified = derived.filter((label) => {
      const [type, a, b] = label.split(' ') as [string, string, string];
      if (grouped(type, a, b)) return false;
      if (label in MEASURED_WITHOUT_GROUP) {
        const rows = CC_TOP_LEVEL_REMOVALS.get(type) ?? {};
        return !(Object.hasOwn(rows, a) && Object.hasOwn(rows, b));
      }
      return true;
    });
    expect(
      unclassified,
      'measure each removal; give a key whose sibling spelling the read model keeps a removeReadBack group'
    ).toEqual([]);
  });
});

/** The update as sent, against the read models measured on AWS (#8643, #8660). */
describe('the Cloud Control update sends the whole group (#8643, #8660)', () => {
  const sentFor = async (
    type: string,
    live: Record<string, unknown>,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>
  ): Promise<JsonPatchOp[] | undefined> => {
    let sent: JsonPatchOp[] | undefined;
    send.mockReset();
    send.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      }
      if (command instanceof UpdateResourceCommand) {
        sent = JSON.parse(command.input.PatchDocument!) as JsonPatchOp[];
      }
      throw new Error('stop at the wire');
    });
    await new CloudControlProvider().update('R', 'p', type, desired, previous).catch(() => undefined);
    return sent;
  };

  // `GetResource` of a job declaring only MaxCapacity: 2 (measured 2026-12-19).
  const job = { Role: 'r', Command: { Name: 'glueetl' }, GlueVersion: '4.0' };
  const capacity = { MaxCapacity: 2, AllocatedCapacity: 2, WorkerType: 'G.1X', NumberOfWorkers: 2 };

  it.each([
    [{ MaxCapacity: 2 }],
    [{ AllocatedCapacity: 2 }],
    [{ WorkerType: 'G.1X', NumberOfWorkers: 2 }],
  ])('removes all four capacity spellings when %o goes', async (declared) => {
    const sent = await sentFor('AWS::Glue::Job', { Name: 'j', ...job, ...capacity }, job, {
      ...job,
      ...declared,
    });
    expect(sent?.map((op) => op.path).sort()).toEqual(
      ['/AllocatedCapacity', '/MaxCapacity', '/NumberOfWorkers', '/WorkerType']
    );
    expect(sent?.every((op) => op.op === 'remove')).toBe(true);
  });

  // Measured on Cloud Control (2026-12-19): MaxCapacity 2 -> WorkerType G.1X +
  // NumberOfWorkers 4 with only this patch ends at 4.0 / 4 / G.1X / 4; the
  // stale AllocatedCapacity in the read model does not survive the switch.
  it('leaves a switch to the worker form to the template', async () => {
    const desired = { ...job, WorkerType: 'G.1X', NumberOfWorkers: 4 };
    const sent = await sentFor('AWS::Glue::Job', { Name: 'j', ...job, ...capacity }, desired, {
      ...job,
      MaxCapacity: 2,
    });
    expect(sent?.filter((op) => op.op === 'remove').map((op) => op.path)).toEqual(['/MaxCapacity']);
  });

  it('removes the paired private address with the secondary allocation ids', async () => {
    const nat = { SubnetId: 's', AllocationId: 'eipalloc-1' };
    const live = {
      NatGatewayId: 'nat-1',
      ...nat,
      ConnectivityType: 'public',
      SecondaryAllocationIds: ['eipalloc-2'],
      SecondaryPrivateIpAddresses: ['10.0.1.190'],
    };
    const sent = await sentFor('AWS::EC2::NatGateway', live, nat, {
      ...nat,
      SecondaryAllocationIds: ['eipalloc-2'],
    });
    expect(sent).toEqual([remove('SecondaryAllocationIds'), remove('SecondaryPrivateIpAddresses')]);
  });
});
