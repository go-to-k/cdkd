import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeInstancesCommand, RunInstancesCommand, type Instance } from '@aws-sdk/client-ec2';

// go-to-k/cdkd#7768: AWS::EC2::Instance AvailabilityZoneId, RunInstances'
// `Placement.AvailabilityZoneId` (create-only in the schema). Measured in
// us-east-1: RunInstances refuses it beside `Placement.AvailabilityZone`
// (InvalidParameterCombination, even when both name one zone), CloudFormation
// fails such a create with the same message, and DescribeInstances reports
// the zone id beside its name for an instance launched by id.

const { mockSend, cfnSend } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  cfnSend: vi.fn(() => Promise.reject(new Error('DescribeType is not reachable here'))),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfnSend },
  }),
}));

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    waitUntilInstanceRunning: vi.fn(() => Promise.resolve({})),
    waitUntilInstanceTerminated: vi.fn(() => Promise.resolve({})),
  };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const TYPE = 'AWS::EC2::Instance';
const BASE = { ImageId: 'ami-1', InstanceType: 't4g.nano' };

let live: Instance;

function sent(ctor: new (...a: never[]) => unknown): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof ctor)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

function writes(): string[] {
  return mockSend.mock.calls
    .map((c) => (c[0] as object).constructor.name)
    .filter((name) => !name.startsWith('Describe'));
}

beforeEach(() => {
  live = {
    InstanceId: 'i-1',
    State: { Name: 'running' },
    Placement: { AvailabilityZone: 'us-east-1b', AvailabilityZoneId: 'use1-az2', Tenancy: 'default' },
  };
  vi.spyOn(
    EC2Provider.prototype as unknown as { sleep: () => Promise<void> },
    'sleep'
  ).mockResolvedValue(undefined);
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof RunInstancesCommand) {
      return Promise.resolve({ Instances: [{ InstanceId: 'i-1' }] });
    }
    if (cmd instanceof DescribeInstancesCommand) {
      return Promise.resolve({ Reservations: [{ Instances: [structuredClone(live)] }] });
    }
    return Promise.resolve({});
  });
});

describe('AWS::EC2::Instance AvailabilityZoneId create (#7768)', () => {
  it('sends it as Placement.AvailabilityZoneId on RunInstances', async () => {
    await new EC2Provider().create('Inst', TYPE, { ...BASE, AvailabilityZoneId: 'use1-az2' });
    const run = sent(RunInstancesCommand)[0]!;
    expect(run['Placement']).toEqual({ AvailabilityZoneId: 'use1-az2' });
  });

  it('sends no zone id for an instance that declares none', async () => {
    await new EC2Provider().create('Inst', TYPE, { ...BASE, AvailabilityZone: 'us-east-1b' });
    const run = sent(RunInstancesCommand)[0]!;
    expect(run['Placement']).toEqual({ AvailabilityZone: 'us-east-1b' });
  });

  it.each([
    ['naming one zone', 'us-east-1a', 'use1-az1'],
    ['naming two zones', 'us-east-1a', 'use1-az2'],
  ])(
    'refuses AvailabilityZone beside AvailabilityZoneId (%s) before RunInstances, non-retryably',
    async (_label, zone, zoneId) => {
      const error = await new EC2Provider()
        .create('Inst', TYPE, { ...BASE, AvailabilityZone: zone, AvailabilityZoneId: zoneId })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /declares both AvailabilityZone and AvailabilityZoneId/
      );
      expect((error as Error).message).toMatch(/was not launched/);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(sent(RunInstancesCommand)).toHaveLength(0);
    }
  );

  it('refuses the pair on a rollback replay too: EC2 refuses it every time', async () => {
    const error = await new EC2Provider()
      .create(
        'Inst',
        TYPE,
        { ...BASE, AvailabilityZone: 'us-east-1a', AvailabilityZoneId: 'use1-az1' },
        { replayingState: true }
      )
      .catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/declares both AvailabilityZone and AvailabilityZoneId/);
    expect(sent(RunInstancesCommand)).toHaveLength(0);
  });

  it.each([
    [{ Ref: 'ZoneId' }, /AvailabilityZoneId/],
    [42, /AvailabilityZoneId/],
    ['', /AvailabilityZoneId must not be empty/],
  ])('refuses a malformed AvailabilityZoneId %j before RunInstances', async (value, says) => {
    const error = await new EC2Provider()
      .create('Inst', TYPE, { ...BASE, AvailabilityZoneId: value })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(says);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(sent(RunInstancesCommand)).toHaveLength(0);
  });
});

describe('AWS::EC2::Instance AvailabilityZoneId readback (#7768)', () => {
  it('reads it back from Placement beside AvailabilityZone', async () => {
    const bag = await new EC2Provider().readCurrentState('i-1', 'Inst', TYPE);
    expect(bag).not.toBe(RESOURCE_NOT_FOUND);
    expect(bag).toMatchObject({ AvailabilityZone: 'us-east-1b', AvailabilityZoneId: 'use1-az2' });
  });

  it('omits it when DescribeInstances reports none', async () => {
    live.Placement = { AvailabilityZone: 'us-east-1b', Tenancy: 'default' };
    const bag = (await new EC2Provider().readCurrentState('i-1', 'Inst', TYPE)) as Record<
      string,
      unknown
    >;
    expect(bag).not.toHaveProperty('AvailabilityZoneId');
  });
});

describe('AWS::EC2::Instance AvailabilityZoneId update (#7768)', () => {
  const update = (desired: Record<string, unknown>, previous: Record<string, unknown>) =>
    new EC2Provider().update('Inst', 'i-1', TYPE, desired, previous);

  it.each([
    ['a change', { AvailabilityZoneId: 'use1-az1' }, { AvailabilityZoneId: 'use1-az2' }],
    ['an addition', {}, { AvailabilityZoneId: 'use1-az2' }],
  ])('refuses %s reaching update() before any call', async (_label, before, after) => {
    const error = await update({ ...BASE, ...after }, { ...BASE, ...before }).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect((error as Error).message).toContain('AvailabilityZoneId');
    expect(writes()).toEqual([]);
  });

  it('makes no call when both sides hold the same zone id (a drift --revert of another key)', async () => {
    await update({ ...BASE, AvailabilityZoneId: 'use1-az2' }, { ...BASE, AvailabilityZoneId: 'use1-az2' });
    expect(writes()).toEqual([]);
  });
});

describe('AWS::EC2::Instance AvailabilityZoneId replacement rule (#7768)', () => {
  it('replaces the instance even without DescribeType', () => {
    expect(
      new ReplacementRulesRegistry().requiresReplacement(TYPE, 'AvailabilityZoneId', 'use1-az1', 'use1-az2')
    ).toBe(true);
  });
});
