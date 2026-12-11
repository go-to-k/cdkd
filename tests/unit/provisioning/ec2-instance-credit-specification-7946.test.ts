import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  ModifyInstanceAttributeCommand,
  ModifyInstanceCreditSpecificationCommand,
  MonitorInstancesCommand,
  RunInstancesCommand,
} from '@aws-sdk/client-ec2';

// go-to-k/cdkd#7946: a CreditSpecification with no readable credit option
// (not an object, or a CPUCredits that is not a string) used to be dropped
// from RunInstances / skipped on update with no word. CloudFormation refuses
// such a value at template validation, so cdkd refuses it before any call.
// `CreditSpecification: {}` is CloudFormation parity (measured): the launch
// takes the family's default (`unlimited` for a t3.nano) and an update keeps
// the live option, which is what the request with no credit option does.

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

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

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';

const TYPE = 'AWS::EC2::Instance';
const BASE = { ImageId: 'ami-1', InstanceType: 't3.nano' };

const UNREADABLE: Array<[string, unknown]> = [
  ['a string', 'unlimited'],
  ['a list', [{ CPUCredits: 'unlimited' }]],
  ['a numeric CPUCredits', { CPUCredits: 5 }],
  ['a boolean SDK-style CpuCredits', { CpuCredits: true }],
];

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => undefined,
    (e: unknown) => e
  );
}

function sent(cls: abstract new (...args: never[]) => object): Array<{ input: Record<string, unknown> }> {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof cls);
}

describe('EC2 Instance CreditSpecification with no readable credit option (go-to-k/cdkd#7946)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockResolvedValue({});
    provider = new EC2Provider();
  });

  describe.each(UNREADABLE)('%s', (_label, value) => {
    it('refuses the launch before any call', async () => {
      const err = await caught(() =>
        provider.create('Web', TYPE, { ...BASE, CreditSpecification: value })
      );
      expect(err).toBeInstanceOf(ProvisioningError);
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(String((err as Error).message)).toMatch(/CreditSpecification/);
      expect(sent(RunInstancesCommand)).toHaveLength(0);
    });

    it('refuses the update before any call, refused-before-applying', async () => {
      const err = await caught(() =>
        provider.update(
          'Web',
          'i-1',
          TYPE,
          { ...BASE, CreditSpecification: value },
          { ...BASE, CreditSpecification: { CPUCredits: 'standard' } }
        )
      );
      expect(err).toBeInstanceOf(ProvisioningError);
      expect(isRefusedBeforeApplying(err, 'Web')).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('warns and leaves the live option on a rollback replay', async () => {
      await provider.update(
        'Web',
        'i-1',
        TYPE,
        { ...BASE, CreditSpecification: value },
        { ...BASE, CreditSpecification: { CPUCredits: 'standard' } },
        { replayingState: true }
      );
      expect(sent(ModifyInstanceCreditSpecificationCommand)).toHaveLength(0);
      expect(warn.mock.calls.some((c) => /leaves the live value/.test(String(c[0])))).toBe(
        true
      );
    });
  });

  it('accepts CreditSpecification {} on update and sends nothing (CloudFormation keeps the option)', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ...BASE, CreditSpecification: {} },
      { ...BASE, CreditSpecification: { CPUCredits: 'standard' } }
    );
    expect(sent(ModifyInstanceCreditSpecificationCommand)).toHaveLength(0);
  });

  it('still applies a readable credit option', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ...BASE, CreditSpecification: { CPUCredits: 'unlimited' } },
      { ...BASE, CreditSpecification: { CPUCredits: 'standard' } }
    );
    expect(sent(ModifyInstanceCreditSpecificationCommand)[0]!.input).toEqual({
      InstanceCreditSpecifications: [{ InstanceId: 'i-1', CpuCredits: 'unlimited' }],
    });
  });
});

// go-to-k/cdkd#7946 siblings: a non-boolean Monitoring, and an unreadable
// ENA Express block. CloudFormation fails both ("Model validation failed ...
// expected type: Boolean, found: String", measured with 'yes'); an empty
// EnaSrdSpecification {} is parity (the launch has no ENA Express setting).
const NI = { DeviceIndex: '0', SubnetId: 'subnet-1' };

