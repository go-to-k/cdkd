/**
 * `AWS::EC2::VPNGatewayRoutePropagation` (go-to-k/cdkd#7236). The schema has
 * no create-only property; CloudFormation, measured against a real stack,
 * updates the route table list in place. Enabling waits out
 * `Gateway.NotAttached` (returned while the attachment reads `attaching`).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeRouteTablesCommand } from '@aws-sdk/client-ec2';

const ec2Send = vi.hoisted(() => vi.fn());
const clientRegion = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: {
      send: (cmd: unknown): unknown => ec2Send(cmd),
      config: { region: (): Promise<string> => Promise.resolve(clientRegion.value) },
    },
  }),
}));

const childLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
}));
const interrupt = vi.hoisted(() => ({ on: false }));
vi.mock('../../../../src/provisioning/interrupt-watch.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../../src/provisioning/interrupt-watch.js')
  >();
  return {
    ...actual,
    startInterruptWatch: (what: string) => ({
      isInterrupted: () => interrupt.on,
      onInterrupted: () => new actual.InterruptedWaitError(what),
      dispose: () => undefined,
    }),
  };
});

vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({ child: () => childLogger }),
}));

import {
  EC2VPNGatewayRoutePropagationProvider,
  VGW_NOT_ATTACHED_WAIT_MS,
  VGW_ROUTE_PROPAGATION_UNADDRESSABLE_SKIP_REASON,
  readRouteTableIds,
} from '../../../../src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.js';
import { hasCreatedBeforeFailure } from '../../../../src/provisioning/auxiliary-failure.js';
import { isDeleteStarted } from '../../../../src/provisioning/delete-started.js';

const TYPE = 'AWS::EC2::VPNGatewayRoutePropagation';
const VGW = 'vgw-0123456789abcdef0';
const VGW2 = 'vgw-0fedcba9876543210';

const props = (...tables: string[]) => ({ VpnGatewayId: VGW, RouteTableIds: tables });

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };
const sent = (): Cmd[] => ec2Send.mock.calls.map((c) => c[0] as Cmd);
/** Each call as `<Enable|Disable> <gateway> <table>`. */
const calls = (): string[] =>
  sent().map(
    (c) =>
      `${c.constructor.name.replace('VgwRoutePropagationCommand', '')} ${String(c.input['GatewayId'])} ${String(c.input['RouteTableId'])}`
  );
const named = (name: string): Error => Object.assign(new Error(name), { name });

class TestProvider extends EC2VPNGatewayRoutePropagationProvider {
  sleeps: number[] = [];
  onSleep?: () => void;
  protected override sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.onSleep?.();
    if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  }
}

