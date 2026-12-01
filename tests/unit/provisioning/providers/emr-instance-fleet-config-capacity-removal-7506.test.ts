import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-emr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-emr')>();
  return {
    ...actual,
    EMRClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { EMRInstanceFleetConfigProvider } from '../../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { prepareRemovalForUpdate } from '../../../../src/provisioning/update-removal.js';
import { getLogger } from '../../../../src/utils/logger.js';
import { ListInstanceFleetsCommand, ModifyInstanceFleetCommand } from '@aws-sdk/client-emr';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../../src/utils/error-handler.js';

/**
 * go-to-k/cdkd#7506: a template that REMOVES `TargetOnDemandCapacity` or
 * `TargetSpotCapacity` keeps the live target, as CloudFormation does (CFn A/B
 * us-east-1 2026-12-01 on a running TASK fleet: Spot removed alone, and
 * On-Demand removed beside a Spot change, each left the live target in
 * place). cdkd used to send `0` for it, scaling the fleet down.
 * `ModifyInstanceFleet` needs both members, so a kept capacity is sent at its
 * live target, read from `ListInstanceFleets`.
 */

const RESOURCE_TYPE = 'AWS::EMR::InstanceFleetConfig';
const CLUSTER_ID = 'j-1A2B3C4D5E6F7';
const FLEET_ID = 'if-ABCDEF123456';
const ITC = [{ InstanceType: 'm5.xlarge', WeightedCapacity: 1 }];

const BASE = {
  ClusterId: CLUSTER_ID,
  InstanceFleetType: 'TASK',
  Name: 'task-fleet',
  InstanceTypeConfigs: ITC,
};

const childLogger = getLogger().child('EMRInstanceFleetConfigProvider') as unknown as {
  warn: ReturnType<typeof vi.fn>;
};
const warnings = (): string[] => childLogger.warn.mock.calls.map((c) => String(c[0]));

const commandNames = (): string[] =>
  mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);

function modifySent(): Record<string, unknown> {
  const calls = mockSend.mock.calls
    .map((c) => c[0] as object)
    .filter((c) => c instanceof ModifyInstanceFleetCommand) as unknown as Array<{
    input: { InstanceFleet: Record<string, unknown> };
  }>;
  expect(calls).toHaveLength(1);
  return calls[0]!.input.InstanceFleet;
}

/**
 * The fleet reads back RUNNING with these live targets, provisioned at them,
 * so the resize wait settles on its first poll.
 */
function liveAt(live: { TargetOnDemandCapacity?: number; TargetSpotCapacity?: number }): void {
  mockSend.mockImplementation((command: object) =>
    Promise.resolve(
      command.constructor.name === 'ListInstanceFleetsCommand'
        ? {
            InstanceFleets: [
              {
                Id: FLEET_ID,
                InstanceFleetType: 'TASK',
                ...live,
                ProvisionedOnDemandCapacity: live.TargetOnDemandCapacity ?? 0,
                ProvisionedSpotCapacity: live.TargetSpotCapacity ?? 0,
                Status: { State: 'RUNNING' },
              },
            ],
          }
        : {}
    )
  );
}

function newProvider(maxWaitMs = 5000): EMRInstanceFleetConfigProvider {
  return new EMRInstanceFleetConfigProvider({ pollIntervalMs: 0, maxWaitMs });
}

