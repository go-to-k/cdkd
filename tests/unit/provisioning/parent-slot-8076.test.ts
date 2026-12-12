import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8076: a parent-slot record (`AWS::EC2::VPCDHCPOptionsAssociation`,
// `AWS::WAFv2::WebACLAssociation`) whose slot a replacement overwrote under a
// new identifier. The VPC DHCP association's Cloud Control delete reset the
// slot whatever it held, and the rollback re-adopted an old record the slot no
// longer held (Cloud Control answers a read of it), both measured.

/** Cloud Control: the provider's client, through `getAwsClients`. */
const ccSend = vi.fn();
const ccClient = { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } };
/** The slot reads: an `EC2Client` / `WAFV2Client` the module builds itself. */
const slotSend = vi.fn();
const slotRegions: unknown[] = [];

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : ccClient) }),
}));

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ec2')>();
  class EC2Client {
    constructor(config: { region?: unknown }) {
      slotRegions.push(config.region);
    }
    send = slotSend;
    destroy(): void {}
  }
  return { ...actual, EC2Client };
});

vi.mock('@aws-sdk/client-wafv2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-wafv2')>();
  class WAFV2Client {
    constructor(config: { region?: unknown }) {
      slotRegions.push(config.region);
    }
    send = slotSend;
    destroy(): void {}
  }
  return { ...actual, WAFV2Client };
});

const info = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: (...a: unknown[]) => info(...a),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { probeReplacedSurvivor } from '../../../src/deployment/rollback-executor/replaced-survivor.js';
import { PARENT_SLOT_TYPES } from '../../../src/provisioning/cloud-control/parent-slot.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';

const DHCP = 'AWS::EC2::VPCDHCPOptionsAssociation';
const WAF = 'AWS::WAFv2::WebACLAssociation';
const VPC = 'vpc-0aaa';
const OLD_ID = `dopt-0old|${VPC}`;
const POOL = 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc';
const ACL_A = 'arn:aws:wafv2:us-east-1:123456789012:regional/webacl/a/1111';
const ACL_B = 'arn:aws:wafv2:us-east-1:123456789012:regional/webacl/b/2222';

const names = (send: ReturnType<typeof vi.fn>): string[] =>
  send.mock.calls.map((c) => (c[0] as object).constructor.name);

/** The slot answers `value` for any read (a VPC's DhcpOptionsId, a resource's web ACL ARN). */
function slotHolds(value: string | undefined): void {
  slotSend.mockImplementation(async (cmd: { constructor: { name: string } }) =>
    cmd.constructor.name === 'DescribeVpcsCommand'
      ? { Vpcs: [{ VpcId: VPC, DhcpOptionsId: value }] }
      : { WebACL: value === undefined ? undefined : { ARN: value } }
  );
}

beforeEach(() => {
  ccSend.mockReset();
  slotSend.mockReset();
  info.mockReset();
  slotRegions.length = 0;
  // A delete that reaches AWS: the first Cloud Control call is recorded, then refused.
  ccSend.mockImplementation(async () => {
    throw Object.assign(new Error('stop'), { name: 'StopForTest' });
  });
});

describe('Cloud Control delete of a parent-slot record', () => {
  it("leaves a VPC on another DHCP options set: the deploy's cleanup of the replaced association", async () => {
    slotHolds('dopt-0new');
    await new CloudControlProvider().delete('DhcpAssoc', OLD_ID, DHCP, {});
    expect(names(ccSend)).toEqual([]);
    expect(slotSend.mock.calls[0]![0].input).toEqual({ VpcIds: [VPC] });
    expect(slotRegions).toEqual(['us-east-1']);
    expect(String(info.mock.calls.at(-1)?.[0])).toContain(
      'DhcpAssoc: its VPC is on another DHCP options set now, so it was left as it is'
    );
  });

  it('deletes an association the VPC is still on, whichever order the identifier names', async () => {
    for (const id of [OLD_ID, `${VPC}|dopt-0old`]) {
      ccSend.mockClear();
      slotHolds('dopt-0old');
      await new CloudControlProvider().delete('DhcpAssoc', id, DHCP, {}).catch(() => undefined);
      expect(names(ccSend)).toContain('DeleteResourceCommand');
    }
  });

  it('deletes through Cloud Control when the VPC is gone (its own not-found arm decides)', async () => {
    slotSend.mockRejectedValue(Object.assign(new Error('gone'), { name: 'InvalidVpcID.NotFound' }));
    await new CloudControlProvider().delete('DhcpAssoc', OLD_ID, DHCP, {}).catch(() => undefined);
    expect(names(ccSend)).toContain('DeleteResourceCommand');
  });

  it('refuses, naming the permission, when the VPC cannot be read, and sends no delete', async () => {
    slotSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    const refused = new CloudControlProvider().delete('DhcpAssoc', OLD_ID, DHCP, {});
    // The AWS failure rides as `cause`, which the retry classifiers walk.
    await expect(refused).rejects.toMatchObject({ cause: { name: 'AccessDenied' } });
    await expect(refused).rejects.toThrow(
      /DhcpAssoc \(AWS::EC2::VPCDHCPOptionsAssociation\): cdkd could not read which DHCP options set its VPC is on \(ec2:DescribeVpcs\), so it was left as it is: .*Grant ec2:DescribeVpcs/
    );
    expect(names(ccSend)).toEqual([]);
  });

  it("leaves a resource on another web ACL, and deletes an association it is still on", async () => {
    // The handler checks this too (measured); cdkd does not rest on it.
    slotHolds(ACL_B);
    await new CloudControlProvider().delete('Assoc', `${POOL}|${ACL_A}`, WAF, {});
    expect(names(ccSend)).toEqual([]);
    expect(slotSend.mock.calls[0]![0].input).toEqual({ ResourceArn: POOL });
    await new CloudControlProvider()
      .delete('Assoc', `${POOL}|${ACL_B}`, WAF, {})
      .catch(() => undefined);
    expect(names(ccSend)).toContain('DeleteResourceCommand');
  });

  it('sends no slot read for a type outside the population', async () => {
    await new CloudControlProvider()
      .delete('Assoc', 'sg-1|vpc-1', 'AWS::EC2::SecurityGroupVpcAssociation', {})
      .catch(() => undefined);
    expect(slotSend).not.toHaveBeenCalled();
    expect(names(ccSend)).toContain('DeleteResourceCommand');
  });
});

