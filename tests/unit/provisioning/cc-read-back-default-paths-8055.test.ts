import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const TYPE = 'AWS::VpcLattice::ServiceNetworkVpcAssociation';
// The Cloud Control read model of an association created with
// `PrivateDnsEnabled: true` and no `DnsOptions`, measured 2026-12-11
// (go-to-k/cdkd#8055). `UpdateServiceNetworkVpcAssociation` refused every
// patch that left this `DnsOptions` in place but a tag change.
const LIVE = {
  Arn: 'arn:aws:vpc-lattice:us-east-1:111111111111:servicenetworkvpcassociation/snva-1',
  Id: 'snva-1',
  ServiceNetworkId: 'sn-1',
  VpcId: 'vpc-1',
  Status: 'ACTIVE',
  PrivateDnsEnabled: true,
  DnsOptions: {
    PrivateDnsSpecifiedDomains: ['*'],
    PrivateDnsPreference: 'VERIFIED_DOMAINS_ONLY',
  },
  SecurityGroupIds: ['sg-1'],
  Tags: [],
};
const TEMPLATE = {
  ServiceNetworkIdentifier: 'sn-1',
  VpcIdentifier: 'vpc-1',
  PrivateDnsEnabled: true,
  SecurityGroupIds: ['sg-1'],
};
const SG_CHANGE: JsonPatchOp[] = [{ op: 'replace', path: '/SecurityGroupIds', value: ['sg-2'] }];
const REMOVE_DNS_OPTIONS: JsonPatchOp = { op: 'remove', path: '/DnsOptions' };
const REMOVE_DOMAINS: JsonPatchOp = {
  op: 'remove',
  path: '/DnsOptions/PrivateDnsSpecifiedDomains',
};

describe('withCcReadBackDefaultRemovals: VPC Lattice association DnsOptions (go-to-k/cdkd#8055)', () => {
  it('removes the undeclared DnsOptions once, never its domains under it as well', () => {
    expect(withCcReadBackDefaultRemovals(TYPE, SG_CHANGE, TEMPLATE, LIVE)).toEqual([
      ...SG_CHANGE,
      REMOVE_DNS_OPTIONS,
    ]);
  });

  it('removes the undeclared DnsOptions beside turning private DNS off', () => {
    const off: JsonPatchOp[] = [{ op: 'replace', path: '/PrivateDnsEnabled', value: false }];
    expect(
      withCcReadBackDefaultRemovals(TYPE, off, { ...TEMPLATE, PrivateDnsEnabled: false }, LIVE)
    ).toEqual([...off, REMOVE_DNS_OPTIONS]);
  });

  it('removes only the read-back domains when the template declares a preference without them', () => {
    const declared = { ...TEMPLATE, DnsOptions: { PrivateDnsPreference: 'VERIFIED_DOMAINS_ONLY' } };
    expect(withCcReadBackDefaultRemovals(TYPE, SG_CHANGE, declared, LIVE)).toEqual([
      ...SG_CHANGE,
      REMOVE_DOMAINS,
    ]);
  });

  it('sends declared domains as written', () => {
    const declared = {
      ...TEMPLATE,
      DnsOptions: {
        PrivateDnsPreference: 'SPECIFIED_DOMAINS_ONLY',
        PrivateDnsSpecifiedDomains: ['example.com'],
      },
    };
    const live = { ...LIVE, DnsOptions: declared.DnsOptions };
    expect(withCcReadBackDefaultRemovals(TYPE, SG_CHANGE, declared, live)).toBe(SG_CHANGE);
  });

  it("leaves a template's own DnsOptions change to the generator's op", () => {
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/DnsOptions', value: { PrivateDnsPreference: 'ALL_DOMAINS' } },
    ];
    expect(
      withCcReadBackDefaultRemovals(
        TYPE,
        patch,
        { ...TEMPLATE, DnsOptions: { PrivateDnsPreference: 'ALL_DOMAINS' } },
        LIVE
      )
    ).toBe(patch);
  });

  it("drift --revert: removes the snapshot's domains beside VERIFIED_DOMAINS_ONLY", () => {
    expect(withCcReadBackDefaultRemovals(TYPE, SG_CHANGE, LIVE, LIVE, true)).toEqual([
      ...SG_CHANGE,
      REMOVE_DOMAINS,
    ]);
  });

  it('drift --revert: prunes the domains from a restored DnsOptions beside ALL_DOMAINS', () => {
    const restore: JsonPatchOp[] = [
      {
        op: 'replace',
        path: '/DnsOptions',
        value: { PrivateDnsPreference: 'ALL_DOMAINS', PrivateDnsSpecifiedDomains: ['*'] },
      },
    ];
    const desired = { ...LIVE, DnsOptions: restore[0]!.value as Record<string, unknown> };
    expect(withCcReadBackDefaultRemovals(TYPE, restore, desired, LIVE, true)).toEqual([
      { op: 'replace', path: '/DnsOptions', value: { PrivateDnsPreference: 'ALL_DOMAINS' } },
    ]);
  });

  it('drift --revert: keeps domains beside a preference that takes them', () => {
    const dns = {
      PrivateDnsPreference: 'VERIFIED_DOMAINS_AND_SPECIFIED_DOMAINS',
      PrivateDnsSpecifiedDomains: ['*'],
    };
    const live = { ...LIVE, DnsOptions: dns };
    expect(withCcReadBackDefaultRemovals(TYPE, SG_CHANGE, live, live, true)).toBe(SG_CHANGE);
  });

  it('a private-DNS-off association (DnsOptions {}) gets only the empty block removed', () => {
    const live = { ...LIVE, PrivateDnsEnabled: false, DnsOptions: {} };
    const desired = { ...TEMPLATE, PrivateDnsEnabled: false };
    expect(withCcReadBackDefaultRemovals(TYPE, SG_CHANGE, desired, live)).toEqual([
      ...SG_CHANGE,
      REMOVE_DNS_OPTIONS,
    ]);
  });
});

describe('CloudControlProvider.update wiring: VPC Lattice association (go-to-k/cdkd#8055)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(LIVE) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it('sends a security-group change without the read-back DnsOptions', async () => {
    await new CloudControlProvider()
      .update('SnVpc', LIVE.Arn, TYPE, { ...TEMPLATE, SecurityGroupIds: ['sg-2'] }, TEMPLATE)
      .catch(() => undefined);

    expect(mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand)).toHaveLength(1);
    expect(sentPatch).toContainEqual(REMOVE_DNS_OPTIONS);
    expect(sentPatch).not.toContainEqual(REMOVE_DOMAINS);
  });
});