describe('EMRInstanceFleetConfigProvider update: a removed capacity keeps its live target (#7506)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends nothing for a capacity removed alone and warns once, saying CloudFormation keeps it', async () => {
    liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 1 });
    const prev = { ...BASE, TargetOnDemandCapacity: 1, TargetSpotCapacity: 1 };
    await newProvider().update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 1 },
      prev
    );

    expect(mockSend).not.toHaveBeenCalled();
    expect(warnings()).toEqual([
      "Fleet (AWS::EMR::InstanceFleetConfig): property TargetSpotCapacity was removed from the template and keeps its current AWS value, as CloudFormation leaves it; cdkd sends the fleet's live target for it. Declare the intended capacity explicitly to change it.",
    ]);
  });

  it('sends the live target for a capacity removed beside a change to the other one (the CFn A/B "C" shape)', async () => {
    liveAt({ TargetOnDemandCapacity: 2, TargetSpotCapacity: 0 });
    const prev = { ...BASE, TargetOnDemandCapacity: 2 };
    const next = { ...BASE, TargetSpotCapacity: 1 };
    // Spot settles once Modify lands: re-arm the reading after the first List.
    let reads = 0;
    mockSend.mockImplementation((command: object) => {
      if (command.constructor.name !== 'ListInstanceFleetsCommand') return Promise.resolve({});
      reads += 1;
      return Promise.resolve({
        InstanceFleets: [
          {
            Id: FLEET_ID,
            TargetOnDemandCapacity: 2,
            TargetSpotCapacity: reads === 1 ? 0 : 1,
            ProvisionedOnDemandCapacity: 2,
            ProvisionedSpotCapacity: reads === 1 ? 0 : 1,
            Status: { State: 'RUNNING' },
          },
        ],
      });
    });

    await newProvider().update('Fleet', FLEET_ID, RESOURCE_TYPE, next, prev);

    // The live read comes BEFORE the Modify it fills.
    expect(commandNames().slice(0, 2)).toEqual([
      'ListInstanceFleetsCommand',
      'ModifyInstanceFleetCommand',
    ]);
    expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 2, TargetSpotCapacity: 1 });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('property TargetOnDemandCapacity was removed from the template');
  });

  it('keeps a capacity neither side declares at its live target, not 0 (a removal kept by an earlier deploy)', async () => {
    liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 3 });
    await newProvider().update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 1, ResizeSpecifications: { OnDemandResizeSpecification: { TimeoutDurationMinutes: 30 } } },
      { ...BASE, TargetOnDemandCapacity: 1 }
    );

    expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 3 });
    expect(warnings()).toHaveLength(0);
  });

  it('does not wait on a kept dimension AWS has not fully provisioned', async () => {
    // Spot target 2, only 1 provisioned (an unfulfilled Spot request): the
    // update changes On-Demand only, so it must not wait for Spot.
    mockSend.mockImplementation((command: object) =>
      Promise.resolve(
        command.constructor.name === 'ListInstanceFleetsCommand'
          ? {
              InstanceFleets: [
                {
                  Id: FLEET_ID,
                  TargetOnDemandCapacity: 2,
                  TargetSpotCapacity: 2,
                  ProvisionedOnDemandCapacity: 2,
                  ProvisionedSpotCapacity: 1,
                  Status: { State: 'RUNNING' },
                },
              ],
            }
          : {}
      )
    );
    await newProvider(50).update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 2 },
      { ...BASE, TargetOnDemandCapacity: 1 }
    );
    expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 2, TargetSpotCapacity: 2 });
  });

  it('refuses, before any Modify, when the live reading has no target for an undeclared capacity', async () => {
    liveAt({ TargetOnDemandCapacity: 1 });
    const err = await newProvider()
      .update(
        'Fleet',
        FLEET_ID,
        RESOURCE_TYPE,
        { ...BASE, TargetOnDemandCapacity: 2 },
        { ...BASE, TargetOnDemandCapacity: 1 }
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as Error).message).toContain('TargetSpotCapacity is not declared');
    expect(commandNames()).not.toContain('ModifyInstanceFleetCommand');
  });

  it('reads the live target to wait a scale-DOWN of a capacity the record lacks (kept by an earlier removal)', async () => {
    // Live On-Demand 3 (kept); the template declares it again at 1. A wait
    // started from the record's absent value (0) would read UP and settle on
    // the stale provisioned 3 before the fleet shrinks.
    const reading = (provisioned: number) => ({
      InstanceFleets: [
        {
          Id: FLEET_ID,
          TargetOnDemandCapacity: 3,
          TargetSpotCapacity: 0,
          ProvisionedOnDemandCapacity: provisioned,
          ProvisionedSpotCapacity: 0,
          Status: { State: 'RUNNING' },
        },
      ],
    });
    const queue = [reading(3), reading(3), reading(1)];
    mockSend.mockImplementation((command: object) =>
      Promise.resolve(
        command.constructor.name === 'ListInstanceFleetsCommand'
          ? (queue.length > 1 ? queue.shift() : queue[0])
          : {}
      )
    );
    await newProvider().update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 },
      { ...BASE, TargetSpotCapacity: 0 }
    );
    expect(commandNames()[0]).toBe('ListInstanceFleetsCommand');
    expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 });
    // The read, the stale poll at 3, then the settled poll at 1.
    expect(commandNames().filter((n) => n === 'ListInstanceFleetsCommand')).toHaveLength(3);
  });

  it('names a fleet ListInstanceFleets does not list, before any Modify', async () => {
    mockSend.mockImplementation(() => Promise.resolve({ InstanceFleets: [] }));
    const err = await newProvider()
      .update(
        'Fleet',
        FLEET_ID,
        RESOURCE_TYPE,
        { ...BASE, TargetOnDemandCapacity: 2 },
        { ...BASE, TargetOnDemandCapacity: 1 }
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as Error).message).toContain(`did not list fleet ${FLEET_ID}`);
    expect(commandNames()).not.toContain('ModifyInstanceFleetCommand');
  });

  it('refuses a change to a capacity that is not a number, before any call', async () => {
    await expect(
      newProvider().update(
        'Fleet',
        FLEET_ID,
        RESOURCE_TYPE,
        { ...BASE, TargetOnDemandCapacity: 'not-a-number' },
        { ...BASE, TargetOnDemandCapacity: 1 }
      )
    ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('keeps the live target for a non-numeric capacity on a rollback, and says so', async () => {
    liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 });
    await newProvider().update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: '***', TargetSpotCapacity: 0 },
      { ...BASE, TargetOnDemandCapacity: 2, TargetSpotCapacity: 0 },
      { replayingState: true }
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('TargetOnDemandCapacity is not a number');
  });

  it('sends the readback for a capacity drift --revert does not declare, with no extra read', async () => {
    // Provisioned at the reverted On-Demand target, so the scale-down settles.
    liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 2 });
    await newProvider().update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 1 },
      { ...BASE, TargetOnDemandCapacity: 2, TargetSpotCapacity: 2 },
      { desiredFromAwsReadback: true }
    );
    expect(commandNames()[0]).toBe('ModifyInstanceFleetCommand');
    expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 2 });
    expect(warnings()).toHaveLength(0);
  });

  describe('rollback revert (replayingState)', () => {
    // The failed deploy ADDED Spot 3; the restored record declares none.
    const restored = { ...BASE, TargetOnDemandCapacity: 1 };
    const failed = { ...BASE, TargetOnDemandCapacity: 1, TargetSpotCapacity: 3 };

    it("puts back the restored record's own reading", async () => {
      liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 });
      await newProvider().update('Fleet', FLEET_ID, RESOURCE_TYPE, { ...restored }, failed, {
        replayingState: true,
        restoredObservedProperties: { TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 },
      });
      expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 });
      expect(warnings()).toHaveLength(0);
    });

    it.each([
      ['no snapshot', undefined],
      ['a redacted reading', { TargetSpotCapacity: '***' }],
      ['a snapshot without the member', { TargetOnDemandCapacity: 1 }],
      ['a negative reading', { TargetSpotCapacity: -1 }],
    ] as const)('keeps the live target with %s, sends nothing, and says so', async (_label, snapshot) => {
      liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 3 });
      await newProvider().update('Fleet', FLEET_ID, RESOURCE_TYPE, { ...restored }, failed, {
        replayingState: true,
        restoredObservedProperties: snapshot as Record<string, unknown> | undefined,
      });
      expect(mockSend).not.toHaveBeenCalled();
      expect(warnings()).toEqual([
        'Fleet (AWS::EMR::InstanceFleetConfig): property TargetSpotCapacity is absent from the state being restored and cdkd recorded no usable pre-deploy reading of it, so the rollback keeps the capacity the failed deploy applied. Declare it to set the capacity.',
      ]);
    });

    it('sends the live target for a kept capacity beside a change it does revert', async () => {
      liveAt({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 3 });
      await newProvider().update(
        'Fleet',
        FLEET_ID,
        RESOURCE_TYPE,
        { ...restored },
        { ...failed, TargetOnDemandCapacity: 2 },
        { replayingState: true }
      );
      expect(modifySent()).toMatchObject({ TargetOnDemandCapacity: 1, TargetSpotCapacity: 3 });
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('absent from the state being restored');
    });
  });
});