describe('parentSlotMoved', () => {
  const moved = (id: string, type: string) =>
    new CloudControlProvider().parentSlotMoved(id, 'Assoc', type);

  it('answers for the VPC DHCP options slot', async () => {
    slotHolds('dopt-0new');
    expect(await moved(OLD_ID, DHCP)).toBe(true);
    slotHolds('dopt-0old');
    expect(await moved(OLD_ID, DHCP)).toBe(false);
    slotHolds(undefined); // a VPC reporting no options set is on `default`
    expect(await moved(`default|${VPC}`, DHCP)).toBe(false);
  });

  it("answers for a resource's web ACL slot, either identifier order", async () => {
    slotHolds(ACL_B);
    expect(await moved(`${POOL}|${ACL_A}`, WAF)).toBe(true);
    expect(await moved(`${ACL_A}|${POOL}`, WAF)).toBe(true);
    expect(await moved(`${POOL}|${ACL_B}`, WAF)).toBe(false);
    slotHolds(undefined); // nothing associated
    expect(await moved(`${POOL}|${ACL_A}`, WAF)).toBe(true);
    expect(slotSend.mock.calls[0]![0].input).toEqual({ ResourceArn: POOL });
  });

  it('a parent gone is not moved (re-creating onto it would fail); another type sends nothing', async () => {
    slotSend.mockRejectedValue(
      Object.assign(new Error('gone'), { name: 'WAFNonexistentItemException' })
    );
    expect(await moved(`${POOL}|${ACL_A}`, WAF)).toBe(false);
    slotSend.mockClear();
    expect(await moved('sg-1|vpc-1', 'AWS::EC2::SecurityGroupVpcAssociation')).toBe(false);
    expect(slotSend).not.toHaveBeenCalled();
  });

  it('covers every type in the population', () => {
    expect(Object.keys(PARENT_SLOT_TYPES).sort()).toEqual([DHCP, WAF]);
  });
});

describe("the rollback's survivor probe of a replaced parent-slot record", () => {
  function scope(oldId: string): Parameters<typeof probeReplacedSurvivor>[0] {
    const provider = new CloudControlProvider();
    return {
      op: {
        logicalId: 'DhcpAssoc',
        resourceType: DHCP,
        previousState: {
          resourceType: DHCP,
          physicalId: oldId,
          properties: { DhcpOptionsId: 'dopt-0old', VpcId: VPC },
          attributes: {},
          dependencies: [],
          provisionedBy: 'cc-api',
        },
      } as unknown as CompletedOperation,
      ctx: {
        region: 'us-east-1',
        logger: {} as never,
        providerRegistry: {
          getProviderFor: () => ({ provider }),
          getProvider: () => provider,
        } as never,
      },
      secrets: new Map(),
      isInterrupted: undefined,
    };
  }

  beforeEach(() => {
    // Cloud Control answers a read of the old identifier (measured).
    ccSend.mockImplementation(async () => ({
      ResourceDescription: { Properties: JSON.stringify({ DhcpOptionsId: 'dopt-0new', VpcId: VPC }) },
    }));
  });

  it('reports an old association the VPC is no longer on as gone, so it is re-created', async () => {
    slotHolds('dopt-0new');
    expect(await probeReplacedSurvivor(scope(OLD_ID), DHCP)).toBe('gone');
  });

  it('reports an old association the VPC is still on as it reports any survivor', async () => {
    slotHolds('dopt-0old');
    // No AWS-minted identity to compare: the #6655 unverified re-adopt.
    expect(await probeReplacedSurvivor(scope(OLD_ID), DHCP)).toBe('identity-unverified');
  });

  it('reports a slot it cannot read as slot-unread, which the replay refuses, never unknown', async () => {
    slotSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    expect(await probeReplacedSurvivor(scope(OLD_ID), DHCP)).toBe('slot-unread');
  });

  it('asks a throttled slot read again (#7269)', async () => {
    slotSend
      .mockRejectedValueOnce(Object.assign(new Error('slow down'), { name: 'RequestLimitExceeded' }))
      .mockResolvedValue({ Vpcs: [{ VpcId: VPC, DhcpOptionsId: 'dopt-0new' }] });
    expect(await probeReplacedSurvivor(scope(OLD_ID), DHCP)).toBe('gone');
    expect(slotSend).toHaveBeenCalledTimes(2);
  });
});