describe('EC2 Instance Monitoring / EnaSrdSpecification it cannot read (go-to-k/cdkd#7946)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockResolvedValue({});
    provider = new EC2Provider();
  });

  it.each<[string, Record<string, unknown>]>([
    ['Monitoring a non-boolean string', { Monitoring: 'yes' }],
    ['Monitoring a number', { Monitoring: 1 }],
    ['EnaSrdEnabled a non-boolean string', { NetworkInterfaces: [{ ...NI, EnaSrdSpecification: { EnaSrdEnabled: 'yes' } }] }],
    ['EnaSrdSpecification a string', { NetworkInterfaces: [{ ...NI, EnaSrdSpecification: 'on' }] }],
    ['EnaSrdUdpSpecification a string', { NetworkInterfaces: [{ ...NI, EnaSrdSpecification: { EnaSrdUdpSpecification: 'x' } }] }],
    ['EnaSrdUdpEnabled a non-boolean', { NetworkInterfaces: [{ ...NI, EnaSrdSpecification: { EnaSrdUdpSpecification: { EnaSrdUdpEnabled: 'on' } } }] }],
  ])('refuses the launch for %s before any call', async (_label, overlay) => {
    const err = await caught(() => provider.create('Web', TYPE, { ...BASE, ...overlay }));
    expect(err).toBeInstanceOf(ProvisioningError);
    expect(isMarkedNonRetryable(err)).toBe(true);
    expect(sent(RunInstancesCommand)).toHaveLength(0);
  });

  it('refuses an update to a non-boolean Monitoring before any call', async () => {
    const err = await caught(() =>
      provider.update('Web', 'i-1', TYPE, { ...BASE, Monitoring: 'yes' }, { ...BASE, Monitoring: false })
    );
    expect(err).toBeInstanceOf(ProvisioningError);
    expect(isRefusedBeforeApplying(err, 'Web')).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('warns and leaves monitoring alone on a rollback replay', async () => {
    await provider.update('Web', 'i-1', TYPE, { ...BASE, Monitoring: 'yes' }, { ...BASE, Monitoring: false }, {
      replayingState: true,
    });
    expect(sent(MonitorInstancesCommand)).toHaveLength(0);
    expect(warn.mock.calls.some((c) => /Monitoring must be a boolean/.test(String(c[0])))).toBe(true);
  });

  it('reads a capitalised "True" the same way the refusal accepts it', async () => {
    await provider.create('Web', TYPE, { ...BASE, Monitoring: 'True' }).catch(() => undefined);
    expect(sent(RunInstancesCommand)[0]!.input['Monitoring']).toEqual({ Enabled: true });
  });

  it('accepts EnaSrdSpecification {} and sends no ENA Express setting (CloudFormation parity)', async () => {
    await provider
      .create('Web', TYPE, { ...BASE, NetworkInterfaces: [{ ...NI, EnaSrdSpecification: {} }] })
      .catch(() => undefined);
    const nis = sent(RunInstancesCommand)[0]!.input['NetworkInterfaces'] as Array<Record<string, unknown>>;
    expect(nis[0]!['EnaSrdSpecification']).toBeUndefined();
  });
});

// go-to-k/cdkd#8006: the replay no longer warns and keeps the live value; a
// record without DisableApiTermination resets it to `false`, whichever
// spelling of `true` the failed deploy recorded.
describe('EC2 Instance DisableApiTermination replay reset reads a CloudFormation boolean (go-to-k/cdkd#7946, #8006)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockResolvedValue({});
  });

  it.each(['true', 'True', true])('resets to false when the restored record drops a recorded %j', async (recorded) => {
    const provider = new EC2Provider();
    const attempted = { ...BASE, DisableApiTermination: recorded };
    const prep = prepareRemovalForUpdate(provider, TYPE, { ...BASE }, attempted);
    await provider.update('Web', 'i-1', TYPE, prep.properties, attempted, {
      ...prep.context,
      replayingState: true,
    });
    const modify = mockSend.mock.calls
      .map((c) => c[0])
      .filter((cmd) => cmd instanceof ModifyInstanceAttributeCommand);
    expect(modify.map((cmd) => cmd.input)).toEqual([
      { InstanceId: 'i-1', DisableApiTermination: { Value: false } },
    ]);
  });
});

