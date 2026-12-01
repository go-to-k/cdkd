import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-rds')>('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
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

import { RDSDBProxyEndpointProvider } from '../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js';

/**
 * go-to-k/cdkd#7506: CloudFormation keeps an `AWS::RDS::DBProxyEndpoint`'s
 * live security groups when `VpcSecurityGroupIds` is removed from the template
 * (real CloudFormation A/B), where cdkd used to send `VpcSecurityGroupIds: []`.
 * A rollback revert puts back the restored record's observed list.
 */
const TYPE = 'AWS::RDS::DBProxyEndpoint';
const EP = 'my-endpoint';
const ARN = 'arn:aws:rds:us-east-1:123456789012:db-proxy-endpoint:prx-endpoint-aaa';
const BASE = { DBProxyName: 'proxy', DBProxyEndpointName: EP, VpcSubnetIds: ['subnet-1'] };

const commands = (): string[] =>
  mockSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
const modifyInputs = (): Array<Record<string, unknown>> =>
  mockSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === 'ModifyDBProxyEndpointCommand')
    .map((cmd) => cmd.input);

describe('DBProxyEndpoint VpcSecurityGroupIds removal (go-to-k/cdkd#7506)', () => {
  let provider: RDSDBProxyEndpointProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      switch (cmd.constructor.name) {
        case 'DescribeDBProxyEndpointsCommand':
          return Promise.resolve({
            DBProxyEndpoints: [{ Status: 'available', DBProxyEndpointArn: ARN }],
          });
        default:
          return Promise.resolve({});
      }
    });
    provider = new RDSDBProxyEndpointProvider();
  });

  it('a template removal sends no ModifyDBProxyEndpoint (the live groups are kept)', async () => {
    await provider.update('EP', EP, TYPE, { ...BASE }, { ...BASE, VpcSecurityGroupIds: ['sg-2'] });
    expect(modifyInputs()).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('a template removal beside a tag change sends only the tag calls', async () => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE, Tags: [{ Key: 'k', Value: 'v' }] },
      { ...BASE, VpcSecurityGroupIds: ['sg-2'] }
    );
    expect(modifyInputs()).toEqual([]);
    expect(commands()).toContain('AddTagsToResourceCommand');
  });

  it('a declared change still sends the declared list', async () => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE, VpcSecurityGroupIds: ['sg-3'] },
      { ...BASE, VpcSecurityGroupIds: ['sg-2'] }
    );
    expect(modifyInputs()).toEqual([{ DBProxyEndpointName: EP, VpcSecurityGroupIds: ['sg-3'] }]);
  });

  it('a rollback revert puts back the restored record observed list', async () => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE },
      { ...BASE, VpcSecurityGroupIds: ['sg-failed'] },
      {
        replayingState: true,
        restoredObservedProperties: { ...BASE, VpcSecurityGroupIds: ['sg-before'] },
      }
    );
    expect(modifyInputs()).toEqual([
      { DBProxyEndpointName: EP, VpcSecurityGroupIds: ['sg-before'] },
    ]);
    // Waited for `available` after the modify, as every modify does.
    expect(commands()).toEqual(['ModifyDBProxyEndpointCommand', 'DescribeDBProxyEndpointsCommand']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a rollback revert whose observed list equals the failed deploy list sends nothing', async () => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE },
      { ...BASE, VpcSecurityGroupIds: ['sg-1'] },
      { replayingState: true, restoredObservedProperties: { VpcSecurityGroupIds: ['sg-1'] } }
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without the list', { DBProxyName: 'proxy' }],
    ['an empty list', { VpcSecurityGroupIds: [] }],
    ['a redacted list', { VpcSecurityGroupIds: ['***'] }],
    ['a non-string member', { VpcSecurityGroupIds: [42] }],
    ['a non-array value', { VpcSecurityGroupIds: 'sg-1' }],
  ])('a rollback revert with %s keeps the live groups and warns', async (_label, observed) => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE },
      { ...BASE, VpcSecurityGroupIds: ['sg-failed'] },
      { replayingState: true, restoredObservedProperties: observed }
    );
    expect(modifyInputs()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain(
      'EP (AWS::RDS::DBProxyEndpoint): VpcSecurityGroupIds is absent from the state being restored and cdkd recorded no usable pre-deploy reading of it'
    );
  });

  it.each([
    ['an observed list', { VpcSecurityGroupIds: ['sg-x'] }],
    ['no snapshot', undefined],
  ])(
    'a rollback revert where neither record declares the list sends nothing and does not warn (%s)',
    async (_label, observed) => {
      await provider.update(
        'EP',
        EP,
        TYPE,
        { ...BASE },
        { ...BASE },
        { replayingState: true, restoredObservedProperties: observed }
      );
      expect(mockSend).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it('a rollback revert that adds the list back sends the restored record list', async () => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE, VpcSecurityGroupIds: ['sg-1'] },
      { ...BASE },
      { replayingState: true, restoredObservedProperties: { VpcSecurityGroupIds: ['sg-x'] } }
    );
    expect(modifyInputs()).toEqual([{ DBProxyEndpointName: EP, VpcSecurityGroupIds: ['sg-1'] }]);
  });

  it('drift --revert sends the observed list over the live one', async () => {
    await provider.update(
      'EP',
      EP,
      TYPE,
      { ...BASE, VpcSecurityGroupIds: ['sg-1'] },
      { ...BASE, VpcSecurityGroupIds: ['sg-oob'] },
      { desiredFromAwsReadback: true }
    );
    expect(modifyInputs()).toEqual([{ DBProxyEndpointName: EP, VpcSecurityGroupIds: ['sg-1'] }]);
  });
});