describe('EMRInstanceFleetConfigProvider removalHandledInUpdate (#7506)', () => {
  it('leaves a capacity removal out of the shared warning, which claims a CloudFormation reset', () => {
    const prepared = prepareRemovalForUpdate(
      newProvider(),
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 1 },
      { ...BASE, TargetOnDemandCapacity: 1, TargetSpotCapacity: 1 }
    );
    expect(prepared.context.removedProperties).toEqual(new Set(['TargetSpotCapacity']));
    expect(prepared.unhandled).toEqual([]);
    expect(prepared.injected).toEqual([]);
    expect(prepared.properties).not.toHaveProperty('TargetSpotCapacity');
  });

  it('never reads the live fleet when both capacities are declared', async () => {
    vi.clearAllMocks();
    liveAt({ TargetOnDemandCapacity: 2, TargetSpotCapacity: 0 });
    await newProvider().update(
      'Fleet',
      FLEET_ID,
      RESOURCE_TYPE,
      { ...BASE, TargetOnDemandCapacity: 2, TargetSpotCapacity: 0 },
      { ...BASE, TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 }
    );
    expect(commandNames()[0]).toBe('ModifyInstanceFleetCommand');
    expect(mockSend.mock.calls.filter((c) => c[0] instanceof ListInstanceFleetsCommand).length).toBeGreaterThan(0);
  });
});
