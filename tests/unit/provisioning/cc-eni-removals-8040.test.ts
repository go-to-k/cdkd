import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CC_TOP_LEVEL_REMOVALS,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { withCcRemovalReadBackResets } from '../../../src/provisioning/cc-eni-allocation-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const send = vi.fn();
const warn = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    return { ...log, child: () => log };
  },
}));

const ENI = 'AWS::EC2::NetworkInterface';
const sample = (name: string) => {
  if (name.endsWith('Count')) return 1;
  if (name === 'Ipv4Prefixes') return [{ Ipv4Prefix: '192.0.2.16/28' }];
  if (name === 'Ipv6Prefixes') return [{ Ipv6Prefix: '2001:db8:1::/80' }];
  return [{ Ipv6Address: '2001:db8::1' }];
};
const remove = (key: string): JsonPatchOp => ({ op: 'remove', path: `/${key}` });
// The ENI's count and list pairs; groups of other types: cc-removal-read-back-groups-8643.test.ts.
const pairs = Object.entries(CC_TOP_LEVEL_REMOVALS.get(ENI) ?? {}).flatMap(([key, row]) =>
  row.removeReadBack ? [{ type: ENI, key, other: row.removeReadBack[0]! }] : []
);

describe('Cloud Control removal of a value with two read-back keys (#8040)', () => {
  it('covers both prefix families in both directions, and only the explicit IPv6 address list', () => {
    const expected = ['Ipv4', 'Ipv6'].flatMap((family) => [
      [`${family}PrefixCount`, `${family}Prefixes`],
      [`${family}Prefixes`, `${family}PrefixCount`],
    ]);
    expected.push(['Ipv6Addresses', 'Ipv6AddressCount']);
    expect(pairs.map(({ key, other }) => [key, other]).sort()).toEqual(expected.sort());
  });

  it.each(pairs)('sends both removals for $type.$key with one shared read', async ({ type, key, other }) => {
    const live = { [key]: sample(key), [other]: sample(other) };
    let sent: JsonPatchOp[] | undefined;
    send.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) return { ResourceDescription: { Properties: JSON.stringify(live) } };
      if (command instanceof UpdateResourceCommand) {
        sent = JSON.parse(command.input.PatchDocument!) as JsonPatchOp[];
      }
      throw new Error('stop at the wire');
    });
    await new CloudControlProvider()
      .update('Interface', 'eni-1234', type, { SubnetId: 's' }, { SubnetId: 's', [key]: sample(key) })
      .catch(() => undefined);
    expect(sent).toEqual([remove(key), remove(other)]);
    expect(send.mock.calls.filter(([op]) => op instanceof GetResourceCommand)).toHaveLength(1);
  });

  it.each(pairs)('preserves a declared or already patched $other and tolerates an absent live key', async ({ type, key, other }) => {
    const read = vi.fn(async () => ({ [other]: 1 }));
    const op = remove(key);
    for (const patch of [[op, remove(other)], [op, remove(other + '/0')], [remove(key + '/0')], [{ ...op, op: 'add' as const, value: 1 }]]) {
      expect(await withCcRemovalReadBackResets(type, patch, {}, read)).toBe(patch);
    }
    for (const declared of [key, other]) {
      expect(await withCcRemovalReadBackResets(type, [op], { [declared]: 1 }, read)).toEqual([op]);
    }
    expect(read).not.toHaveBeenCalled();
    expect(await withCcRemovalReadBackResets(type, [op], {}, async () => ({ [key]: sample(key) }))).toEqual([op]);
    expect(await withCcRemovalReadBackResets(type, [op], {}, read)).toEqual([remove(other)]);
    await expect(withCcRemovalReadBackResets(type, [op], {}, async () => { throw new Error('read failed'); })).rejects.toThrow('read failed');
  });

  it.each(['denied', 'missing', 'malformed', 'empty'])('does not send a partial patch on a %s read', async (mode) => {
    send.mockImplementation(async (command: unknown) => {
      if (!(command instanceof GetResourceCommand)) throw new Error('unexpected write');
      if (mode === 'denied') throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      if (mode === 'missing') return {};
      return { ResourceDescription: { Properties: mode === 'malformed' ? '{' : '{}' } };
    });
    await expect(new CloudControlProvider().update('Interface', 'eni-1', ENI, { SubnetId: 's' },
      { SubnetId: 's', Ipv4PrefixCount: 1 })).rejects.toThrow(/GetResource.*retry/);
    expect(send.mock.calls.some(([c]) => c instanceof UpdateResourceCommand)).toBe(false);
  });

  it.each(pairs)('restores the prior allocation, not a fresh count, for $key', async ({ type, key, other }) => {
    const [count, list] = key.endsWith('Count') ? [key, other] : [other, key];
    const original = { [count]: 1, [list]: sample(list) };
    const op = remove(key);
    const unrelated = remove('Description');
    const undo = (snapshot: Record<string, unknown> | undefined, live = original) =>
      withCcRemovalReadBackResets(type, [op, unrelated], {}, async () => live,
        { replayingState: true, restoredObservedProperties: snapshot });
    expect(await undo(original)).toEqual([unrelated]);
    expect(await undo(original, { [count]: 0, [list]: [] })).toEqual([
      unrelated, remove(count), { op: 'add', path: '/' + list, value: sample(list) },
    ]);
    expect(await undo({ [count]: 0, [list]: [] })).toEqual([op, unrelated, remove(other)]);
    for (const invalid of [undefined, { [count]: 1 }, { [list]: [{}] }, { [list]: ['***'] }]) {
      await expect(undo(invalid)).rejects.toThrow(/previous .* allocation is unknown/);
    }
  });

  it.each(['Ipv4', 'Ipv6'])('restores the exact %s prefix when replay re-adds its count', async (family) => {
    const key = family + 'PrefixCount';
    const list = family + 'Prefixes';
    const desired = { [key]: 1 };
    const old = { ...desired, [list]: sample(list) };
    const read = async () => ({ [key]: 0, [list]: [] });
    const patch = [{ op: 'add' as const, path: '/' + key, value: 1 }];
    expect(await withCcRemovalReadBackResets(ENI, patch, desired, read)).toBe(patch);
    const context = { replayingState: true, restoredObservedProperties: old };
    for (const ops of [patch, [remove(list), ...patch], [...patch, remove(list)]]) {
      expect(await withCcRemovalReadBackResets(ENI, ops, desired, read, context)).toEqual([
        remove(key), { op: 'add', path: '/' + list, value: sample(list) },
      ]);
      expect(await withCcRemovalReadBackResets(ENI, ops, desired, async () => old, context)).toEqual([]);
      expect(await withCcRemovalReadBackResets(ENI, ops, desired, read)).toBe(ops);
      const keep = vi.fn();
      expect(await withCcRemovalReadBackResets(ENI, ops, desired, read, { replayingState: true }, keep)).toEqual([]);
      expect(keep).toHaveBeenCalledWith(list, [], key);
    }
    await expect(withCcRemovalReadBackResets(ENI, patch, desired, read, { replayingState: true }))
      .rejects.toThrow('allocation is unknown');
  });

  it.each(['Ipv4', 'Ipv6'])('keeps a matching restored %s count without claiming its list when capture was off', async (family) => {
    const key = family + 'PrefixCount';
    const list = family + 'Prefixes';
    const desired = { SubnetId: 's', [key]: 1 };
    const live = { ...desired, [list]: sample(list) };
    send.mockImplementation(async (command: unknown) => {
      if (!(command instanceof GetResourceCommand)) throw new Error('unexpected write');
      return { ResourceDescription: { Properties: JSON.stringify(live) } };
    });
    for (const previous of [{ SubnetId: 's' }, { SubnetId: 's', [list]: sample(list) }]) {
      const out = await new CloudControlProvider().update('Interface', 'eni-1', ENI,
        desired, previous, { replayingState: true });
      expect(out.effectiveProperties).toEqual(desired);
      expect(out.sentNothing).toBe(true);
    }
  });

  it.each(['Ipv4PrefixCount', 'Ipv4Prefixes', 'Ipv6Addresses', 'PrivateIpAddresses'])('keeps live %s and records only declared identities without a snapshot', async (key) => {
    const pair = key === 'PrivateIpAddresses'
      ? [{ PrivateIpAddress: '192.0.2.4', Primary: true }, { PrivateIpAddress: '192.0.2.5', Primary: false }]
      : undefined;
    const list = key === 'Ipv4PrefixCount' ? 'Ipv4Prefixes' : key;
    const value = pair ?? sample(list);
    const live = { [list]: value, Id: 'eni-1' };
    send.mockImplementation(async (command: unknown) => {
      if (!(command instanceof GetResourceCommand)) throw new Error('unexpected write');
      return { ResourceDescription: { Properties: JSON.stringify(live) } };
    });
    const out = await new CloudControlProvider().update('Interface', 'eni-1', ENI,
      { SubnetId: 's' }, { SubnetId: 's', [key]: pair ?? sample(key) },
      { replayingState: true });
    expect(out.sentNothing).toBe(true);
    expect(out.effectiveProperties).toEqual(key.endsWith('Count') ? { SubnetId: 's' } : { SubnetId: 's', [list]: value });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Rollback kept'));
    expect(send.mock.calls.some(([c]) => c instanceof UpdateResourceCommand)).toBe(false);
  });

  it.each([false, true])('never adopts unrelated IPv6 addresses without a snapshot (mixed=%s)', async (mixed) => {
    const attempted = [{ Ipv6Address: '2001:db8::2' }];
    const live = { Ipv6Addresses: [{ Ipv6Address: '2001:db8::1' }, ...(mixed ? attempted : [])] };
    send.mockImplementation(async (command: unknown) => {
      if (!(command instanceof GetResourceCommand)) throw new Error('unexpected write');
      return { ResourceDescription: { Properties: JSON.stringify(live) } };
    });
    const out = await new CloudControlProvider().update('Interface', 'eni-1', ENI,
      { SubnetId: 's' }, { SubnetId: 's', Ipv6Addresses: attempted }, { replayingState: true });
    expect(out.effectiveProperties).toEqual({ SubnetId: 's' });
    expect(out.sentNothing).toBe(true);
  });

  it('skips a failed-update replay removing addresses the old record already held', async () => {
    const original = { Ipv6AddressCount: 1, Ipv6Addresses: sample('Ipv6Addresses') };
    send.mockImplementation(async (command: unknown) => {
      if (!(command instanceof GetResourceCommand)) throw new Error('unexpected write');
      return { ResourceDescription: { Properties: JSON.stringify(original) } };
    });
    const out = await new CloudControlProvider().update('Interface', 'eni-1', ENI,
      { SubnetId: 's' }, { SubnetId: 's', Ipv6Addresses: [{ Ipv6Address: '2001:db8::2' }] },
      { replayingState: true, restoredObservedProperties: original });
    expect(out.sentNothing).toBe(true);
    expect(send.mock.calls.some(([c]) => c instanceof UpdateResourceCommand)).toBe(false);
  });

  it('clears multiple families together without duplicate removes or extra reads', async () => {
    const patch = [remove('Ipv4Prefixes'), remove('Ipv6PrefixCount')];
    const read = vi.fn(async () => ({
      Ipv4PrefixCount: 1, Ipv4Prefixes: sample('Ipv4Prefixes'),
      Ipv6PrefixCount: 1, Ipv6Prefixes: sample('Ipv6Prefixes'),
    }));
    expect(await withCcRemovalReadBackResets(ENI, patch, {}, read)).toEqual([
      ...patch, remove('Ipv4PrefixCount'), remove('Ipv6Prefixes'),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    const both = [remove('Ipv4Prefixes'), remove('Ipv4PrefixCount')];
    expect(await withCcRemovalReadBackResets(ENI, both, {}, read)).toBe(both);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps address-count removals and unrelated changes separate from prefix removals', async () => {
    const patch = [remove('Ipv6AddressCount'), remove('SecondaryPrivateIpAddressCount'), remove('Description')];
    const read = vi.fn(async () => ({ Ipv6Addresses: [], PrivateIpAddresses: [] }));
    expect(await withCcRemovalReadBackResets(ENI, patch, {}, read)).toBe(patch);
    expect(read).not.toHaveBeenCalled();
  });
});
