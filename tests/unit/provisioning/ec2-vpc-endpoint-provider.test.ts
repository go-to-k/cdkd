/**
 * `EC2VPCEndpointProvider` (go-to-k/cdkd#6939): the SDK route for
 * `AWS::EC2::VPCEndpoint`, whose point is `--no-wait` returning once
 * `CreateVpcEndpoint` answers. Pins the create input, the `available` wait and
 * its skip, the attribute map (`DnsEntries` as `<hosted zone>:<name>`), the
 * `ModifyVpcEndpoint` diff, the delete's `Unsuccessful` handling and its
 * gone-wait, and the drift / import reads.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import fc from 'fast-check';
import {
  CreateTagsCommand,
  CreateVpcEndpointCommand,
  DeleteTagsCommand,
  DeleteVpcEndpointsCommand,
  DescribeVpcEndpointsCommand,
  ModifyVpcEndpointCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.hoisted(() => vi.fn());
const mockRegion = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ ec2: { send: mockSend, config: { region: mockRegion } } }),
}));

import { EC2VPCEndpointProvider } from '../../../src/provisioning/providers/ec2-vpc-endpoint-provider.js';
import { VERBOSE_POINTER } from '../../../src/utils/aws-failure-text.js';
import { hasCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  withDeferredReadinessScope,
  type DeferredReadinessScope,
} from '../../../src/provisioning/deferred-readiness.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::EC2::VPCEndpoint';
const ID = 'vpce-0123456789abcdef0';
const CREATED = new Date('2026-11-24T14:28:20.570Z');

const endpoint = (fields: Record<string, unknown> = {}) => ({
  VpcEndpointId: ID,
  VpcEndpointType: 'Interface',
  VpcId: 'vpc-1',
  ServiceName: 'com.amazonaws.us-east-1.secretsmanager',
  State: 'pending',
  SubnetIds: ['subnet-a'],
  Groups: [{ GroupId: 'sg-1', GroupName: 'default' }],
  RouteTableIds: [],
  IpAddressType: 'ipv4',
  DnsOptions: { DnsRecordIpType: 'ipv4' },
  PrivateDnsEnabled: false,
  NetworkInterfaceIds: ['eni-1'],
  DnsEntries: [
    { DnsName: 'vpce-1.secretsmanager.us-east-1.vpce.amazonaws.com', HostedZoneId: 'Z7HUB' },
  ],
  CreationTimestamp: CREATED,
  PolicyDocument: '{"Statement":[{"Action":"*","Effect":"Allow","Principal":"*","Resource":"*"}]}',
  Tags: [],
  ...fields,
});
const described = (fields: Record<string, unknown> = {}) => ({ VpcEndpoints: [endpoint(fields)] });
const notFound = () =>
  Object.assign(new Error('The Vpc Endpoint Id does not exist'), {
    name: 'InvalidVpcEndpointId.NotFound',
  });

const interfaceProps = (extra: Record<string, unknown> = {}) => ({
  VpcId: 'vpc-1',
  ServiceName: 'com.amazonaws.us-east-1.secretsmanager',
  VpcEndpointType: 'Interface',
  SubnetIds: ['subnet-a'],
  SecurityGroupIds: ['sg-1'],
  ...extra,
});

function provider(): EC2VPCEndpointProvider {
  const p = new EC2VPCEndpointProvider();
  p.endpointWait.sleep = () => Promise.resolve();
  return p;
}
const sent = <T>(ctor: new (...args: never[]) => T): T[] =>
  mockSend.mock.calls.map((c) => c[0]).filter((c): c is T => c instanceof ctor);

describe('EC2VPCEndpointProvider (#6939)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockRegion.mockReset();
    mockRegion.mockResolvedValue('us-east-1');
    delete process.env['CDKD_NO_WAIT'];
  });
  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  describe('create', () => {
    it('sends the declared members, waits for available and records the attributes', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateVpcEndpointCommand) return Promise.resolve({ VpcEndpoint: endpoint() });
        return Promise.resolve(described({ State: 'available' }));
      });
      const result = await provider().create(
        'Endpoint',
        TYPE,
        interfaceProps({
          PolicyDocument: { Statement: [{ Effect: 'Allow', Principal: '*', Action: '*', Resource: '*' }] },
          DnsOptions: { DnsRecordIpType: 'ipv4', PrivateDnsOnlyForInboundResolverEndpoint: 'AllResolvers' },
          Tags: [{ Key: 'team', Value: 'a' }],
        })
      );
      const [create] = sent(CreateVpcEndpointCommand);
      expect(create!.input).toMatchObject({
        VpcId: 'vpc-1',
        VpcEndpointType: 'Interface',
        SubnetIds: ['subnet-a'],
        SecurityGroupIds: ['sg-1'],
        // CloudFormation's default for an absent PrivateDnsEnabled.
        PrivateDnsEnabled: false,
        PolicyDocument:
          '{"Statement":[{"Effect":"Allow","Principal":"*","Action":"*","Resource":"*"}]}',
        DnsOptions: { DnsRecordIpType: 'ipv4', PrivateDnsOnlyForInboundResolverEndpoint: false },
        TagSpecifications: [{ ResourceType: 'vpc-endpoint', Tags: [{ Key: 'team', Value: 'a' }] }],
      });
      expect(create!.input.ClientToken).toEqual(expect.any(String));
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(1);
      expect(result).toEqual({
        physicalId: ID,
        attributes: {
          Id: ID,
          CreationTimestamp: '2026-11-24T14:28:20.570Z',
          DnsEntries: ['Z7HUB:vpce-1.secretsmanager.us-east-1.vpce.amazonaws.com'],
          NetworkInterfaceIds: ['eni-1'],
        },
      });
    });

    it('returns on the create answer under --no-wait, its network attributes recorded', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({ VpcEndpoint: endpoint() });
      const result = await provider().create('Endpoint', TYPE, interfaceProps());
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(result.attributes).toMatchObject({
        DnsEntries: ['Z7HUB:vpce-1.secretsmanager.us-east-1.vpce.amazonaws.com'],
        NetworkInterfaceIds: ['eni-1'],
      });
    });

    it('sends no PrivateDnsEnabled for a Gateway endpoint that declares none', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        VpcEndpoint: endpoint({ VpcEndpointType: 'Gateway', DnsEntries: [], NetworkInterfaceIds: [] }),
      });
      const result = await provider().create('Endpoint', TYPE, {
        VpcId: 'vpc-1',
        ServiceName: 'com.amazonaws.us-east-1.s3',
        RouteTableIds: ['rtb-1'],
      });
      const [create] = sent(CreateVpcEndpointCommand);
      expect(create!.input.PrivateDnsEnabled).toBeUndefined();
      expect(create!.input.RouteTableIds).toEqual(['rtb-1']);
      expect(result.attributes).toMatchObject({ DnsEntries: [], NetworkInterfaceIds: [] });
    });

    it('refuses a malformed id list before any call', async () => {
      await expect(
        provider().create('Endpoint', TYPE, interfaceProps({ SubnetIds: 'subnet-a' }))
      ).rejects.toThrow(/SubnetIds must be a list of ids/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('fails on a failed endpoint, marked as created so the rollback deletes it', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateVpcEndpointCommand) return Promise.resolve({ VpcEndpoint: endpoint() });
        return Promise.resolve(described({ State: 'failed' }));
      });
      const error = await provider()
        .create('Endpoint', TYPE, interfaceProps())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(String(error)).toMatch(/is failed, so it will not become available/);
      expect(hasCreatedBeforeFailure(error)).toBe(true);
    });

    it('keeps the LastError text out of a failed-endpoint message, code in it, text at debug (go-to-k/cdkd#7864)', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateVpcEndpointCommand) return Promise.resolve({ VpcEndpoint: endpoint() });
        return Promise.resolve(
          described({ State: 'failed', LastError: { Code: 'Client.Foo', Message: 'aws-reason-7864' } })
        );
      });
      const p = provider();
      const debug = vi.spyOn((p as unknown as { logger: { debug: (m: string) => void } }).logger, 'debug');
      const error = await p.create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).not.toContain('aws-reason-7864');
      expect((error as Error).message).toContain('Client.Foo');
      expect((error as Error).message).toContain(VERBOSE_POINTER);
      expect(debug.mock.calls.map((c) => String(c[0])).join('\n')).toContain('aws-reason-7864');
    });

    it('prints a code-only LastError code, with no pointer to an empty reason (go-to-k/cdkd#7864)', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateVpcEndpointCommand) return Promise.resolve({ VpcEndpoint: endpoint() });
        return Promise.resolve(described({ State: 'failed', LastError: { Code: 'Client.Foo' } }));
      });
      const error = await provider().create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
      expect((error as Error).message).toContain('(LastError Client.Foo)');
      expect((error as Error).message).not.toContain(VERBOSE_POINTER);
    });

    it('keeps polling through a not-yet-listed id and a throttle', async () => {
      const replies: unknown[] = [
        Promise.reject(notFound()),
        Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })),
        Promise.resolve(described({ State: 'available' })),
      ];
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateVpcEndpointCommand) return Promise.resolve({ VpcEndpoint: endpoint() });
        return replies.shift();
      });
      const result = await provider().create('Endpoint', TYPE, interfaceProps());
      expect(result.physicalId).toBe(ID);
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(3);
    });
  });

  describe('update', () => {
    it('diffs the id lists and changes the policy and private DNS in one ModifyVpcEndpoint, then waits', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DescribeVpcEndpointsCommand) {
          return Promise.resolve(described({ State: 'available' }));
        }
        return Promise.resolve({});
      });
      await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({
          SubnetIds: ['subnet-a', 'subnet-b'],
          SecurityGroupIds: ['sg-2'],
          PolicyDocument: { Statement: [] },
          PrivateDnsEnabled: true,
        }),
        interfaceProps({
          PolicyDocument: '{"Statement":[{"Effect":"Allow"}]}',
          PrivateDnsEnabled: false,
        })
      );
      const [modify] = sent(ModifyVpcEndpointCommand);
      expect(modify!.input).toEqual({
        VpcEndpointId: ID,
        AddSubnetIds: ['subnet-b'],
        AddSecurityGroupIds: ['sg-2'],
        RemoveSecurityGroupIds: ['sg-1'],
        PolicyDocument: '{"Statement":[]}',
        PrivateDnsEnabled: true,
      });
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(2);
    });

    it('resets a removed policy and keeps a removed private DNS (CloudFormation behavior, #7538)', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(
          cmd instanceof DescribeVpcEndpointsCommand
            ? described({ State: 'available', PrivateDnsEnabled: true })
            : {}
        )
      );
      await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps(),
        interfaceProps({ PolicyDocument: { Statement: [] }, PrivateDnsEnabled: true })
      );
      expect(sent(ModifyVpcEndpointCommand)[0]!.input).toEqual({
        VpcEndpointId: ID,
        ResetPolicy: true,
      });
    });

    describe('PrivateDnsEnabled removal keeps the live value (#7538)', () => {
      const answer = (live: boolean) =>
        mockSend.mockImplementation((cmd: unknown) =>
          Promise.resolve(
            cmd instanceof DescribeVpcEndpointsCommand
              ? described({ State: 'available', PrivateDnsEnabled: live })
              : {}
          )
        );

      it.each([true, false])('a template removal of %s sends no ModifyVpcEndpoint', async (had) => {
        answer(had);
        const p = provider();
        const warn = vi.spyOn((p as unknown as { logger: { warn: () => void } }).logger, 'warn');
        await p.update('Endpoint', ID, TYPE, interfaceProps(), interfaceProps({ PrivateDnsEnabled: had }));
        expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
      });

      it('a template removal sends nothing even with an observed snapshot outside a rollback', async () => {
        answer(true);
        await provider().update(
          'Endpoint',
          ID,
          TYPE,
          interfaceProps(),
          interfaceProps({ PrivateDnsEnabled: true }),
          { restoredObservedProperties: { PrivateDnsEnabled: false } }
        );
        expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
      });

      it.each([
        [true, true, false],
        [true, false, true],
        [false, true, true],
        [false, false, false],
      ])(
        're-declaring %s over a record without it, live %s, sends a change only when they differ (%s)',
        async (want, live, sends) => {
          answer(live);
          await provider().update(
            'Endpoint',
            ID,
            TYPE,
            interfaceProps({ PrivateDnsEnabled: want }),
            interfaceProps()
          );
          const modifies = sent(ModifyVpcEndpointCommand);
          expect(modifies.map((m) => m.input.PrivateDnsEnabled)).toEqual(sends ? [want] : []);
        }
      );

      it.each([
        [false, true],
        [true, false],
      ])(
        'a rollback revert puts back the observed pre-deploy %s over the failed deploy\'s %s',
        async (observed, failed) => {
          answer(failed);
          await provider().update(
            'Endpoint',
            ID,
            TYPE,
            interfaceProps(),
            interfaceProps({ PrivateDnsEnabled: failed }),
            { replayingState: true, restoredObservedProperties: { PrivateDnsEnabled: observed } }
          );
          expect(sent(ModifyVpcEndpointCommand)[0]!.input).toEqual({
            VpcEndpointId: ID,
            PrivateDnsEnabled: observed,
          });
        }
      );

      it('a rollback revert sends nothing when the snapshot equals the failed deploy value', async () => {
        answer(true);
        await provider().update(
          'Endpoint',
          ID,
          TYPE,
          interfaceProps(),
          interfaceProps({ PrivateDnsEnabled: true }),
          { replayingState: true, restoredObservedProperties: { PrivateDnsEnabled: true } }
        );
        expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
      });

      it('a rollback revert sends nothing when the failed deploy declared none', async () => {
        answer(true);
        await provider().update('Endpoint', ID, TYPE, interfaceProps(), interfaceProps(), {
          replayingState: true,
          restoredObservedProperties: { PrivateDnsEnabled: false },
        });
        expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
      });

      it.each([
        ['no snapshot', undefined],
        ['a snapshot without the flag', {}],
        ['a redacted reading', { PrivateDnsEnabled: '***' }],
      ])('a rollback revert with %s keeps the live value and warns', async (_name, snapshot) => {
        answer(true);
        const p = provider();
        const warn = vi.spyOn((p as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn');
        await p.update('Endpoint', ID, TYPE, interfaceProps(), interfaceProps({ PrivateDnsEnabled: true }), {
          replayingState: true,
          restoredObservedProperties: snapshot,
        });
        expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/declares no PrivateDnsEnabled .* Declare PrivateDnsEnabled to set it/)
        );
      });
    });

    it('under --no-wait leaves out the network attributes of a still-pending endpoint', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      let state = 'available';
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DescribeVpcEndpointsCommand) {
          return Promise.resolve(described({ State: state }));
        }
        state = 'pending';
        return Promise.resolve({});
      });
      const result = await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({ SubnetIds: ['subnet-a', 'subnet-b'] }),
        interfaceProps()
      );
      expect(sent(ModifyVpcEndpointCommand)).toHaveLength(1);
      expect(result.attributes).toEqual({ Id: ID, CreationTimestamp: '2026-11-24T14:28:20.570Z' });
    });

    // EC2 drops an id added back while the endpoint still applies its removal (go-to-k/cdkd#9372).
    it.each([
      ['a subnet', 'SubnetIds', 'AddSubnetIds'],
      ['a security group', 'SecurityGroupIds', 'AddSecurityGroupIds'],
      ['a route table', 'RouteTableIds', 'AddRouteTableIds'],
    ])('adds %s only once the endpoint left pending, --no-wait too', async (_what, key, addKey) => {
      for (const noWait of ['true', undefined]) {
        mockSend.mockReset();
        if (noWait) process.env['CDKD_NO_WAIT'] = noWait;
        else delete process.env['CDKD_NO_WAIT'];
        const states = ['pending', 'pending', 'available'];
        const atSend: Array<string | undefined> = [];
        mockSend.mockImplementation(async (command: { input: Record<string, unknown> }) => {
          if (command instanceof ModifyVpcEndpointCommand) {
            atSend.push(states[0]);
            expect(command.input[addKey]).toEqual(['id-b']);
            return {};
          }
          const State = states.length > 1 ? states.shift() : states[0];
          return described({ State });
        });
        await provider().update('Ep', ID, TYPE, { [key]: ['id-a', 'id-b'] }, { [key]: ['id-a'] });
        expect(atSend).toEqual(['available']);
      }
    });

    it.each([
      ['after a wait', ['pending', 'pending', 'available']],
      ['at the first read', ['available']],
    ])('adds nothing after a Ctrl-C during the read that shows it available, %s', async (_w, answers) => {
      disarmInterruptWatchForTests();
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      interruptWatchTestSeam.forceQuit = () => undefined;
      const command = startInterruptWatch('test');
      try {
        const states = [...answers];
        mockSend.mockReset();
        mockSend.mockImplementation(async (command: unknown) => {
          if (command instanceof ModifyVpcEndpointCommand) return {};
          const State = states.length > 1 ? states.shift() : states[0];
          if (State === 'available') process.emit('SIGINT');
          return described({ State });
        });
        const error = await provider()
          .update('Ep', ID, TYPE, { SubnetIds: ['a', 'b'] }, { SubnetIds: ['a'] })
          .catch((e: unknown) => e);
        expect(isInterruptedWaitError(error)).toBe(true);
        const sent = mockSend.mock.calls.map(([command]) => command as unknown);
        expect(sent.some((c) => c instanceof ModifyVpcEndpointCommand)).toBe(false);
      } finally {
        command.dispose();
        disarmInterruptWatchForTests();
        delete interruptWatchTestSeam.commandOwnsInterrupts;
        delete interruptWatchTestSeam.forceQuit;
      }
    });

    // The property twin of RecordIsLive in specs/tla/pending-id-add.
    it('leaves the last recorded subnets on the endpoint, whatever the timing', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.boolean(),
          fc.array(fc.nat({ max: 4 }), { minLength: 1, maxLength: 5 }),
          async (noWait, gaps) => {
            if (noWait) process.env['CDKD_NO_WAIT'] = 'true';
            else delete process.env['CDKD_NO_WAIT'];
            let live = ['id-a', 'id-b'];
            let busy = 0;
            let removing: string[] = [];
            const tick = (): void => {
              if (busy > 0 && --busy === 0) removing = [];
            };
            mockSend.mockReset();
            mockSend.mockImplementation(async (command: { input: Record<string, unknown> }) => {
              if (command instanceof ModifyVpcEndpointCommand) {
                const { AddSubnetIds: add = [], RemoveSubnetIds: remove = [] } = command.input;
                live = [
                  ...live.filter((id) => !remove.includes(id)),
                  ...add.filter((id) => !removing.includes(id)),
                ];
                if (remove.length > 0) removing = remove;
                busy = 4;
                return {};
              }
              const State = busy > 0 ? 'pending' : 'available';
              tick();
              return described({ State, SubnetIds: live });
            });
            let recorded = ['id-a', 'id-b'];
            for (const gap of gaps) {
              const next = recorded.length === 2 ? ['id-a'] : ['id-a', 'id-b'];
              await provider().update('Ep', ID, TYPE, { SubnetIds: next }, { SubnetIds: recorded });
              recorded = next;
              for (let i = 0; i < gap; i += 1) tick();
            }
            expect([...live].sort()).toEqual(recorded);
          }
        )
      );
    });

    it('reads nothing before an update that adds no id', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockImplementation(async (command: unknown) =>
        command instanceof ModifyVpcEndpointCommand ? {} : described({ State: 'available' })
      );
      await provider().update('Ep', ID, TYPE, { SubnetIds: ['id-a'] }, { SubnetIds: ['id-a', 'id-b'] });
      expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(ModifyVpcEndpointCommand);
    });

    it('a tag-only change sends no ModifyVpcEndpoint and does not wait', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(cmd instanceof DescribeVpcEndpointsCommand ? described({ State: 'available' }) : {})
      );
      await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({ Tags: [{ Key: 'team', Value: 'b' }] }),
        interfaceProps({ Tags: [{ Key: 'team', Value: 'a' }, { Key: 'old', Value: 'x' }] })
      );
      expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
      expect(sent(DeleteTagsCommand)[0]!.input).toEqual({ Resources: [ID], Tags: [{ Key: 'old' }] });
      expect(sent(CreateTagsCommand)[0]!.input).toEqual({
        Resources: [ID],
        Tags: [{ Key: 'team', Value: 'b' }],
      });
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(1);
    });

    it('refuses a create-only change (drift --revert) as an unsupported update', async () => {
      await expect(
        provider().update(
          'Endpoint',
          ID,
          TYPE,
          interfaceProps({ ServiceName: 'com.amazonaws.us-east-1.kms' }),
          interfaceProps()
        )
      ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses a malformed template policy, and keeps the previous one on a state replay', async () => {
      await expect(
        provider().update('Endpoint', ID, TYPE, interfaceProps({ PolicyDocument: 42 }), interfaceProps())
      ).rejects.toThrow(/PolicyDocument is not a policy object/);
      expect(mockSend).not.toHaveBeenCalled();

      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(cmd instanceof DescribeVpcEndpointsCommand ? described({ State: 'available' }) : {})
      );
      const previous = interfaceProps({ PolicyDocument: { Statement: [] } });
      const result = await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({ PolicyDocument: 42 }),
        previous,
        { replayingState: true }
      );
      expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
      expect(result.effectiveProperties).toEqual(previous);
    });

    it('refuses a malformed desired id list on every path, before any call', async () => {
      await expect(
        provider().update('Endpoint', ID, TYPE, interfaceProps({ SubnetIds: [1] }), interfaceProps(), {
          replayingState: true,
        })
      ).rejects.toThrow(/SubnetIds must be a list of ids/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('reads the live list when the recorded one is unreadable', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(
          cmd instanceof DescribeVpcEndpointsCommand
            ? described({ State: 'available', SubnetIds: ['subnet-a', 'subnet-z'] })
            : {}
        )
      );
      await provider().update('Endpoint', ID, TYPE, interfaceProps(), interfaceProps({ SubnetIds: 'x' }));
      expect(sent(ModifyVpcEndpointCommand)[0]!.input).toEqual({
        VpcEndpointId: ID,
        RemoveSubnetIds: ['subnet-z'],
      });
    });

    it('refuses an update in another region than the record', async () => {
      await expect(
        provider().update('Endpoint', ID, TYPE, interfaceProps(), interfaceProps(), {
          expectedRegion: 'eu-west-1',
        })
      ).rejects.toThrow(/region/i);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('deletes, then waits until the endpoint is gone', async () => {
      const replies: unknown[] = [
        Promise.resolve(described({ State: 'deleting' })),
        Promise.reject(notFound()),
      ];
      mockSend.mockImplementation((cmd: unknown) =>
        cmd instanceof DeleteVpcEndpointsCommand ? Promise.resolve({ Unsuccessful: [] }) : replies.shift()
      );
      await provider().delete('Endpoint', ID, TYPE);
      expect(sent(DeleteVpcEndpointsCommand)[0]!.input).toEqual({ VpcEndpointIds: [ID] });
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(2);
    });

    describe('a failed create’s leftover (go-to-k/cdkd#8968)', () => {
      const run = async (reads: unknown[], failedCreateOrphan = true): Promise<string[]> => {
        const order: string[] = [];
        mockSend.mockImplementation((cmd: unknown) => {
          if (cmd instanceof DeleteVpcEndpointsCommand) {
            order.push('delete');
            return Promise.resolve({ Unsuccessful: [] });
          }
          order.push('read');
          return order.includes('delete') ? Promise.reject(notFound()) : reads.shift();
        });
        await provider().delete('Endpoint', ID, TYPE, undefined, { failedCreateOrphan });
        return order;
      };
      const pending = (PrivateDnsEnabled: boolean): Promise<unknown> =>
        Promise.resolve(described({ State: 'pending', PrivateDnsEnabled }));

      it('is deleted only once it left pending, so AWS releases its private DNS name', async () => {
        const settled = Promise.resolve(described({ State: 'available', PrivateDnsEnabled: true }));
        expect(await run([pending(true), pending(true), settled])).toEqual([
          'read',
          'read',
          'read',
          'delete',
          'read',
        ]);
      });

      it('is deleted at once without private DNS, or when it cannot be read', async () => {
        expect(await run([pending(false)])).toEqual(['read', 'delete', 'read']);
        expect(await run([Promise.reject(new Error('denied'))])).toEqual(['read', 'delete', 'read']);
      });

      it('is deleted anyway when it is still pending at the cap', async () => {
        const p = provider();
        p.endpointWait.pendingBeforeDeleteMs = 0;
        mockSend.mockImplementation((cmd: unknown) =>
          cmd instanceof DeleteVpcEndpointsCommand
            ? Promise.resolve({ Unsuccessful: [] })
            : Promise.reject(notFound())
        );
        await p.delete('Endpoint', ID, TYPE, undefined, { failedCreateOrphan: true });
        expect(sent(DeleteVpcEndpointsCommand)).toHaveLength(1);
      });

      it('does not delay any other delete', async () => {
        expect(await run([], false)).toEqual(['delete', 'read']);
      });
    });

    it('treats an Unsuccessful not-found item as already deleted, after the region check', async () => {
      mockSend.mockResolvedValueOnce({
        Unsuccessful: [
          { ResourceId: ID, Error: { Code: 'InvalidVpcEndpoint.NotFound', Message: 'user 1 does not own' } },
        ],
      });
      await provider().delete('Endpoint', ID, TYPE, undefined, { expectedRegion: 'us-east-1' });
      expect(mockSend).toHaveBeenCalledTimes(1);

      mockSend.mockResolvedValueOnce({
        Unsuccessful: [{ ResourceId: ID, Error: { Code: 'InvalidVpcEndpoint.NotFound' } }],
      });
      await expect(
        provider().delete('Endpoint', ID, TYPE, undefined, { expectedRegion: 'eu-west-1' })
      ).rejects.toThrow(/region/i);
    });

    it('fails on any other Unsuccessful item, naming its code but not its message', async () => {
      mockSend.mockResolvedValueOnce({
        Unsuccessful: [
          { ResourceId: ID, Error: { Code: 'UnauthorizedOperation', Message: 'arn:aws:sts::1:assumed-role/x' } },
        ],
      });
      const error = await provider()
        .delete('Endpoint', ID, TYPE)
        .catch((e: unknown) => e);
      expect(String(error)).toMatch(/refused it \(UnauthorizedOperation\)/);
      expect(String(error)).not.toMatch(/assumed-role/);
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(0);
    });

    it('keeps the LastError text out of a failed-delete message, text at debug (go-to-k/cdkd#7864)', async () => {
      const replies: unknown[] = [
        Promise.resolve(described({ State: 'deleting' })),
        Promise.resolve(
          described({ State: 'failed', LastError: { Code: 'Client.Bar', Message: 'aws-reason-7864' } })
        ),
      ];
      mockSend.mockImplementation((cmd: unknown) =>
        cmd instanceof DeleteVpcEndpointsCommand ? Promise.resolve({ Unsuccessful: [] }) : replies.shift()
      );
      const p = provider();
      const debug = vi.spyOn((p as unknown as { logger: { debug: (m: string) => void } }).logger, 'debug');
      const error = await p.delete('Endpoint', ID, TYPE).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).not.toContain('aws-reason-7864');
      expect((error as Error).message).toContain('Client.Bar');
      expect((error as Error).message).toContain(VERBOSE_POINTER);
      expect(debug.mock.calls.map((c) => String(c[0])).join('\n')).toContain('aws-reason-7864');
    });

    it('treats a thrown not-found as already deleted', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      await provider().delete('Endpoint', ID, TYPE);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('reads', () => {
    it('getAttribute reads Id from the physical id and the rest live', async () => {
      const p = provider();
      expect(await p.getAttribute(ID, TYPE, 'Id', 'Endpoint')).toBe(ID);
      expect(mockSend).not.toHaveBeenCalled();
      mockSend.mockResolvedValueOnce(described({ State: 'available' }));
      expect(await p.getAttribute(ID, TYPE, 'NetworkInterfaceIds', 'Endpoint')).toEqual(['eni-1']);
    });

    it('readCurrentState maps the endpoint back to the declared properties', async () => {
      mockSend.mockResolvedValueOnce(
        described({
          State: 'available',
          PolicyDocument: '{\n  "Statement": [ { "Effect": "Allow", "Action": "*", "Principal": "*", "Resource": "*" } ]\n}',
          DnsOptions: { DnsRecordIpType: 'ipv4', PrivateDnsOnlyForInboundResolverEndpoint: false },
          Tags: [{ Key: 'team', Value: 'a' }],
        })
      );
      const declaredPolicy = {
        Statement: [{ Effect: 'Allow', Principal: '*', Action: '*', Resource: '*' }],
      };
      const read = await provider().readCurrentState(
        ID,
        'Endpoint',
        TYPE,
        interfaceProps({
          PolicyDocument: declaredPolicy,
          DnsOptions: { PrivateDnsOnlyForInboundResolverEndpoint: 'AllResolvers' },
        })
      );
      expect(read).toEqual({
        VpcId: 'vpc-1',
        ServiceName: 'com.amazonaws.us-east-1.secretsmanager',
        VpcEndpointType: 'Interface',
        SubnetIds: ['subnet-a'],
        SecurityGroupIds: ['sg-1'],
        PrivateDnsEnabled: false,
        IpAddressType: 'ipv4',
        PolicyDocument: declaredPolicy,
        DnsOptions: { PrivateDnsOnlyForInboundResolverEndpoint: 'AllResolvers' },
        Tags: [{ Key: 'team', Value: 'a' }],
      });
    });

    it('reads back an undeclared policy only when it is not the full access EC2 fills in', async () => {
      const full = { Effect: 'Allow', Principal: '*', Action: '*', Resource: '*' };
      const read = async (Statement: unknown) => {
        mockSend.mockResolvedValueOnce(
          described({
            State: 'available',
            PolicyDocument: JSON.stringify({ Version: '2008-10-17', Statement }),
          })
        );
        return (await provider().readCurrentState(ID, 'Endpoint', TYPE, interfaceProps({}))) as Record<
          string,
          unknown
        >;
      };
      expect(await read([full])).not.toHaveProperty('PolicyDocument');
      const narrow = [{ ...full, Action: 's3:GetObject' }];
      expect((await read(narrow))['PolicyDocument']).toMatchObject({ Statement: narrow });
    });

    it('readCurrentState reports a deleted or deleting endpoint as not found', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider().readCurrentState(ID, 'Endpoint', TYPE, {})).toBe(RESOURCE_NOT_FOUND);
      mockSend.mockResolvedValueOnce(described({ State: 'deleting' }));
      expect(await provider().readCurrentState(ID, 'Endpoint', TYPE, {})).toBe(RESOURCE_NOT_FOUND);
    });

    it('import verifies an explicit id and adopts nothing without one', async () => {
      const p = provider();
      expect(
        await p.import({ logicalId: 'Endpoint', resourceType: TYPE, stackName: 's', region: 'us-east-1', properties: {} })
      ).toBeNull();
      mockSend.mockResolvedValueOnce(described({ State: 'available' }));
      expect(
        await p.import({
          logicalId: 'Endpoint',
          resourceType: TYPE,
          stackName: 's',
          region: 'us-east-1',
          properties: {},
          knownPhysicalId: ID,
        })
      ).toMatchObject({ physicalId: ID, attributes: { Id: ID, NetworkInterfaceIds: ['eni-1'] } });
      mockSend.mockRejectedValueOnce(notFound());
      expect(
        await p.import({
          logicalId: 'Endpoint',
          resourceType: TYPE,
          stackName: 's',
          region: 'us-east-1',
          properties: {},
          knownPhysicalId: ID,
        })
      ).toBeNull();
    });
  });

  describe('review round 1', () => {
    const availableOr = (cmd: unknown, fields: Record<string, unknown> = {}) =>
      Promise.resolve(cmd instanceof DescribeVpcEndpointsCommand ? described({ State: 'available', ...fields }) : {});

    it('under --no-wait never records a post-modify read as settled, even when it still says available', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      // The read right after ModifyVpcEndpoint can still report the old state.
      mockSend.mockImplementation((cmd: unknown) => availableOr(cmd, { NetworkInterfaceIds: ['eni-old'] }));
      const result = await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({ SubnetIds: ['subnet-a', 'subnet-b'] }),
        interfaceProps()
      );
      expect(result.attributes).toEqual({ Id: ID, CreationTimestamp: '2026-11-24T14:28:20.570Z' });
    });

    it('under --no-wait a tag-only update still records an available read', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockImplementation((cmd: unknown) => availableOr(cmd));
      const result = await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({ Tags: [{ Key: 'team', Value: 'b' }] }),
        interfaceProps()
      );
      expect(result.attributes).toMatchObject({ NetworkInterfaceIds: ['eni-1'] });
    });

    it('reads an absent VpcEndpointType as Gateway, so a drift revert of an L1 Gateway endpoint is not refused', async () => {
      mockSend.mockImplementation((cmd: unknown) => availableOr(cmd));
      const recorded = { VpcId: 'vpc-1', ServiceName: 'com.amazonaws.us-east-1.s3', RouteTableIds: ['rtb-1'] };
      await provider().update(
        'Endpoint',
        ID,
        TYPE,
        { ...recorded, VpcEndpointType: 'Gateway', RouteTableIds: ['rtb-1', 'rtb-2'] },
        recorded,
        { desiredFromAwsReadback: true }
      );
      expect(sent(ModifyVpcEndpointCommand)[0]!.input).toEqual({
        VpcEndpointId: ID,
        AddRouteTableIds: ['rtb-2'],
      });
      // An explicit change of type is still refused.
      await expect(
        provider().update('Endpoint', ID, TYPE, { ...recorded, VpcEndpointType: 'Interface' }, recorded)
      ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
    });

    it('refuses a change to a create-only DnsOptions member', async () => {
      for (const member of [
        { PrivateDnsPreference: 'ALL_DOMAINS' },
        { PrivateDnsSpecifiedDomains: ['example.com'] },
      ]) {
        const error = await provider()
          .update(
            'Endpoint',
            ID,
            TYPE,
            interfaceProps({ DnsOptions: { DnsRecordIpType: 'ipv4', ...member } }),
            interfaceProps({ DnsOptions: { DnsRecordIpType: 'ipv4' } })
          )
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
        expect(String((error as ResourceUpdateNotSupportedError).suggestion ?? error)).toMatch(
          /DnsOptions\.PrivateDns(Preference|SpecifiedDomains) cannot change in place/
        );
      }
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('sends a changed IpAddressType and DnsOptions, AllResolvers as false', async () => {
      mockSend.mockImplementation((cmd: unknown) => availableOr(cmd));
      await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({
          IpAddressType: 'dualstack',
          DnsOptions: { DnsRecordIpType: 'dualstack', PrivateDnsOnlyForInboundResolverEndpoint: 'AllResolvers' },
        }),
        interfaceProps({ IpAddressType: 'ipv4', DnsOptions: { DnsRecordIpType: 'ipv4' } })
      );
      expect(sent(ModifyVpcEndpointCommand)[0]!.input).toEqual({
        VpcEndpointId: ID,
        IpAddressType: 'dualstack',
        DnsOptions: { DnsRecordIpType: 'dualstack', PrivateDnsOnlyForInboundResolverEndpoint: false },
      });
    });

    it.each([
      ['PrivateDnsEnabled', 'maybe', /PrivateDnsEnabled is not a boolean/],
      ['IpAddressType', 7, /IpAddressType is not a non-empty string/],
      ['DnsOptions', 'x', /DnsOptions must be an object/],
    ])('refuses a malformed template %s and keeps the recorded one on a drift revert', async (key, bad, says) => {
      await expect(
        provider().update('Endpoint', ID, TYPE, interfaceProps({ [key]: bad }), interfaceProps())
      ).rejects.toThrow(says);
      expect(mockSend).not.toHaveBeenCalled();

      mockSend.mockImplementation((cmd: unknown) => availableOr(cmd));
      const previous = interfaceProps({ [key]: key === 'DnsOptions' ? { DnsRecordIpType: 'ipv4' } : key === 'IpAddressType' ? 'ipv4' : true });
      const result = await provider().update(
        'Endpoint',
        ID,
        TYPE,
        interfaceProps({ [key]: bad }),
        previous,
        { desiredFromAwsReadback: true }
      );
      expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
      expect(result.effectiveProperties).toEqual(previous);
    });

    it('fails a create whose wait runs out, marked as created', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        cmd instanceof CreateVpcEndpointCommand
          ? Promise.resolve({ VpcEndpoint: endpoint() })
          : Promise.resolve(described({ State: 'pending' }))
      );
      const p = provider();
      p.endpointWait.timeoutMs = 0;
      const error = await p.create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
      expect(String(error)).toMatch(/was still pending when its available wait ran out/);
      expect(hasCreatedBeforeFailure(error)).toBe(true);
    });

    it('fails a create answered with no VpcEndpointId, and a refused create, with no created mark', async () => {
      mockSend.mockResolvedValueOnce({ VpcEndpoint: {} });
      const noId = await provider().create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
      expect(String(noId)).toMatch(/returned no VpcEndpointId/);
      expect(hasCreatedBeforeFailure(noId)).toBe(false);

      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('bad service'), { name: 'InvalidServiceName' })
      );
      const refused = await provider().create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(ProvisioningError);
      expect(String(refused)).toMatch(/Failed to create VPC endpoint Endpoint/);
      expect(hasCreatedBeforeFailure(refused)).toBe(false);
    });

    it('rethrows a non-transient read failure during the create wait', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        cmd instanceof CreateVpcEndpointCommand
          ? Promise.resolve({ VpcEndpoint: endpoint() })
          : Promise.reject(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }))
      );
      const error = await provider().create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
      expect(String(error)).toMatch(/Failed to create VPC endpoint Endpoint: denied/);
      expect(hasCreatedBeforeFailure(error)).toBe(true);
      expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(1);
    });

    it('wraps a refused ModifyVpcEndpoint as a ProvisioningError', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        cmd instanceof ModifyVpcEndpointCommand
          ? Promise.reject(Object.assign(new Error('nope'), { name: 'InvalidParameter' }))
          : availableOr(cmd)
      );
      const error = await provider()
        .update('Endpoint', ID, TYPE, interfaceProps({ SubnetIds: ['subnet-b'] }), interfaceProps())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(String(error)).toMatch(/Failed to update VPC endpoint Endpoint: nope/);
    });

    it('marks a thrown delete failure naming another NotFound as not gone', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('no such subnet'), { name: 'InvalidSubnetID.NotFound' })
      );
      const error = await provider().delete('Endpoint', ID, TYPE).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(isMarkedNotGone(error)).toBe(true);
    });
  });

  describe('review round 2', () => {
    it('sends no PrivateDnsEnabled when a non-Interface endpoint drops it', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(cmd instanceof DescribeVpcEndpointsCommand ? described({ State: 'available' }) : {})
      );
      const gateway = { VpcId: 'vpc-1', ServiceName: 'com.amazonaws.us-east-1.s3', VpcEndpointType: 'Gateway' };
      await provider().update('Endpoint', ID, TYPE, gateway, { ...gateway, PrivateDnsEnabled: true });
      expect(sent(ModifyVpcEndpointCommand)).toHaveLength(0);
    });

    describe('with the command owning interrupts', () => {
      beforeEach(() => {
        disarmInterruptWatchForTests();
        interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      });
      afterEach(() => {
        disarmInterruptWatchForTests();
        delete interruptWatchTestSeam.commandOwnsInterrupts;
      });

      it('sends no delete when Ctrl-C comes with a read that then fails', async () => {
        mockSend.mockImplementation(() => {
          process.emit('SIGINT');
          return Promise.reject(new Error('reset'));
        });
        const error = await provider()
          .delete('Endpoint', ID, TYPE, undefined, { failedCreateOrphan: true })
          .catch((e: unknown) => e);
        expect(isInterruptedWaitError(error)).toBe(true);
        expect(sent(DeleteVpcEndpointsCommand)).toHaveLength(0);
      });

      it('sends no delete when Ctrl-C comes in the sleep that ends the wait', async () => {
        mockSend.mockImplementation(() =>
          Promise.resolve(described({ State: 'pending', PrivateDnsEnabled: true }))
        );
        const p = provider();
        p.endpointWait.pendingBeforeDeleteMs = 20;
        p.endpointWait.sleep = () => {
          process.emit('SIGINT');
          return new Promise((resolve) => setTimeout(resolve, 40));
        };
        const error = await p
          .delete('Endpoint', ID, TYPE, undefined, { failedCreateOrphan: true })
          .catch((e: unknown) => e);
        expect(isInterruptedWaitError(error)).toBe(true);
        expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(1);
        expect(sent(DeleteVpcEndpointsCommand)).toHaveLength(0);
      });

      it('sends no delete when Ctrl-C ends a leftover’s wait to leave pending', async () => {
        mockSend.mockImplementation(() =>
          Promise.resolve(described({ State: 'pending', PrivateDnsEnabled: true }))
        );
        const p = provider();
        p.endpointWait.pendingBeforeDeleteMs = 1_000;
        p.endpointWait.sleep = () => {
          process.emit('SIGINT');
          return Promise.resolve();
        };
        const error = await p
          .delete('Endpoint', ID, TYPE, undefined, { failedCreateOrphan: true })
          .catch((e: unknown) => e);
        expect(isInterruptedWaitError(error)).toBe(true);
        expect(sent(DeleteVpcEndpointsCommand)).toHaveLength(0);
      });

      it('stops the available wait on Ctrl-C, the endpoint marked as created', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          cmd instanceof CreateVpcEndpointCommand
            ? Promise.resolve({ VpcEndpoint: endpoint() })
            : Promise.resolve(described({ State: 'pending' }))
        );
        const p = provider();
        // Bounded, so a wait that ignored the interrupt fails on its deadline.
        p.endpointWait.timeoutMs = 1_000;
        p.endpointWait.sleep = () => {
          process.emit('SIGINT');
          return Promise.resolve();
        };
        const error = await p.create('Endpoint', TYPE, interfaceProps()).catch((e: unknown) => e);
        expect(isInterruptedWaitError(error)).toBe(true);
        expect(hasCreatedBeforeFailure(error)).toBe(true);
        expect(sent(DescribeVpcEndpointsCommand)).toHaveLength(1);
      });
    });
  });

  // go-to-k/cdkd#6940: a skipped `available` wait is handed to the deploy, so
  // a custom resource reaching a service through the endpoint, or a GetAtt of
  // its network attributes after a modify, waits for it.
  describe('deferred readiness (#6940)', () => {
    const scope = (): DeferredReadinessScope => ({
      logicalId: 'Endpoint',
      resourceType: TYPE,
      deferred: new Map(),
      awaitUpstreamReadiness: async () => undefined,
      awaitUpstreamReadinessRaw: async () => undefined,
      awaitDeferredResource: () => undefined,
    });
    const describes = (): number => sent(DescribeVpcEndpointsCommand).length;

    it('a --no-wait create defers the available wait, unstarted', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({ VpcEndpoint: endpoint() });
      const s = scope();
      const p = provider();
      await withDeferredReadinessScope(s, () => p.create('Endpoint', TYPE, interfaceProps()));
      expect(describes()).toBe(0);
      expect([...s.deferred.keys()]).toStrictEqual([ID]);
      mockSend.mockResolvedValue(described({ State: 'available' }));
      await s.deferred.get(ID)!.wait(new AbortController().signal);
      expect(describes()).toBeGreaterThan(0);
    });

    it('a --no-wait modify defers the available wait; a tag-only update defers nothing', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(cmd instanceof DescribeVpcEndpointsCommand ? described({ State: 'available' }) : {})
      );
      const modify = scope();
      await withDeferredReadinessScope(modify, () =>
        provider().update(
          'Endpoint',
          ID,
          TYPE,
          interfaceProps({ SubnetIds: ['subnet-a', 'subnet-b'] }),
          interfaceProps()
        )
      );
      expect([...modify.deferred.keys()]).toStrictEqual([ID]);
      const tagOnly = scope();
      await withDeferredReadinessScope(tagOnly, () =>
        provider().update('Endpoint', ID, TYPE, interfaceProps({ Tags: [{ Key: 'team', Value: 'b' }] }), interfaceProps())
      );
      expect(tagOnly.deferred.size).toBe(0);
    });

    it('the default mode waits during the create and modify and defers nothing', async () => {
      mockSend.mockImplementation((cmd: unknown) =>
        Promise.resolve(
          cmd instanceof CreateVpcEndpointCommand
            ? { VpcEndpoint: endpoint() }
            : cmd instanceof DescribeVpcEndpointsCommand
              ? described({ State: 'available' })
              : {}
        )
      );
      const s = scope();
      await withDeferredReadinessScope(s, async () => {
        await provider().create('Endpoint', TYPE, interfaceProps());
        await provider().update(
          'Endpoint',
          ID,
          TYPE,
          interfaceProps({ SubnetIds: ['subnet-a', 'subnet-b'] }),
          interfaceProps()
        );
      });
      expect(describes()).toBeGreaterThanOrEqual(2);
      expect(s.deferred.size).toBe(0);
    });

    it('an aborted deferred wait stops polling', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({ VpcEndpoint: endpoint() });
      const s = scope();
      const p = new EC2VPCEndpointProvider();
      p.endpointWait.pollIntervalMs = 10_000;
      await withDeferredReadinessScope(s, () => p.create('Endpoint', TYPE, interfaceProps()));
      mockSend.mockResolvedValue(described({ State: 'pending' }));
      const controller = new AbortController();
      const wait = s.deferred.get(ID)!.wait(controller.signal);
      controller.abort();
      await expect(wait).rejects.toThrow(/aborted/);
      expect(describes()).toBe(0);
    });
  });
});