describe('EC2VPNGatewayRoutePropagationProvider (#7236)', () => {
  let provider: TestProvider;
  beforeEach(() => {
    vi.useRealTimers();
    interrupt.on = false;
    clientRegion.value = 'us-east-1';
    ec2Send.mockResolvedValue({});
    provider = new TestProvider();
  });

  it('readRouteTableIds reads in order, de-duplicated, and refuses a malformed list', () => {
    expect(readRouteTableIds(['rtb-1', 'rtb-2', 'rtb-1'])).toEqual(['rtb-1', 'rtb-2']);
    expect(readRouteTableIds(undefined)).toEqual([]);
    expect(readRouteTableIds('rtb-1')).toBeUndefined();
    expect(readRouteTableIds(['rtb-1', ''])).toBeUndefined();
    expect(readRouteTableIds([{ Ref: 'X' }])).toBeUndefined();
  });

  describe('create', () => {
    it('enables each route table and returns an opaque per-create id', async () => {
      const r = await provider.create('Prop', TYPE, props('rtb-1', 'rtb-2'));
      expect(calls()).toEqual([`Enable ${VGW} rtb-1`, `Enable ${VGW} rtb-2`]);
      expect(r.physicalId).toMatch(/^Prop-[0-9a-f]{12}$/);
      expect(r.attributes).toEqual({});
    });

    it('refuses a missing gateway, a malformed or empty table list, before any call', async () => {
      await expect(provider.create('Prop', TYPE, { RouteTableIds: ['rtb-1'] })).rejects.toThrow(
        /VpnGatewayId is required/
      );
      await expect(
        provider.create('Prop', TYPE, { VpnGatewayId: VGW, RouteTableIds: 'rtb-1' })
      ).rejects.toThrow(/not a list of route table ids/);
      await expect(provider.create('Prop', TYPE, props())).rejects.toThrow(
        /RouteTableIds is required/
      );
      expect(ec2Send).not.toHaveBeenCalled();
    });

    /**
     * Answers each Enable from `enables` in turn (an Error rejects) and every
     * DescribeVpnGateways with the attachment `states`.
     */
    const answer = (enables: Array<Error | object>, states: string[]): void => {
      let i = 0;
      ec2Send.mockImplementation((cmd: Cmd) => {
        if (cmd.constructor.name === 'DescribeVpnGatewaysCommand') {
          return Promise.resolve({
            VpnGateways: [{ VpcAttachments: states.map((State) => ({ State, VpcId: 'vpc-1' })) }],
          });
        }
        const next = enables[Math.min(i++, enables.length - 1)]!;
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      });
    };
    const enables = (): string[] => calls().filter((c) => c.startsWith('Enable'));

    it.each([[['attaching']], [['attached']], [[]], [['detached', 'attaching']]])(
      'waits out Gateway.NotAttached while an attachment can arrive (%j), then enables',
      async (states) => {
        answer([named('Gateway.NotAttached'), named('Gateway.NotAttached'), {}], states);
        await provider.create('Prop', TYPE, props('rtb-1'));
        expect(enables()).toEqual([`Enable ${VGW} rtb-1`, `Enable ${VGW} rtb-1`, `Enable ${VGW} rtb-1`]);
        expect(provider.sleeps).toEqual([2000, 4000]);
      }
    );

    it.each([[['detached']], [['detaching']]])(
      'fails at once on Gateway.NotAttached when the gateway is %j (no wait)',
      async (states) => {
        answer([named('Gateway.NotAttached')], states);
        await expect(provider.create('Prop', TYPE, props('rtb-1'))).rejects.toThrow(
          /Failed to create VPNGatewayRoutePropagation Prop/
        );
        expect(enables()).toHaveLength(1);
        expect(provider.sleeps).toEqual([]);
      }
    );

    it('keeps waiting when the gateway read fails (the bounded wait decides)', async () => {
      let i = 0;
      ec2Send.mockImplementation((cmd: Cmd) =>
        cmd.constructor.name === 'DescribeVpnGatewaysCommand'
          ? Promise.reject(named('RequestLimitExceeded'))
          : i++ === 0
            ? Promise.reject(named('Gateway.NotAttached'))
            : Promise.resolve({})
      );
      await provider.create('Prop', TYPE, props('rtb-1'));
      expect(provider.sleeps).toEqual([2000]);
    });

    it('ends the Gateway.NotAttached wait on Ctrl-C, before any sleep', async () => {
      interrupt.on = true;
      answer([named('Gateway.NotAttached')], ['attaching']);
      await expect(provider.create('Prop', TYPE, props('rtb-1'))).rejects.toThrow(/interrupt/i);
      expect(enables()).toHaveLength(1);
      expect(provider.sleeps).toEqual([]);
    });

    it('ends the wait on a Ctrl-C that lands during the sleep, before the next Enable', async () => {
      answer([named('Gateway.NotAttached')], ['attaching']);
      provider.onSleep = () => {
        interrupt.on = true;
      };
      await expect(provider.create('Prop', TYPE, props('rtb-1'))).rejects.toThrow(/interrupt/i);
      expect(enables()).toHaveLength(1);
      expect(provider.sleeps).toEqual([2000]);
    });

    it('gives up on Gateway.NotAttached once the wait budget is spent', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      answer([named('Gateway.NotAttached')], ['attaching']);
      await expect(provider.create('Prop', TYPE, props('rtb-1'))).rejects.toThrow(
        /Failed to create VPNGatewayRoutePropagation Prop/
      );
      const waited = provider.sleeps.reduce((a, b) => a + b, 0);
      expect(waited).toBeGreaterThanOrEqual(VGW_NOT_ATTACHED_WAIT_MS);
      expect(waited).toBeLessThan(VGW_NOT_ATTACHED_WAIT_MS + 10000);
    });

    it('does not retry another error, and marks a failure after an enable as created-before-failure', async () => {
      ec2Send
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(named('InvalidRouteTableID.NotFound'));
      const err = await provider
        .create('Prop', TYPE, props('rtb-1', 'rtb-2'))
        .catch((e: unknown) => e);
      expect(ec2Send).toHaveBeenCalledTimes(2);
      expect(provider.sleeps).toEqual([]);
      expect(hasCreatedBeforeFailure(err)).toBe(true);
    });
  });

  describe('update', () => {
    it('enables added tables before disabling removed ones', async () => {
      const r = await provider.update(
        'Prop',
        'Prop-1',
        TYPE,
        props('rtb-1', 'rtb-3'),
        props('rtb-1', 'rtb-2')
      );
      expect(calls()).toEqual([`Enable ${VGW} rtb-3`, `Disable ${VGW} rtb-2`]);
      expect(r).toEqual({ physicalId: 'Prop-1', wasReplaced: false, attributes: {} });
    });

    it('moves every table to a changed gateway: enable the new, then disable the old', async () => {
      await provider.update(
        'Prop',
        'Prop-1',
        TYPE,
        { VpnGatewayId: VGW2, RouteTableIds: ['rtb-1'] },
        props('rtb-1', 'rtb-2')
      );
      expect(calls()).toEqual([
        `Enable ${VGW2} rtb-1`,
        `Disable ${VGW} rtb-1`,
        `Disable ${VGW} rtb-2`,
      ]);
    });

    it('sends nothing for an unchanged list', async () => {
      await provider.update('Prop', 'Prop-1', TYPE, props('rtb-2', 'rtb-1'), props('rtb-1', 'rtb-2'));
      expect(ec2Send).not.toHaveBeenCalled();
    });

    it('refuses a malformed desired list before any call', async () => {
      await expect(
        provider.update(
          'Prop',
          'Prop-1',
          TYPE,
          { VpnGatewayId: VGW, RouteTableIds: 'rtb-1' },
          props('rtb-1')
        )
      ).rejects.toThrow(/not a list of route table ids/);
      expect(ec2Send).not.toHaveBeenCalled();
    });

    it('meets an unusable record with enables alone, and warns', async () => {
      await provider.update('Prop', 'Prop-1', TYPE, props('rtb-1'), {
        VpnGatewayId: VGW,
        RouteTableIds: 'junk',
      });
      expect(calls()).toEqual([`Enable ${VGW} rtb-1`]);
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('only the template'));
    });

    it('meets a record without a gateway with enables alone (never a Disable without one)', async () => {
      await provider.update('Prop', 'Prop-1', TYPE, props('rtb-2'), { RouteTableIds: ['rtb-1'] });
      expect(calls()).toEqual([`Enable ${VGW} rtb-2`]);
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('only the template'));
    });

    it('refuses a client in another region than the record before any call', async () => {
      clientRegion.value = 'eu-west-1';
      await expect(
        provider.update('Prop', 'Prop-1', TYPE, props('rtb-2'), props('rtb-1'), {
          expectedRegion: 'us-east-1',
        })
      ).rejects.toThrow();
      expect(ec2Send).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('disables each recorded table; a table that is gone counts as done', async () => {
      ec2Send.mockResolvedValueOnce({}).mockRejectedValueOnce(named('InvalidRouteTableID.NotFound'));
      const r = await provider.delete('Prop', 'Prop-1', TYPE, props('rtb-1', 'rtb-2'), {
        expectedRegion: 'us-east-1',
      });
      expect(r).toBeUndefined();
      expect(calls()).toEqual([`Disable ${VGW} rtb-1`, `Disable ${VGW} rtb-2`]);
    });

    it('refuses a client in another region than the record before any call', async () => {
      clientRegion.value = 'eu-west-1';
      await expect(
        provider.delete('Prop', 'Prop-1', TYPE, props('rtb-1'), { expectedRegion: 'us-east-1' })
      ).rejects.toThrow();
      expect(ec2Send).not.toHaveBeenCalled();
    });

    it('skips, keeping the record, when the record addresses nothing', async () => {
      for (const bag of [undefined, { RouteTableIds: ['rtb-1'] }, { VpnGatewayId: VGW, RouteTableIds: 'x' }]) {
        expect(await provider.delete('Prop', 'Prop-1', TYPE, bag)).toEqual({
          outcome: 'skipped',
          reason: VGW_ROUTE_PROPAGATION_UNADDRESSABLE_SKIP_REASON,
        });
      }
      expect(ec2Send).not.toHaveBeenCalled();
    });

    it('marks a failure after a disable as delete-started', async () => {
      ec2Send.mockResolvedValueOnce({}).mockRejectedValueOnce(named('UnauthorizedOperation'));
      const err = await provider
        .delete('Prop', 'Prop-1', TYPE, props('rtb-1', 'rtb-2'))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(isDeleteStarted(err)).toBe(true);
    });
  });

  describe('readCurrentState', () => {
    it('reports the recorded tables that still propagate the gateway', async () => {
      ec2Send
        .mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [{ GatewayId: VGW }] }] })
        .mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [{ GatewayId: VGW2 }] }] })
        .mockRejectedValueOnce(named('InvalidRouteTableID.NotFound'));
      const r = await provider.readCurrentState(
        'Prop-1',
        'Prop',
        TYPE,
        props('rtb-1', 'rtb-2', 'rtb-3')
      );
      expect(r).toEqual({ VpnGatewayId: VGW, RouteTableIds: ['rtb-1'] });
      expect(sent()[0]).toBeInstanceOf(DescribeRouteTablesCommand);
      expect(sent().map((c) => c.input['RouteTableIds'])).toEqual([['rtb-1'], ['rtb-2'], ['rtb-3']]);
    });

    it('cannot tell without a usable record', async () => {
      expect(await provider.readCurrentState('Prop-1', 'Prop', TYPE, undefined)).toBeUndefined();
      expect(ec2Send).not.toHaveBeenCalled();
    });

    it('round-trips through update: a propagation disabled out of band is enabled again', async () => {
      ec2Send
        .mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [{ GatewayId: VGW }] }] })
        .mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [] }] });
      const recorded = props('rtb-1', 'rtb-2');
      const live = (await provider.readCurrentState('Prop-1', 'Prop', TYPE, recorded)) as Record<
        string,
        unknown
      >;
      ec2Send.mockClear();
      await provider.update('Prop', 'Prop-1', TYPE, recorded, live);
      expect(calls()).toEqual([`Enable ${VGW} rtb-2`]);
    });
  });

  describe('import', () => {
    const input = (knownPhysicalId?: string) => ({
      logicalId: 'Prop',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: props('rtb-1'),
      ...(knownPhysicalId ? { knownPhysicalId } : {}),
    });

    it('adopts an explicit id when every table propagates the gateway', async () => {
      ec2Send.mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [{ GatewayId: VGW }] }] });
      expect(await provider.import(input('cfn-id'))).toEqual({ physicalId: 'cfn-id', attributes: {} });
    });

    it('returns null when only some of the tables propagate', async () => {
      ec2Send
        .mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [{ GatewayId: VGW }] }] })
        .mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [] }] });
      expect(
        await provider.import({ ...input('cfn-id'), properties: props('rtb-1', 'rtb-2') })
      ).toBeNull();
    });

    it('returns null when a table does not propagate, or no id is given', async () => {
      ec2Send.mockResolvedValueOnce({ RouteTables: [{ PropagatingVgws: [] }] });
      expect(await provider.import(input('cfn-id'))).toBeNull();
      expect(await provider.import(input())).toBeNull();
    });
  });
});
