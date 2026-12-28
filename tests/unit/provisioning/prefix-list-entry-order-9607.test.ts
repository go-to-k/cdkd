import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

// go-to-k/cdkd#9607: EC2 returns a prefix list's entries in its own order once one was put back.

const PL = 'AWS::EC2::PrefixList';
const a = { Cidr: '10.10.0.0/16', Description: 'a' };
const b = { Cidr: '10.20.0.0/16', Description: 'b' };
const list = (...Entries: unknown[]) => ({ PrefixListName: 'pl', AddressFamily: 'IPv4', Entries });
const drift = (recorded: Record<string, unknown>, live: Record<string, unknown>) =>
  calculateResourceDrift(recorded, live, { resourceType: PL }).map((change) => change.path);

describe('prefix list entries are a set (go-to-k/cdkd#9607)', () => {
  it('reads a reorder as no drift, in the revert check too', () => {
    expect(drift(list(a, b), list(b, a))).toEqual([]);
    expect(
      sentDiffPaths(list(a, b), list(b, a), ['Entries'], new CloudControlProvider(), PL, list(a, b))
    ).toEqual([]);
  });

  it.each([
    ['a removed entry', list(b)],
    ['an added entry', list(b, a, { Cidr: '10.30.0.0/16' })],
    ['a changed description, reordered', list(b, { ...a, Description: 'changed' })],
    ['a removed description', list(b, { Cidr: a.Cidr })],
    ['a changed CIDR', list(b, { ...a, Cidr: '10.11.0.0/16' })],
  ])('still reports %s', (_name, live) => {
    expect(drift(list(a, b), live)).toEqual(['Entries']);
  });
});
