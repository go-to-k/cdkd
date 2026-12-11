import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  ModifyInstanceAttributeCommand,
  MonitorInstancesCommand,
  UnmonitorInstancesCommand,
} from '@aws-sdk/client-ec2';

// Issue #1160: removing a property from an AWS::EC2::Instance template.
// A real CloudFormation A/B (us-east-1) showed: a removed `Monitoring` is
// reset to off; a removed `MetadataOptions` / `CreditSpecification` is kept;
// a removed `DisableApiTermination` fails the CloudFormation update (from
// true or false) while an explicit flip is applied. cdkd resets Monitoring,
// keeps MetadataOptions / CreditSpecification, and (go-to-k/cdkd#8006) resets
// a removed DisableApiTermination to `false`, EC2's default, which
// ModifyInstanceAttribute sets on a running instance (measured 2026-12-10).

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
    child: vi.fn(function (this: unknown) { return this; }),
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
import {
  prepareRemovalForUpdate,
  withoutInjectedRemovals,
} from '../../../src/provisioning/update-removal.js';

const TYPE = 'AWS::EC2::Instance';

describe('EC2Provider AWS::EC2::Instance property removal (#1160)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    provider = new EC2Provider();
    // The monitoring state the last call settled on, which the #7132 wait reads.
    let monitoring = 'enabled';
    mockSend.mockImplementation((cmd) => {
      if (cmd instanceof MonitorInstancesCommand) monitoring = 'enabled';
      if (cmd instanceof UnmonitorInstancesCommand) monitoring = 'disabled';
      if (cmd?.constructor?.name === 'DescribeInstancesCommand') {
        return Promise.resolve({
          Reservations: [{ Instances: [{ InstanceId: 'i-1', Monitoring: { State: monitoring } }] }],
        });
      }
      return Promise.resolve({});
    });
  });

  function mutatingCommands() {
    return mockSend.mock.calls
      .map((c) => c[0])
      .filter((cmd) => cmd?.constructor?.name !== 'DescribeInstancesCommand');
  }

  function terminationWarnings() {
    return warn.mock.calls.filter((c) => String(c[0]).includes('DisableApiTermination'));
  }

  it('declares the Instance removal defaults (Monitoring, SourceDestCheck #5630, DisableApiTermination / shutdown behavior #8006)', () => {
    expect(provider.removalDefaults.get(TYPE)).toEqual(
      new Map<string, unknown>([
        ['Monitoring', false],
        ['SourceDestCheck', true],
        ['DisableApiTermination', false],
        ['InstanceInitiatedShutdownBehavior', 'stop'],
      ])
    );
  });

  it('a removed Monitoring that was on calls UnmonitorInstances (direct call)', async () => {
    await provider.update('Web', 'i-1', TYPE, { ImageId: 'ami-1' }, { ImageId: 'ami-1', Monitoring: true });
    const cmds = mutatingCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toBeInstanceOf(UnmonitorInstancesCommand);
    expect(cmds[0].input).toEqual({ InstanceIds: ['i-1'] });
  });

  it('a removed Monitoring that was on calls UnmonitorInstances (caller-injected bag)', async () => {
    const previous = { ImageId: 'ami-1', Monitoring: 'true' };
    const prep = prepareRemovalForUpdate(provider, TYPE, { ImageId: 'ami-1' }, previous);
    expect(prep.injected).toEqual(['Monitoring']);
    await provider.update('Web', 'i-1', TYPE, prep.properties, previous, prep.context);
    const cmds = mutatingCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toBeInstanceOf(UnmonitorInstancesCommand);
  });

  it('a removed Monitoring that was already off sends nothing', async () => {
    await provider.update('Web', 'i-1', TYPE, { ImageId: 'ami-1' }, { ImageId: 'ami-1', Monitoring: false });
    expect(mutatingCommands()).toHaveLength(0);
  });

  it('a Monitoring never declared stays absent (no Monitor/Unmonitor call)', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ImageId: 'ami-1', Tags: [] },
      { ImageId: 'ami-1', Tags: [] }
    );
    expect(
      mutatingCommands().filter(
        (c) => c instanceof MonitorInstancesCommand || c instanceof UnmonitorInstancesCommand
      )
    ).toHaveLength(0);
  });

  it('drift --revert (empty removedProperties) does not reset Monitoring', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ImageId: 'ami-1' },
      { ImageId: 'ami-1', Monitoring: true },
      { removedProperties: new Set() }
    );
    expect(mutatingCommands()).toHaveLength(0);
  });

  it('a removed MetadataOptions / CreditSpecification is kept (CloudFormation keeps them)', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ImageId: 'ami-1' },
      {
        ImageId: 'ami-1',
        MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 3 },
        CreditSpecification: { CPUCredits: 'standard' },
      }
    );
    expect(mutatingCommands()).toHaveLength(0);
  });

  describe('DisableApiTermination removal resets to false (go-to-k/cdkd#8006)', () => {
    const RESET = { InstanceId: 'i-1', DisableApiTermination: { Value: false } };

    it('a forward deploy removing a true sends false, beside a tag change, and records no value', async () => {
      const previous = { ImageId: 'ami-1', DisableApiTermination: true, Tags: [{ Key: 'a', Value: '1' }] };
      const desired = { ImageId: 'ami-1', Tags: [{ Key: 'a', Value: '2' }] };
      const prep = prepareRemovalForUpdate(provider, TYPE, desired, previous);
      expect(prep.injected).toEqual(['DisableApiTermination']);
      const result = await provider.update('Web', 'i-1', TYPE, prep.properties, previous, prep.context);
      const modify = mutatingCommands().filter((c) => c instanceof ModifyInstanceAttributeCommand);
      expect(modify.map((c) => c.input)).toEqual([RESET]);
      const recorded = withoutInjectedRemovals(result, prep.injected).effectiveProperties;
      expect(recorded?.['DisableApiTermination']).toBeUndefined();
    });

    it('a direct call removing a true sends false too', async () => {
      await provider.update('Web', 'i-1', TYPE, { ImageId: 'ami-1' }, { ImageId: 'ami-1', DisableApiTermination: 'true' });
      expect(mutatingCommands().map((c) => c.input)).toEqual([RESET]);
    });

    it('a removed false sends nothing (already the default)', async () => {
      await provider.update('Web', 'i-1', TYPE, { ImageId: 'ami-1' }, { ImageId: 'ami-1', DisableApiTermination: false });
      expect(mutatingCommands()).toHaveLength(0);
    });

    it('explicit flips are applied: true -> false and false -> true', async () => {
      await provider.update(
        'Web',
        'i-1',
        TYPE,
        { ImageId: 'ami-1', DisableApiTermination: false },
        { ImageId: 'ami-1', DisableApiTermination: true }
      );
      expect(mutatingCommands()).toHaveLength(1);
      expect(mutatingCommands()[0].input).toEqual(RESET);

      mockSend.mockClear();
      await provider.update(
        'Web',
        'i-1',
        TYPE,
        { ImageId: 'ami-1', DisableApiTermination: 'true' },
        { ImageId: 'ami-1', DisableApiTermination: 'false' }
      );
      expect(mutatingCommands()[0].input).toEqual({
        InstanceId: 'i-1',
        DisableApiTermination: { Value: true },
      });
      expect(terminationWarnings()).toHaveLength(0);
    });

    it('an absent -> true addition is applied', async () => {
      await provider.update('Web', 'i-1', TYPE, { ImageId: 'ami-1', DisableApiTermination: true }, { ImageId: 'ami-1' });
      expect(mutatingCommands()[0]).toBeInstanceOf(ModifyInstanceAttributeCommand);
    });

    it('a rollback revert arm (replayingState) restoring a record without it resets it to false', async () => {
      // The failed deploy ADDED DisableApiTermination: true; the record being
      // restored (desired) does not declare it, so the instance ran with the
      // default before.
      const attempted = { ImageId: 'ami-1', DisableApiTermination: true };
      const restored = { ImageId: 'ami-1' };
      const prep = prepareRemovalForUpdate(provider, TYPE, restored, attempted);
      await provider.update('Web', 'i-1', TYPE, prep.properties, attempted, {
        ...prep.context,
        replayingState: true,
      });
      expect(mutatingCommands().map((c) => c.input)).toEqual([RESET]);
      expect(terminationWarnings()).toHaveLength(0);
    });

    it('drift --revert (readback previous, empty removedProperties) sends nothing', async () => {
      await provider.update(
        'Web',
        'i-1',
        TYPE,
        { ImageId: 'ami-1' },
        { ImageId: 'ami-1', DisableApiTermination: true },
        { desiredFromAwsReadback: true, removedProperties: new Set() }
      );
      expect(terminationWarnings()).toHaveLength(0);
      expect(mutatingCommands()).toHaveLength(0);
    });
  });
});
